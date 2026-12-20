// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Change notices between replicas over PostgreSQL LISTEN and NOTIFY (docs/design/ha-server.md, Phase 5 "Event
// fan-out"). Every replica listens on one dedicated connection. A replica that changes shared state sends a small
// notice: its replica id, a kind and an id, never the data, well under the 8 KB NOTIFY limit. Receivers read the
// rows themselves. A notice can be lost (a dropped connection, a replica that starts later), so clients keep polling;
// after the listening connection comes back, receivers get one `all` notice and read everything again.
import type { Pool, PoolClient } from "pg";

export const CHANGE_CHANNEL = "zero_ha_changes";
const KINDS = new Set(["findings", "sentinel", "workflow", "report", "conversation", "all"]);

export type HaChangeKind = "findings" | "sentinel" | "workflow" | "report" | "conversation" | "all";
export interface HaChangeNotice { kind: HaChangeKind; id: string }

export interface PostgresChangeFeedOptions {
  /** This replica. Its own notices come back from PostgreSQL and are dropped. */
  replicaId: string;
  channel?: string;
  /** Wait before listening again after the connection was lost. */
  reconnectMs?: number;
  onError?: (error: unknown) => void;
}

export class PostgresChangeFeed {
  readonly #pool: Pool;
  readonly #replicaId: string;
  readonly #channel: string;
  readonly #reconnectMs: number;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #listeners = new Set<(notice: HaChangeNotice) => void>();
  #client: PoolClient | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #connecting: Promise<void> | undefined;
  #closed = false;
  #publishFailing = false;
  #listened = false;

  constructor(pool: Pool, options: PostgresChangeFeedOptions) {
    this.#pool = pool;
    this.#replicaId = options.replicaId;
    this.#channel = options.channel ?? CHANGE_CHANNEL;
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(this.#channel)) throw new Error("The change channel must be a plain lower-case identifier.");
    this.#reconnectMs = options.reconnectMs ?? 2_000;
    this.#onError = options.onError;
  }

  /** Start listening. A failure is reported and retried; it does not stop the replica. */
  start(): Promise<void> { return this.#listen(); }

  /** True while the listening connection is up. */
  listening(): boolean { return this.#client !== undefined; }

  #detach: (() => void) | undefined;

  #listen(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#connecting ??= (async () => {
      let client: PoolClient | undefined;
      let detach: (() => void) | undefined;
      try {
        client = await this.#pool.connect();
        const active = client;
        const onNotification = (message: { channel?: string; payload?: string }) => {
          if (message.channel === this.#channel) this.#receive(message.payload);
        };
        const onError = (error: unknown) => this.#lost(active, error);
        const onEnd = () => this.#lost(active, new Error("The change feed connection ended."));
        detach = () => {
          active.removeListener("notification", onNotification);
          active.removeListener("error", onError);
          active.removeListener("end", onEnd);
        };
        active.on("notification", onNotification);
        active.on("error", onError);
        active.on("end", onEnd);
        await active.query(`LISTEN ${this.#channel}`);
        if (this.#closed) { detach(); active.release(true); return; }
        this.#client = active;
        this.#detach = detach;
        // Notices sent while this replica was not listening are gone: tell receivers to read again.
        if (this.#listened) this.#deliver({ kind: "all", id: "*" });
        this.#listened = true;
      } catch (error) {
        detach?.();
        client?.release(true);
        this.#onError?.(error);
        this.#retry();
      }
    })().finally(() => { this.#connecting = undefined; });
    return this.#connecting;
  }

  #lost(client: PoolClient, error: unknown): void {
    if (this.#client !== client) return;
    this.#client = undefined;
    const detach = this.#detach;
    this.#detach = undefined;
    detach?.();
    try { client.release(true); } catch { /* already released */ }
    if (this.#closed) return;
    this.#onError?.(error);
    this.#retry();
  }

  #retry(): void {
    if (this.#closed || this.#timer) return;
    this.#timer = setTimeout(() => { this.#timer = undefined; void this.#listen(); }, this.#reconnectMs);
    this.#timer.unref?.();
  }

  #receive(payload: string | undefined): void {
    if (!payload || payload.length > 1024) return;
    let value: unknown;
    try { value = JSON.parse(payload); } catch { return; }
    if (!value || typeof value !== "object") return;
    const { r, k, i } = value as Record<string, unknown>;
    if (r === this.#replicaId || typeof k !== "string" || !KINDS.has(k) || typeof i !== "string" || !i || i.length > 160) return;
    this.#deliver({ kind: k as HaChangeKind, id: i });
  }

  #deliver(notice: HaChangeNotice): void {
    for (const listener of this.#listeners) { try { listener({ ...notice }); } catch { /* one listener cannot stop the others */ } }
  }

  /** Send a notice to the other replicas. Never throws; a failure is reported once per outage. */
  publish(notice: HaChangeNotice): void {
    if (this.#closed || !KINDS.has(notice.kind) || typeof notice.id !== "string" || !notice.id || notice.id.length > 160) return;
    const payload = JSON.stringify({ r: this.#replicaId, k: notice.kind, i: notice.id });
    this.#pool.query("SELECT pg_notify($1, $2)", [this.#channel, payload]).then(
      () => { this.#publishFailing = false; },
      error => { if (!this.#publishFailing) this.#onError?.(error); this.#publishFailing = true; },
    );
  }

  subscribe(listener: (notice: HaChangeNotice) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#connecting;
    const client = this.#client;
    const detach = this.#detach;
    this.#client = undefined;
    this.#detach = undefined;
    this.#listeners.clear();
    if (client) {
      detach?.();
      await client.query(`UNLISTEN ${this.#channel}`).catch(() => undefined);
      client.release();
    }
  }
}
