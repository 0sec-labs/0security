// Thread leases and transcripts that several server replicas share (see docs/design/ha-server.md, Phase 6).
//
// A live Thread has an agent runtime in one process, so one replica owns it at a time. The owner holds a lease row
// and renews it; a replica that finds the lease lapsed takes the Thread over, bumps the epoch and resumes it from the
// transcript stored here. Every transcript write names the writer's epoch and is refused once another replica took
// over, so an owner that comes back after a pause cannot overwrite the new owner's history.
//
// Written once against the async SQL surface (shared-sql.ts). Lease times are database time: the Postgres side
// passes its own clock expression, SQLite uses its own. One server never opens this store.
import { createHash, randomBytes } from "node:crypto";
import type { BlobStore } from "./blob-store.js";
import type { SharedSql, SharedSqlDatabase, SqlRow } from "./shared-sql.js";

/** SQLite's clock in milliseconds since 1970. */
export const SQLITE_NOW_MS_SQL = "CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER)";

export interface ThreadLease {
  threadId: string;
  /** The saved transcript the Thread writes to. Equals the thread id unless the Thread was resumed from a saved one. */
  savedId: string;
  /** The replica that holds or last held the lease; null after a release. */
  owner: string | null;
  /** Where other replicas forward requests for this Thread, when the owner advertises one. */
  ownerUrl: string | null;
  /** Raised on every change of owner. Transcript writes carry it as a fencing token. */
  epoch: number;
  expiresAt: number;
  /** True while the owner's lease has not lapsed (database time). */
  live: boolean;
}

export type ThreadClaim =
  | { ok: true; epoch: number; takeover: boolean; previousOwner: string | null }
  | { ok: false; lease: ThreadLease };

export interface ThreadTranscriptRecord {
  savedId: string;
  revision: number;
  seq: number;
  /** The transcript as written: JSON text of the saved session. Empty for a deleted one. */
  body: string;
  /** The writer saved it while a turn was running, so that turn may have been cut off. */
  turnInFlight: boolean;
  /** The replica that wrote it, or null for a write outside a lease. */
  writer: string | null;
  deleted: boolean;
  updatedAt: number;
}

/** A live Thread as `liveThreads` lists it. */
export interface LiveThread extends ThreadLease {
  /** Its stored transcript, or null before the first save. */
  transcript: { revision: number; turnInFlight: boolean; deleted: boolean; updatedAt: number } | null;
}

export interface ThreadTranscriptChange { savedId: string; seq: number; revision: number; deleted: boolean }

export class ThreadLeaseLostError extends Error {
  override readonly name = "ThreadLeaseLostError";
  constructor(readonly threadId: string, readonly owner: string | null) {
    super(owner ? `Thread ${threadId} is now owned by replica ${owner}.` : `Thread ${threadId} is no longer leased by this replica.`);
  }
}

export interface ThreadFence { threadId: string; owner: string; epoch: number }

export interface SharedThreadStoreOptions {
  /** SQL expression for the database clock in milliseconds. Defaults to SQLite's. */
  nowSql?: string;
  /** Test seam: replaces the database clock. */
  clock?: () => number;
  /** Where transcripts larger than `inlineLimitBytes` go. Without it every transcript stays in the database. */
  blobs?: BlobStore;
  inlineLimitBytes?: number;
}

const DEFAULT_INLINE_LIMIT = 256 * 1024;
const num = (value: unknown): number => typeof value === "number" ? value : Number(value ?? 0);
const str = (value: unknown): string | null => value === null || value === undefined ? null : String(value);
const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

export class SharedThreadStore {
  readonly #db: SharedSqlDatabase;
  readonly #nowSql: string;
  readonly #clock: (() => number) | undefined;
  readonly #blobs: BlobStore | undefined;
  readonly #inlineLimit: number;
  constructor(db: SharedSqlDatabase, options: SharedThreadStoreOptions = {}) {
    this.#db = db;
    this.#nowSql = options.nowSql ?? SQLITE_NOW_MS_SQL;
    this.#clock = options.clock;
    this.#blobs = options.blobs;
    this.#inlineLimit = options.inlineLimitBytes ?? DEFAULT_INLINE_LIMIT;
  }

  async #now(sql: SharedSql): Promise<number> {
    if (this.#clock) return this.#clock();
    const rows = await sql.all(`SELECT ${this.#nowSql} AS now`);
    return num(rows[0]?.now);
  }

