// The worker list several server replicas share (see docs/design/ha-server.md, Phase 4 "Workers").
//
// Workers and their heartbeats are rows in each replica's own database. With a shared database every replica
// publishes its rows here every few seconds, replacing what it published before, and the queue panel lists every
// replica's workers. A replica that stops publishing (it died or left) drops out of the list after `staleMs`, so a dead
// replica's workers do not show as running forever.
//
// Written once against the async SQL surface (shared-sql.ts). Publish times are database time: the Postgres side
// passes its own clock expression, SQLite uses its own. One server never opens this store.
import type { SharedSqlDatabase, SqlRow } from "./shared-sql.js";
import { SQLITE_NOW_MS_SQL } from "./shared-threads.js";

/** A worker row as the local `workers` table holds it, plus the replica that published it. */
export type SharedWorkerRow = Record<string, unknown> & { id: string; heartbeatAt: string; replica: string };

export interface SharedWorkerStoreOptions {
  /** SQL expression for the database clock in milliseconds. Defaults to SQLite's. */
  nowSql?: string;
  /** A replica whose last publish is older than this is left out of the list. Default 30 seconds. */
  staleMs?: number;
}

const MAX_ROWS_PER_REPLICA = 200;

export class SharedWorkerStore {
  readonly #db: SharedSqlDatabase;
  readonly #nowSql: string;
  readonly #staleMs: number;
  constructor(db: SharedSqlDatabase, options: SharedWorkerStoreOptions = {}) {
    this.#db = db;
    this.#nowSql = options.nowSql ?? SQLITE_NOW_MS_SQL;
    this.#staleMs = options.staleMs ?? 30_000;
  }

  /**
   * Replace what `replica` published with `rows` (its local workers, newest heartbeat first). An empty list still
   * counts as a publish: the replica is alive and has no workers.
   */
  publish(replica: string, rows: ReadonlyArray<Record<string, unknown>>): Promise<void> {
    return this.#db.transaction(async tx => {
      const now = Number((await tx.all(`SELECT ${this.#nowSql} AS now`))[0]?.now ?? 0);
      await tx.run("DELETE FROM zero_ha_workers WHERE replica = ?", [replica]);
      // The marker row says the replica published, even with no workers.
      await tx.run("INSERT INTO zero_ha_workers (replica, id, row, heartbeat_at, published_at) VALUES (?, '', '{}', '', ?)", [replica, now]);
      for (const row of rows.slice(0, MAX_ROWS_PER_REPLICA)) {
        if (typeof row.id !== "string" || !row.id) continue;
        await tx.run("INSERT INTO zero_ha_workers (replica, id, row, heartbeat_at, published_at) VALUES (?, ?, ?, ?, ?)",
          [replica, row.id, JSON.stringify(row), typeof row.heartbeatAt === "string" ? row.heartbeatAt : "", now]);
      }
    });
  }

  /** Remove what `replica` published (a clean stop). */
  async withdraw(replica: string): Promise<void> { await this.#db.run("DELETE FROM zero_ha_workers WHERE replica = ?", [replica]); }

  /** Every live replica's workers, newest heartbeat first, each marked with its replica. `staleMs` overrides the store's window. */
  async list(limit = 50, staleMs = this.#staleMs): Promise<SharedWorkerRow[]> {
    const rows = await this.#db.all(
      `SELECT replica, row FROM zero_ha_workers WHERE id <> '' AND published_at > ${this.#nowSql} - ? ORDER BY heartbeat_at DESC, replica, id LIMIT ?`,
      [staleMs, limit]);
    return rows.flatMap((row: SqlRow) => {
      try {
        const parsed = JSON.parse(String(row.row)) as Record<string, unknown>;
        return typeof parsed.id === "string" ? [{ ...parsed, id: parsed.id, heartbeatAt: String(parsed.heartbeatAt ?? ""), replica: String(row.replica) }] : [];
      } catch { return []; }
    });
  }
}

/** The SQLite tables of the shared worker list, for tests and the SQLite adapter. */
export const SHARED_WORKER_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS zero_ha_workers (replica TEXT NOT NULL, id TEXT NOT NULL, row TEXT NOT NULL, heartbeat_at TEXT NOT NULL, published_at INTEGER NOT NULL, PRIMARY KEY (replica, id));
CREATE INDEX IF NOT EXISTS zero_ha_workers_heartbeat ON zero_ha_workers(heartbeat_at);
`;
