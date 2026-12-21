// Threads across server replicas (docs/design/ha-server.md, Phase 6).
//
// One replica owns a live Thread at a time through a renewed lease in the shared database. The owner copies every
// transcript save there, fenced by the lease epoch. A replica asked for a Thread it does not hold looks up the lease:
// a live owner elsewhere gets the request (see thread-routing.ts); a lapsed or released lease is taken over, the
// transcript is copied to this replica's disk and the Thread is resumed under its own id.
//
// Every shared write for one Thread runs in order on its own queue, so a claim comes before the first write and the
// last write before the release. The gateway's calls return at once; one server never builds this object.
import { ThreadLeaseLostError, type LiveThread, type SharedThreadStore, type ThreadLease } from "@0/engine/storage";
import type { DesktopConsoleSession } from "@0/engine/shared";
import { parseStoredSession, type StoredSession } from "../state/session-store.js";
import type { ConsoleThreadReplication } from "./console-gateway-types.js";

export type ThreadLocation =
  | { kind: "local" }
  | { kind: "remote"; owner: string; ownerUrl: string | null }
  /** No replica holds it and the shared storage does not know it: the local gateway answers. */
  | { kind: "unknown" };

/** A Thread another live replica owns. Sentinel runs report it instead of starting a second copy of the Thread. */
export class ThreadOwnedElsewhereError extends Error {
  override readonly name = "ThreadOwnedElsewhereError";
  readonly code = "thread_owned_elsewhere";
  constructor(readonly threadId: string, readonly owner: string) {
    super(`Thread ${threadId} is open on replica ${owner}. It moves here when that replica stops or closes it.`);
  }
}

/** The parts of the gateway the replicator drives. */
export interface ReplicatedGateway {
  isLive(id: string): boolean;
  liveForSaved(savedId: string): string | undefined;
  adopt(id: string, savedId: string, options?: { interruptedOn?: string | null }): Promise<unknown>;
  evict(id: string): Promise<void>;
  mirrorSaved(stored: StoredSession): boolean;
  forgetSaved(id: string): boolean;
}

export type ThreadStorePort = Pick<SharedThreadStore, "claim" | "renew" | "release" | "lease" | "liveForSaved" | "putTranscript" | "getTranscript" | "transcriptRevision" | "deleteTranscript" | "changesSince"> & Partial<Pick<SharedThreadStore, "liveThreads">>;

export interface ThreadReplicatorOptions {
  store: ThreadStorePort;
  /** This replica's id in lease rows. */
  owner: string;
  /** Where other replicas forward requests for Threads this one owns (ZERO_HA_REPLICA_URL). */
  ownerUrl?: string | null;
  /** How long a lease lasts without renewal. Another replica may take the Thread over after this. */
  ttlMs?: number;
  renewEveryMs?: number;
  onError?: (error: unknown) => void;
  /**
   * Called when a Thread this replica runs changed for other replicas' lists: it was opened, taken over, saved
   * (turns start and end with a save) or closed. The server sends it to the other replicas on the change feed.
   */
  announce?: (threadId: string) => void;
  /** Local clock, for the self-fence. */
  now?: () => number;
}

interface Held { savedId: string; epoch: number; claimedAt: number }
interface PendingWrite { threadId: string | undefined; transcript: StoredSession; turnInFlight: boolean }

const PULL_PAGE = 200;
const PULL_EVERY_MS = 1_000;