  #lease(row: SqlRow, now: number): ThreadLease {
    const owner = str(row.owner);
    const expiresAt = num(row.lease_expires_at);
    return { threadId: String(row.thread_id), savedId: String(row.saved_id), owner, ownerUrl: str(row.owner_url), epoch: num(row.epoch), expiresAt, live: owner !== null && expiresAt > now };
  }

  /** Database time in milliseconds. */
  now(): Promise<number> { return this.#now(this.#db); }

  /**
   * Take or renew the lease on a Thread. A new Thread starts at epoch 1. The current owner renews and keeps its epoch.
   * A lease that was released or has lapsed is taken over and its epoch raised. A live lease of another replica is refused.
   */
  claim(input: { threadId: string; savedId: string; owner: string; ownerUrl?: string | null; ttlMs: number }): Promise<ThreadClaim> {
    return this.#db.transaction(async tx => {
      const now = await this.#now(tx);
      const expires = now + input.ttlMs;
      const row = (await tx.all("SELECT * FROM zero_ha_threads WHERE thread_id = ?", [input.threadId]))[0];
      if (!row) {
        await tx.run("INSERT INTO zero_ha_threads (thread_id, saved_id, owner, owner_url, epoch, lease_expires_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
          [input.threadId, input.savedId, input.owner, input.ownerUrl ?? null, expires, now]);
        return { ok: true, epoch: 1, takeover: false, previousOwner: null };
      }
      const lease = this.#lease(row, now);
      if (lease.owner === input.owner) {
        await tx.run("UPDATE zero_ha_threads SET lease_expires_at = ?, owner_url = ?, updated_at = ? WHERE thread_id = ? AND owner = ? AND epoch = ?",
          [expires, input.ownerUrl ?? null, now, input.threadId, input.owner, lease.epoch]);
        return { ok: true, epoch: lease.epoch, takeover: false, previousOwner: input.owner };
      }
      if (lease.live) return { ok: false, lease };
      const changed = await tx.run("UPDATE zero_ha_threads SET owner = ?, owner_url = ?, epoch = epoch + 1, lease_expires_at = ?, updated_at = ? WHERE thread_id = ? AND epoch = ?",
        [input.owner, input.ownerUrl ?? null, expires, now, input.threadId, lease.epoch]);
      if (changed !== 1) throw new Error("The Thread lease changed during a locked claim.");
      return { ok: true, epoch: lease.epoch + 1, takeover: true, previousOwner: lease.owner };
    });
  }

  /** Extend every lease `owner` holds. Returns the Threads it still holds, with their epochs. */
  renew(owner: string, ttlMs: number): Promise<Map<string, number>> {
    return this.#db.transaction(async tx => {
      const now = await this.#now(tx);
      await tx.run("UPDATE zero_ha_threads SET lease_expires_at = ?, updated_at = ? WHERE owner = ?", [now + ttlMs, now, owner]);
      const rows = await tx.all("SELECT thread_id, epoch FROM zero_ha_threads WHERE owner = ?", [owner]);
      return new Map(rows.map(row => [String(row.thread_id), num(row.epoch)]));
    });
  }

  /** Give the Thread up so another replica can take it at once. False when `owner` no longer held it. */
  release(threadId: string, owner: string): Promise<boolean> {
    return this.#db.transaction(async tx => {
      const now = await this.#now(tx);
      return (await tx.run("UPDATE zero_ha_threads SET owner = NULL, owner_url = NULL, lease_expires_at = 0, updated_at = ? WHERE thread_id = ? AND owner = ?", [now, threadId, owner])) > 0;
    });
  }

  async lease(threadId: string): Promise<ThreadLease | null> {
    const now = await this.#now(this.#db);
    const row = (await this.#db.all("SELECT * FROM zero_ha_threads WHERE thread_id = ?", [threadId]))[0];
    return row ? this.#lease(row, now) : null;
  }

  /**
   * Every live Thread on any replica (newest first, at most `limit`), with the revision and state of its transcript, so
   * a replica can list the Threads the others run next to its own.
   */
  async liveThreads(limit = 500): Promise<LiveThread[]> {
    const now = await this.#now(this.#db);
    const rows = await this.#db.all(
      `SELECT t.thread_id, t.saved_id, t.owner, t.owner_url, t.epoch, t.lease_expires_at, t.updated_at,
              x.revision AS transcript_revision, x.turn_in_flight AS transcript_turn_in_flight, x.deleted AS transcript_deleted, x.updated_at AS transcript_updated_at
         FROM zero_ha_threads t LEFT JOIN zero_ha_thread_transcripts x ON x.saved_id = t.saved_id
        WHERE t.owner IS NOT NULL AND t.lease_expires_at > ? ORDER BY COALESCE(x.updated_at, t.updated_at) DESC, t.thread_id LIMIT ?`, [now, limit]);
    return rows.map(row => ({
      ...this.#lease(row, now),
      transcript: row.transcript_revision === null || row.transcript_revision === undefined ? null
        : { revision: num(row.transcript_revision), turnInFlight: num(row.transcript_turn_in_flight) === 1, deleted: num(row.transcript_deleted) === 1, updatedAt: num(row.transcript_updated_at) },
    }));
  }

  /** The live Thread bound to a saved transcript, if a replica holds one. */
  async liveForSaved(savedId: string): Promise<ThreadLease | null> {
    const now = await this.#now(this.#db);
    const rows = await this.#db.all("SELECT * FROM zero_ha_threads WHERE saved_id = ? AND owner IS NOT NULL AND lease_expires_at > ? ORDER BY updated_at DESC", [savedId, now]);
    return rows[0] ? this.#lease(rows[0], now) : null;
  }

  #blobKey(savedId: string, digest: string): string { return `t-${sha256(savedId).slice(0, 32)}-${digest}`; }

  /**
   * Store the transcript of a saved Thread. With `fence`, the write is refused with ThreadLeaseLostError unless the
   * writer still owns the Thread at that epoch. A transcript larger than the inline limit goes to the blob store
   * (content-addressed, written before the record so a reader never meets a missing blob).
   */
  async putTranscript(input: { savedId: string; body: string; turnInFlight?: boolean; fence?: ThreadFence }): Promise<{ revision: number; seq: number }> {
    const digest = sha256(input.body);
    const size = Buffer.byteLength(input.body);
    const blobKey = this.#blobs && size > this.#inlineLimit ? this.#blobKey(input.savedId, digest) : null;
    if (blobKey) await this.#blobs!.put(blobKey, input.body);
    const seen: { previousBlob: string | null; checked: boolean } = { previousBlob: null, checked: false };
    try {
      const result = await this.#db.transaction(async tx => {
        const now = await this.#now(tx);
        if (input.fence) {
          const lease = (await tx.all("SELECT owner, epoch FROM zero_ha_threads WHERE thread_id = ?", [input.fence.threadId]))[0];
          if (!lease || str(lease.owner) !== input.fence.owner || num(lease.epoch) !== input.fence.epoch) throw new ThreadLeaseLostError(input.fence.threadId, lease ? str(lease.owner) : null);
        }
        const current = (await tx.all("SELECT revision, blob_key FROM zero_ha_thread_transcripts WHERE saved_id = ?", [input.savedId]))[0];
        const seq = num((await tx.all("SELECT COALESCE(MAX(seq), 0) AS seq FROM zero_ha_thread_transcripts"))[0]?.seq) + 1;
        const revision = current ? num(current.revision) + 1 : 1;
        seen.previousBlob = current ? str(current.blob_key) : null;
        seen.checked = true;
        const values = [revision, seq, blobKey ? null : input.body, blobKey, size, digest, input.turnInFlight ? 1 : 0, input.fence?.owner ?? null, now];
        if (current) await tx.run("UPDATE zero_ha_thread_transcripts SET revision = ?, seq = ?, body = ?, blob_key = ?, size = ?, digest = ?, turn_in_flight = ?, writer = ?, deleted = 0, updated_at = ? WHERE saved_id = ?", [...values, input.savedId]);
        else await tx.run("INSERT INTO zero_ha_thread_transcripts (revision, seq, body, blob_key, size, digest, turn_in_flight, writer, deleted, updated_at, saved_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)", [...values, input.savedId]);
        return { revision, seq };
      });
      if (seen.previousBlob && seen.previousBlob !== blobKey) await this.#blobs?.delete(seen.previousBlob).catch(() => undefined);
      return result;
    } catch (error) {
      // A refused write leaves no blob behind unless the record already names it.
      if (blobKey) {
        let referenced = seen.previousBlob === blobKey;
        if (!referenced && !seen.checked) {
          try {
            const row = (await this.#db.all("SELECT blob_key FROM zero_ha_thread_transcripts WHERE saved_id = ?", [input.savedId]))[0];
            referenced = str(row?.blob_key) === blobKey;
          } catch {
            // If we cannot confirm the blob is unreferenced, keep it rather than risk deleting a live transcript.
            referenced = true;
          }
        }
        if (!referenced) await this.#blobs!.delete(blobKey).catch(() => undefined);
      }
      throw error;
    }
  }

  async getTranscript(savedId: string): Promise<ThreadTranscriptRecord | null> {
    const row = (await this.#db.all("SELECT * FROM zero_ha_thread_transcripts WHERE saved_id = ?", [savedId]))[0];
    if (!row) return null;
    const deleted = num(row.deleted) === 1;
    let body = deleted ? "" : str(row.body) ?? "";
    const blobKey = str(row.blob_key);
    if (!deleted && blobKey) {
      if (!this.#blobs) throw new Error("This transcript is in the shared blob store, which this replica has not configured (ZERO_HA_BLOB_DIR).");
      const data = await this.#blobs.get(blobKey);
      if (!data) throw new Error(`The shared blob for transcript ${savedId} is missing.`);
      body = data.toString("utf8");
    }
    if (!deleted && sha256(body) !== str(row.digest)) throw new Error(`The shared transcript ${savedId} does not match its digest.`);
    return { savedId, revision: num(row.revision), seq: num(row.seq), body, turnInFlight: num(row.turn_in_flight) === 1, writer: str(row.writer), deleted, updatedAt: num(row.updated_at) };
  }

  /** The current revision of a saved transcript without its body, so a replica can tell whether its copy is current. */
  async transcriptRevision(savedId: string): Promise<{ revision: number; deleted: boolean } | null> {
    const row = (await this.#db.all("SELECT revision, deleted FROM zero_ha_thread_transcripts WHERE saved_id = ?", [savedId]))[0];
    return row ? { revision: num(row.revision), deleted: num(row.deleted) === 1 } : null;
  }

  /** Mark a saved transcript deleted (other replicas remove their copies) and forget the Threads bound to it. */
  async deleteTranscript(savedId: string): Promise<void> {
    const seen: { blobKey: string | null } = { blobKey: null };
    await this.#db.transaction(async tx => {
      const now = await this.#now(tx);
      const current = (await tx.all("SELECT revision, blob_key FROM zero_ha_thread_transcripts WHERE saved_id = ?", [savedId]))[0];
      const seq = num((await tx.all("SELECT COALESCE(MAX(seq), 0) AS seq FROM zero_ha_thread_transcripts"))[0]?.seq) + 1;
      seen.blobKey = current ? str(current.blob_key) : null;
      if (current) await tx.run("UPDATE zero_ha_thread_transcripts SET revision = revision + 1, seq = ?, body = NULL, blob_key = NULL, size = 0, digest = '', turn_in_flight = 0, writer = NULL, deleted = 1, updated_at = ? WHERE saved_id = ?", [seq, now, savedId]);
      else await tx.run("INSERT INTO zero_ha_thread_transcripts (saved_id, revision, seq, body, blob_key, size, digest, turn_in_flight, writer, deleted, updated_at) VALUES (?, 1, ?, NULL, NULL, 0, '', 0, NULL, 1, ?)", [savedId, seq, now]);
      await tx.run("DELETE FROM zero_ha_threads WHERE saved_id = ?", [savedId]);
    });
    if (seen.blobKey) await this.#blobs?.delete(seen.blobKey).catch(() => undefined);
  }

  /** Transcript changes after `seq`, oldest first. Writes take the store's lock, so commit order matches `seq`. */
  async changesSince(seq: number, limit = 500): Promise<ThreadTranscriptChange[]> {
    const rows = await this.#db.all("SELECT saved_id, seq, revision, deleted FROM zero_ha_thread_transcripts WHERE seq > ? ORDER BY seq LIMIT ?", [seq, limit]);
    return rows.map(row => ({ savedId: String(row.saved_id), seq: num(row.seq), revision: num(row.revision), deleted: num(row.deleted) === 1 }));
  }

  /** A random secret shared by every replica, made by the first one that asks. */
  sharedSecret(name: string): Promise<string> {
    return this.#db.transaction(async tx => {
      const row = (await tx.all("SELECT value FROM zero_ha_cluster_secrets WHERE name = ?", [name]))[0];
      if (row) return String(row.value);
      const value = randomBytes(32).toString("hex");
      await tx.run("INSERT INTO zero_ha_cluster_secrets (name, value, created_at) VALUES (?, ?, ?)", [name, value, await this.#now(tx)]);
      return value;
    });
  }
}

/**
 * Tables for the shared Thread store, in SQLite. Tests use these; the shared database gets the same tables from its
 * own migration (enterprise/src/ha/migrate.ts, "thread leases and transcripts").
 */
export const SHARED_THREAD_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS zero_ha_threads (thread_id TEXT PRIMARY KEY, saved_id TEXT NOT NULL, owner TEXT, owner_url TEXT, epoch INTEGER NOT NULL, lease_expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS zero_ha_threads_owner ON zero_ha_threads(owner);
CREATE INDEX IF NOT EXISTS zero_ha_threads_saved ON zero_ha_threads(saved_id);
CREATE TABLE IF NOT EXISTS zero_ha_thread_transcripts (saved_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, seq INTEGER NOT NULL, body TEXT, blob_key TEXT, size INTEGER NOT NULL, digest TEXT NOT NULL, turn_in_flight INTEGER NOT NULL, writer TEXT, deleted INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS zero_ha_thread_transcripts_seq ON zero_ha_thread_transcripts(seq);
CREATE TABLE IF NOT EXISTS zero_ha_cluster_secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER NOT NULL);
`;
