// A small async SQL surface for stores that several server replicas share (see docs/design/ha-server.md, Phase 3).
// The store logic lives here in the open engine and writes portable SQL with `?` placeholders. The shared
// database behind it (PostgreSQL, enterprise feature `ha`) is opened by the CLI's HA bridge. The SQLite
// adapter below runs the same stores in tests without a server.
import { createShimmedDatabase, type ShimmedDatabase } from "./wasm-shim.js";

export type SqlRow = Record<string, unknown>;
export type MaybePromise<T> = T | Promise<T>;

export interface SharedSql {
  all(sql: string, params?: readonly unknown[]): Promise<SqlRow[]>;
  /** Returns the number of rows changed. */
  run(sql: string, params?: readonly unknown[]): Promise<number>;
}

export interface SharedSqlDatabase extends SharedSql {
  /**
   * One transaction that holds this store's write lock, so writes from every replica run one at a time, as
   * SQLite's BEGIN IMMEDIATE does on one machine. Reads outside a transaction take no lock.
   */
  transaction<T>(fn: (tx: SharedSql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** The same async surface over one SQLite connection. Every call runs in order, so a transaction is never interleaved. */
export class SqliteSharedSql implements SharedSqlDatabase {
  readonly #db: ShimmedDatabase;
  #queue: Promise<unknown> = Promise.resolve();
  constructor(pathOrDb: string | ShimmedDatabase, ddl?: string) {
    this.#db = typeof pathOrDb === "string" ? createShimmedDatabase(pathOrDb) : pathOrDb;
    if (typeof pathOrDb === "string") this.#db.pragma("busy_timeout = 5000");
    if (ddl) this.#db.exec(ddl);
  }
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => undefined);
    return next;
  }
  readonly #direct: SharedSql = {
    all: async (sql, params = []) => this.#db.prepare(sql).all(...params) as SqlRow[],
    run: async (sql, params = []) => this.#db.prepare(sql).run(...params).changes,
  };
  all(sql: string, params: readonly unknown[] = []): Promise<SqlRow[]> { return this.#serial(() => this.#direct.all(sql, params)); }
  run(sql: string, params: readonly unknown[] = []): Promise<number> { return this.#serial(() => this.#direct.run(sql, params)); }
  transaction<T>(fn: (tx: SharedSql) => Promise<T>): Promise<T> {
    return this.#serial(async () => {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn(this.#direct);
        this.#db.exec("COMMIT");
        return result;
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    });
  }
  async close(): Promise<void> { await this.#queue; this.#db.close(); }
}

/**
 * Tables for the shared Sentinel, workflow and webhook-delivery stores, in SQLite. Tests use these; the shared
 * database gets the same tables from its own migrations (enterprise/src/ha/migrate.ts, versions 9 and 11).
 */
export const SHARED_STORE_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS zero_ha_sentinels (id TEXT PRIMARY KEY, version INTEGER NOT NULL, status TEXT NOT NULL, owner TEXT NOT NULL, sentinel_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS zero_ha_sentinel_activations (id TEXT PRIMARY KEY, sentinel_id TEXT NOT NULL, status TEXT NOT NULL, mission_id TEXT, automation_id TEXT, activation_json TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT);
CREATE TABLE IF NOT EXISTS zero_ha_sentinel_files (sentinel_id TEXT NOT NULL, path TEXT NOT NULL, revision INTEGER NOT NULL, content TEXT NOT NULL, author_kind TEXT NOT NULL, author TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (sentinel_id, path));
CREATE TABLE IF NOT EXISTS zero_ha_sentinel_file_revisions (sentinel_id TEXT NOT NULL, path TEXT NOT NULL, revision INTEGER NOT NULL, content TEXT NOT NULL, digest TEXT NOT NULL, author_kind TEXT NOT NULL, author TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (sentinel_id, path, revision));
CREATE TABLE IF NOT EXISTS zero_ha_sentinel_triggers (id TEXT PRIMARY KEY, sentinel_id TEXT NOT NULL, automation_id TEXT NOT NULL, kind TEXT NOT NULL, enabled INTEGER NOT NULL, next_fire_at TEXT, active_claim TEXT, trigger_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS zero_ha_agent_turns (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, session_id TEXT, seq INTEGER, origin TEXT NOT NULL, origin_json TEXT NOT NULL, trigger_id TEXT, status TEXT NOT NULL, idempotency_key TEXT, cost_usd REAL, error TEXT, note TEXT, skipped_reason TEXT, owner_pid INTEGER, queued_at TEXT, started_at TEXT, finished_at TEXT, legacy_activation_id TEXT, owner_replica TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS zero_ha_agent_turns_key ON zero_ha_agent_turns(agent_id, idempotency_key);
CREATE TABLE IF NOT EXISTS zero_ha_workflow_definitions (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, definition_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS zero_ha_workflow_definition_versions (workflow_id TEXT NOT NULL, revision INTEGER NOT NULL, definition_json TEXT NOT NULL, parent_revision INTEGER, restored_from_revision INTEGER, digest TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (workflow_id, revision));
CREATE TABLE IF NOT EXISTS zero_ha_workflow_executions (id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, workflow_revision INTEGER NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL, execution_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS zero_ha_workflow_execution_results (execution_id TEXT PRIMARY KEY, result_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS zero_ha_workflow_triggers (id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, enabled INTEGER NOT NULL, next_fire_at TEXT NOT NULL, active_claim TEXT, trigger_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS zero_ha_learning_events (id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS zero_ha_learning_work (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL, lease_until INTEGER, claim_token TEXT, owner TEXT, UNIQUE (event_id, kind));
CREATE TABLE IF NOT EXISTS zero_ha_webhook_deliveries (key TEXT PRIMARY KEY, claimed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS zero_ha_replica_leases (replica_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, renewed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
`;