export class ThreadReplicator implements ConsoleThreadReplication {
  readonly owner: string;
  readonly ownerUrl: string | null;
  readonly ttlMs: number;
  readonly #store: ThreadStorePort;
  readonly #renewEveryMs: number;
  readonly #onError: (error: unknown) => void;
  readonly #announce: (threadId: string) => void;
  readonly #now: () => number;
  /** List rows of other replicas' Threads, by saved transcript and its revision, so a list does not re-read them. */
  readonly #remoteRows = new Map<string, { revision: number; row: Omit<DesktopConsoleSession, "id" | "replica" | "status"> }>();
  #gateway: ReplicatedGateway | undefined;
  /** Threads opened here that this replica holds or is claiming. */
  readonly #known = new Set<string>();
  readonly #held = new Map<string, Held>();
  readonly #queues = new Map<string, Promise<void>>();
  readonly #pending = new Map<string, PendingWrite>();
  readonly #adopting = new Map<string, Promise<ThreadLocation>>();
  /** Revision of each transcript this replica's disk holds, as far as it knows. */
  readonly #mirrored = new Map<string, number>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #renewing = false;
  #lastRenewOk = 0;
  #cursor = 0;
  #pulling: Promise<void> | undefined;
  #pulledAt = 0;

  constructor(options: ThreadReplicatorOptions) {
    this.#store = options.store;
    this.owner = options.owner;
    this.ownerUrl = options.ownerUrl ?? null;
    this.ttlMs = options.ttlMs ?? 15_000;
    this.#renewEveryMs = options.renewEveryMs ?? Math.max(10, Math.floor(this.ttlMs / 3));
    if (this.#renewEveryMs >= this.ttlMs) throw new Error("Thread leases must be renewed more often than they last.");
    this.#onError = options.onError ?? (() => undefined);
    this.#announce = options.announce ?? (() => undefined);
    this.#now = options.now ?? Date.now;
  }

  /** The gateway whose Threads this replicates. A rebuilt workspace attaches its new gateway. */
  attach(gateway: ReplicatedGateway): void { this.#gateway = gateway; }

  /** Begin renewing leases. */
  start(): void {
    if (this.#timer) return;
    this.#lastRenewOk = this.#now();
    this.#timer = setInterval(() => void this.renew(), this.#renewEveryMs);
    this.#timer.unref();
  }

  /** Stop renewing. The leases lapse after their time unless released; tests use this to stand for a replica that died. */
  stop(): void { if (this.#timer) clearInterval(this.#timer); this.#timer = undefined; }

  /** Leave the cluster: close every Thread (each saves and releases), stop renewing, then release anything left. */
  async shutdown(closeAll: () => Promise<void>): Promise<void> {
    await closeAll().catch(error => this.#onError(error));
    await this.flush();
    this.stop();
    for (const id of [...this.#held.keys()]) {
      this.#held.delete(id); this.#known.delete(id);
      await this.#store.release(id, this.owner).catch(error => this.#onError(error));
    }
  }

  /** Threads this replica holds a lease on. */
  heldThreads(): string[] { return [...this.#held.keys()]; }

  opened(threadId: string, savedId: string): void {
    this.#known.add(threadId);
    this.#enqueue(threadId, async () => {
      if (!this.#known.has(threadId)) return;
      const claimedAt = this.#now();
      const claim = await this.#store.claim({ threadId, savedId, owner: this.owner, ownerUrl: this.ownerUrl, ttlMs: this.ttlMs });
      if (claim.ok) { this.#held.set(threadId, { savedId, epoch: claim.epoch, claimedAt }); this.#announce(threadId); return; }
      // A fresh id another replica already holds cannot happen with random ids; never run two copies if it does.
      this.#onError(new ThreadOwnedElsewhereError(threadId, claim.lease.owner ?? "unknown"));
      await this.#lose(threadId);
    });
  }

  saved(threadId: string | undefined, transcript: StoredSession, turnInFlight: boolean): void {
    if (threadId !== undefined && !this.#known.has(threadId)) return;
    const key = threadId ?? `saved:${transcript.id}`;
    const queued = this.#pending.has(key);
    // Only the newest transcript matters: a write still waiting takes it when it runs.
    this.#pending.set(key, { threadId, transcript, turnInFlight });
    if (queued) return;
    this.#enqueue(key, async () => {
      const write = this.#pending.get(key);
      this.#pending.delete(key);
      if (!write) return;
      const body = JSON.stringify(write.transcript);
      if (write.threadId === undefined) {
        const { revision } = await this.#store.putTranscript({ savedId: write.transcript.id, body });
        this.#mirrored.set(write.transcript.id, revision);
        return;
      }
      const held = this.#held.get(write.threadId);
      if (!held || !this.#known.has(write.threadId)) return;
      try {
        const { revision } = await this.#store.putTranscript({ savedId: write.transcript.id, body, turnInFlight: write.turnInFlight, fence: { threadId: write.threadId, owner: this.owner, epoch: held.epoch } });
        this.#mirrored.set(write.transcript.id, revision);
        this.#announce(write.threadId);
      } catch (error) {
        if (error instanceof ThreadLeaseLostError) { await this.#lose(write.threadId); return; }
        throw error;
      }
    });
  }

  closed(threadId: string): void {
    if (!this.#known.has(threadId)) return;
    this.#enqueue(threadId, async () => {
      this.#known.delete(threadId);
      const held = this.#held.get(threadId);
      this.#held.delete(threadId);
      if (held) { await this.#store.release(threadId, this.owner); this.#announce(threadId); }
    });
  }

  deleted(savedId: string): void {
    this.#mirrored.delete(savedId);
    this.#enqueue(`saved:${savedId}`, () => this.#store.deleteTranscript(savedId));
  }

  async flush(threadId?: string): Promise<void> {
    for (;;) {
      const waiting = threadId === undefined ? [...this.#queues.values()] : [this.#queues.get(threadId)].filter(Boolean);
      if (!waiting.length) return;
      await Promise.all(waiting);
    }
  }

  #enqueue(key: string, task: () => Promise<void>): void {
    const next = (this.#queues.get(key) ?? Promise.resolve()).then(task).catch(error => this.#onError(error));
    this.#queues.set(key, next);
    void next.finally(() => { if (this.#queues.get(key) === next) this.#queues.delete(key); });
  }

  /** Stop serving a Thread this replica no longer owns. */
  async #lose(threadId: string): Promise<void> {
    this.#known.delete(threadId);
    this.#held.delete(threadId);
    await this.#gateway?.evict(threadId).catch(error => this.#onError(error));
  }

  /** Renewals stopped answering for a whole lease: another replica may hold the Thread by now, so stop serving it. */
  #fenced(): boolean { return this.#timer !== undefined && this.#now() - this.#lastRenewOk > this.ttlMs; }

  /** One renewal round. Threads whose lease another replica took are dropped here. */
  async renew(): Promise<void> {
    if (this.#renewing) return;
    this.#renewing = true;
    const started = this.#now();
    try {
      const still = await this.#store.renew(this.owner, this.ttlMs);
      this.#lastRenewOk = started;
      for (const [id, held] of [...this.#held]) {
        // A claim that landed after this round read the table is checked on the next round.
        if (held.claimedAt >= started) continue;
        if (still.get(id) !== held.epoch) await this.#lose(id);
      }
    } catch (error) {
      this.#onError(error);
      if (this.#fenced()) for (const id of [...this.#held.keys()]) await this.#lose(id);
    } finally { this.#renewing = false; }
  }

  /**
   * Where a live Thread is. Takes it over when its lease was released or has lapsed, so the caller then serves it
   * here. A live owner elsewhere is reported, never contested.
   */
  async locate(threadId: string): Promise<ThreadLocation> {
    const gateway = this.#requireGateway();
    if (gateway.isLive(threadId) && this.#known.has(threadId)) {
      if (!this.#fenced()) return { kind: "local" };
      for (const id of [...this.#held.keys()]) await this.#lose(id);
    }
    let adopting = this.#adopting.get(threadId);
    if (!adopting) {
      adopting = this.#adopt(threadId).finally(() => this.#adopting.delete(threadId));
      this.#adopting.set(threadId, adopting);
    }
    return adopting;
  }

  #adopt(threadId: string): Promise<ThreadLocation> {
    const gateway = this.#requireGateway();
    return new Promise<ThreadLocation>((resolve, reject) => {
      this.#enqueue(threadId, async () => {
        try {
          if (gateway.isLive(threadId) && this.#known.has(threadId)) { resolve({ kind: "local" }); return; }
          const lease = await this.#store.lease(threadId);
          if (!lease) { resolve({ kind: "unknown" }); return; }
          if (lease.live && lease.owner !== this.owner) { resolve(remote(lease)); return; }
          const claimedAt = this.#now();
          const claim = await this.#store.claim({ threadId, savedId: lease.savedId, owner: this.owner, ownerUrl: this.ownerUrl, ttlMs: this.ttlMs });
          if (!claim.ok) { resolve(remote(claim.lease)); return; }
          const record = await this.#store.getTranscript(lease.savedId);
          const stored = record && !record.deleted ? parseStoredSession(lease.savedId, record.body) : null;
          if (!record || !stored || !gateway.mirrorSaved(stored)) {
            await this.#store.release(threadId, this.owner);
            resolve({ kind: "unknown" }); return;
          }
          this.#mirrored.set(lease.savedId, record.revision);
          this.#known.add(threadId);
          this.#held.set(threadId, { savedId: lease.savedId, epoch: claim.epoch, claimedAt });
          try {
            await gateway.adopt(threadId, lease.savedId, record.turnInFlight && record.writer !== this.owner ? { interruptedOn: record.writer } : {});
          } catch (error) {
            // A Thread that opened but could not start its engine stays here in its failed state, as a resume does on one server.
            if (!gateway.isLive(threadId)) {
              this.#known.delete(threadId); this.#held.delete(threadId);
              await this.#store.release(threadId, this.owner).catch(() => undefined);
              throw error;
            }
            this.#onError(error);
          }
          this.#announce(threadId);
          resolve({ kind: "local" });
        } catch (error) { reject(error); }
      });
    });
  }

  /**
   * Where a saved transcript's live Thread is. When no other replica holds one, this replica's copy of the transcript
   * is brought up to date so the local gateway can answer (read, resume, archive or delete it).
   */
  async locateSaved(savedId: string): Promise<ThreadLocation> {
    const gateway = this.#requireGateway();
    const live = gateway.liveForSaved(savedId);
    if (live && this.#known.has(live) && !this.#fenced()) return { kind: "local" };
    const lease = await this.#store.liveForSaved(savedId);
    if (lease && lease.owner !== this.owner) return remote(lease);
    if (live) return { kind: "local" };
    await this.#refresh(savedId);
    return { kind: "unknown" };
  }

  async #refresh(savedId: string, known?: { revision: number; deleted: boolean }): Promise<void> {
    const gateway = this.#requireGateway();
    const current = known ?? await this.#store.transcriptRevision(savedId);
    if (!current || this.#mirrored.get(savedId) === current.revision) return;
    if (current.deleted) { gateway.forgetSaved(savedId); this.#mirrored.set(savedId, current.revision); return; }
    const record = await this.#store.getTranscript(savedId);
    if (!record) return;
    if (record.deleted) { gateway.forgetSaved(savedId); this.#mirrored.set(savedId, record.revision); return; }
    const stored = parseStoredSession(savedId, record.body);
    if (stored && gateway.mirrorSaved(stored)) this.#mirrored.set(savedId, record.revision);
  }

  /** Copy transcripts changed on other replicas to this replica's disk, for the saved list and search. At most once a second. */
  pull(): Promise<void> {
    if (this.#pulling) return this.#pulling;
    if (this.#now() - this.#pulledAt < PULL_EVERY_MS) return Promise.resolve();
    this.#pulling = (async () => {
      try {
        for (;;) {
          const changes = await this.#store.changesSince(this.#cursor, PULL_PAGE);
          for (const change of changes) {
            if (this.#mirrored.get(change.savedId) !== change.revision) {
              await this.#refresh(change.savedId, { revision: change.revision, deleted: change.deleted }).catch(error => this.#onError(error));
            }
            this.#cursor = change.seq;
          }
          if (changes.length < PULL_PAGE) break;
        }
      } finally { this.#pulledAt = this.#now(); this.#pulling = undefined; }
    })();
    return this.#pulling;
  }

  /**
   * Threads live on other replicas, as rows for the Thread list, newest first. A row says what the stored transcript
   * says (title, messages, when it was saved) and which replica runs it; `working` means a turn was running at the
   * last save. Threads live here, and leases this replica holds, are left out.
   */
  async remoteSessions(): Promise<DesktopConsoleSession[]> {
    if (!this.#store.liveThreads) return [];
    const gateway = this.#gateway;
    const live = await this.#store.liveThreads();
    const rows: DesktopConsoleSession[] = [];
    const listed = new Set<string>();
    for (const thread of live) {
      if (!thread.owner || thread.owner === this.owner || gateway?.isLive(thread.threadId) || thread.transcript?.deleted) continue;
      listed.add(thread.savedId);
      rows.push({ id: thread.threadId, replica: thread.owner, status: thread.transcript?.turnInFlight ? "working" : "ready", ...await this.#remoteRow(thread) });
    }
    for (const savedId of [...this.#remoteRows.keys()]) if (!listed.has(savedId)) this.#remoteRows.delete(savedId);
    return rows;
  }

  async #remoteRow(thread: LiveThread): Promise<Omit<DesktopConsoleSession, "id" | "replica" | "status">> {
    const savedId = thread.savedId !== thread.threadId ? { savedId: thread.savedId } : {};
    const fallback = { ...savedId, role: "audit" as const, autonomyMode: "changes" as const, createdAt: new Date(thread.transcript?.updatedAt ?? 0).toISOString(), updatedAt: new Date(thread.transcript?.updatedAt ?? 0).toISOString() };
    if (!thread.transcript) return fallback;
    const cached = this.#remoteRows.get(thread.savedId);
    if (cached?.revision === thread.transcript.revision) return cached.row;
    try {
      const record = await this.#store.getTranscript(thread.savedId);
      const stored = record && !record.deleted ? parseStoredSession(thread.savedId, record.body) : null;
      if (!record || !stored) return fallback;
      const state = stored.consoleState;
      const configuration = state?.configuration;
      const row: Omit<DesktopConsoleSession, "id" | "replica" | "status"> = {
        ...savedId, role: configuration?.role ?? "audit", autonomyMode: "changes",
        ...(configuration?.workflowId ? { workflowId: configuration.workflowId } : {}), ...(configuration?.skillId ? { skillId: configuration.skillId } : {}),
        ...(configuration?.parentSessionId ? { parentSessionId: configuration.parentSessionId } : {}),
        createdAt: new Date(stored.savedAt).toISOString(), updatedAt: new Date(record.updatedAt).toISOString(),
        ...(state?.title ? { title: state.title } : stored.preview ? { title: stored.preview } : {}), ...(state?.titleSource ? { titleSource: state.titleSource } : {}),
        messageCount: stored.messageCount, ...(stored.cwd ? { workspacePath: stored.cwd } : {}),
      };
      this.#remoteRows.set(thread.savedId, { revision: record.revision, row });
      return row;
    } catch (error) { this.#onError(error); return fallback; }
  }

  #requireGateway(): ReplicatedGateway {
    if (!this.#gateway) throw new Error("The Thread replicator has no gateway attached.");
    return this.#gateway;
  }
}

function remote(lease: ThreadLease): ThreadLocation {
  return { kind: "remote", owner: lease.owner ?? "unknown", ownerUrl: lease.ownerUrl };
}
