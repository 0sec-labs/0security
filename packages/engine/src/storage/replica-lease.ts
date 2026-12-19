// Replica leases for server replicas that share one database (docs/design/ha-server.md, Phase 5). On one machine a
// run records the pid of the engine that owns it, and a later start marks runs whose pid is gone as failed. A pid
// means nothing on another machine, so with a shared database each replica holds a lease row that it renews. Work a
// replica owns carries its replica id; once that replica's lease lapses, another replica closes the work out with
// the reason. The shared database (PostgreSQL, enterprise feature `ha`) uses database time for leases; the SQLite
// store below runs the same logic in tests.
import type { SharedSqlDatabase } from "./shared-sql.js";

/** Which replicas are alive. A server replica with a shared database answers this from its lease table. */
export interface ReplicaLiveness {
  /** This replica's id, stamped on the work it owns. */
  readonly replicaId: string;
  /**
   * Of these replica ids, the ones whose lease lapsed, with the time it lapsed (ISO). A replica with no lease row
   * at all maps to null. Live replicas are left out.
   */
  lapsedReplicas(replicaIds: readonly string[]): Promise<Map<string, string | null>>;
}

export interface ReplicaLeaseStore {
  /** Create or extend a lease for `ttlMs`. `lapsed` is true when an earlier lease of this id had already run out. */
  renew(replicaId: string, ttlMs: number): Promise<{ lapsed: boolean }>;
  /** End a lease now, so other replicas close out its work without waiting for the lease to run out. */
  release(replicaId: string): Promise<void>;
  lapsed(replicaIds: readonly string[]): Promise<Map<string, string | null>>;
  /** Remove leases that ran out more than `olderThanMs` ago. Returns how many were removed. */
  prune(olderThanMs: number): Promise<number>;
}

/** The reason a run, turn or workflow execution was closed out because its replica stopped. */
export function lapsedReplicaReason(replicaId: string, lapsedAt: string | null): string {
  const when = lapsedAt ? ` at ${lapsedAt.slice(0, 19).replace("T", " ")} UTC` : "";
  return `The server replica running this (${replicaId.slice(0, 20)}) stopped${when} before it finished. Run it again to continue.`;
}

/** Leases in the SQLite shared-store tables, with times from this process's clock. Tests use it; PostgreSQL uses its own clock. */
export class SharedReplicaLeaseStore implements ReplicaLeaseStore {
  constructor(private readonly db: SharedSqlDatabase, private readonly now: () => number = Date.now) {}
  renew(replicaId: string, ttlMs: number): Promise<{ lapsed: boolean }> {
    return this.db.transaction(async tx => {
      const at = this.now();
      const previous = (await tx.all("SELECT expires_at FROM zero_ha_replica_leases WHERE replica_id = ?", [replicaId]))[0];
      if (previous) await tx.run("UPDATE zero_ha_replica_leases SET renewed_at = ?, expires_at = ? WHERE replica_id = ?", [at, at + ttlMs, replicaId]);
      else await tx.run("INSERT INTO zero_ha_replica_leases (replica_id, started_at, renewed_at, expires_at) VALUES (?, ?, ?, ?)", [replicaId, at, at, at + ttlMs]);
      return { lapsed: previous !== undefined && Number(previous.expires_at) <= at };
    });
  }
  async release(replicaId: string): Promise<void> {
    await this.db.run("UPDATE zero_ha_replica_leases SET expires_at = ? WHERE replica_id = ? AND expires_at > ?", [this.now(), replicaId, this.now()]);
  }
  async lapsed(replicaIds: readonly string[]): Promise<Map<string, string | null>> {
    const ids = [...new Set(replicaIds)];
    const out = new Map<string, string | null>();
    if (!ids.length) return out;
    const at = this.now();
    const rows = await this.db.all(`SELECT replica_id, expires_at FROM zero_ha_replica_leases WHERE replica_id IN (${ids.map(() => "?").join(", ")})`, ids);
    const expiry = new Map(rows.map(row => [String(row.replica_id), Number(row.expires_at)]));
    for (const id of ids) {
      const expires = expiry.get(id);
      if (expires === undefined) out.set(id, null);
      else if (expires <= at) out.set(id, new Date(expires).toISOString());
    }
    return out;
  }
  prune(olderThanMs: number): Promise<number> {
    return this.db.run("DELETE FROM zero_ha_replica_leases WHERE expires_at <= ?", [this.now() - olderThanMs]);
  }
}

export interface ReplicaLeaseKeeperOptions {
  replicaId: string;
  store: ReplicaLeaseStore;
  /** How long a lease lasts without renewal. Default 30 seconds. */
  ttlMs?: number;
  /** How often it is renewed. Default a third of the lease. */
  intervalMs?: number;
  /** Called when a renewal fails, or finds that this replica's lease had lapsed (its work may have been closed out). */
  onError?: (error: unknown) => void;
}

/** Holds one replica's lease: renews it on a timer and ends it on stop. Answers liveness from the store. */
export class ReplicaLeaseKeeper implements ReplicaLiveness {
  readonly replicaId: string;
  readonly #store: ReplicaLeaseStore;
  readonly #ttlMs: number;
  readonly #intervalMs: number;
  readonly #onError: ((error: unknown) => void) | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #renewing: Promise<void> | undefined;
  #stopped = false;

  constructor(options: ReplicaLeaseKeeperOptions) {
    this.replicaId = options.replicaId;
    this.#store = options.store;
    this.#ttlMs = options.ttlMs ?? 30_000;
    this.#intervalMs = options.intervalMs ?? Math.floor(this.#ttlMs / 3);
    if (this.#intervalMs >= this.#ttlMs) throw new Error("A lease must be renewed more often than it lasts.");
    this.#onError = options.onError;
  }

  /** Take the lease, then keep renewing it. Throws when the first renewal fails. */
  async start(): Promise<void> {
    if (this.#timer || this.#stopped) return;
    await this.#store.renew(this.replicaId, this.#ttlMs);
    this.#timer = setInterval(() => { void this.renew(); }, this.#intervalMs);
    this.#timer.unref?.();
  }

  /** One renewal now. Failures are reported, not thrown: the timer tries again. */
  renew(): Promise<void> {
    this.#renewing ??= (async () => {
      try {
        const result = await this.#store.renew(this.replicaId, this.#ttlMs);
        if (result.lapsed) this.#onError?.(new Error("This replica's lease lapsed before it was renewed; another replica may have closed out its runs."));
      } catch (error) { this.#onError?.(error); }
    })().finally(() => { this.#renewing = undefined; });
    return this.#renewing;
  }

  /** Stop renewing. With `release`, end the lease now so other replicas close out this replica's work at once. */
  async stop(options: { release?: boolean } = {}): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#renewing;
    if (options.release) await this.#store.release(this.replicaId).catch(error => this.#onError?.(error));
  }

  lapsedReplicas(replicaIds: readonly string[]): Promise<Map<string, string | null>> { return this.#store.lapsed(replicaIds); }
}
