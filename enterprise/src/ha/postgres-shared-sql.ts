// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// The async SQL surface the open engine's shared stores run on (Sentinels, workflows, webhook deliveries; see
// docs/design/ha-server.md Phase 3). The stores write portable SQL with `?` placeholders; this turns them into
// numbered parameters. A transaction takes one transaction-level advisory lock per store, so writes from every
// replica run one at a time, as SQLite's BEGIN IMMEDIATE does on one machine.
import type { Pool, PoolClient } from "pg";

/** Fixed advisory-lock keys, one per shared store. Arbitrary but fixed, distinct from migrations, leaders and audit. */
export const SHARED_STORE_LOCK_KEYS = { sentinels: 7_204_061_301, workflows: 7_204_061_302, workflowTriggers: 7_204_061_303, threads: 7_204_061_304, workers: 7_204_061_305 } as const;

/** PostgreSQL's clock in milliseconds since 1970, for stores that keep leases in database time. */
export const POSTGRES_NOW_MS_SQL = "CAST(FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000) AS BIGINT)";

export type HaSqlRow = Record<string, unknown>;
export interface HaSql {
  all(sql: string, params?: readonly unknown[]): Promise<HaSqlRow[]>;
  run(sql: string, params?: readonly unknown[]): Promise<number>;
}

/** `?` outside quoted text becomes `$1`, `$2`, ... */
export function numberPlaceholders(sql: string): string {
  let out = "";
  let index = 0;
  let quote: string | null = null;
  for (const char of sql) {
    if (quote) { if (char === quote) quote = null; out += char; continue; }
    if (char === "'" || char === "\"") { quote = char; out += char; continue; }
    out += char === "?" ? `$${++index}` : char;
  }
  return out;
}

const over = (client: Pool | PoolClient): HaSql => ({
  all: async (sql, params = []) => (await client.query(numberPlaceholders(sql), [...params])).rows as HaSqlRow[],
  run: async (sql, params = []) => (await client.query(numberPlaceholders(sql), [...params])).rowCount ?? 0,
});

export class PostgresSharedSql implements HaSql {
  readonly #pool: Pool;
  readonly #lockKey: number;
  readonly #direct: HaSql;
  constructor(pool: Pool, options: { lockKey: number }) { this.#pool = pool; this.#lockKey = options.lockKey; this.#direct = over(pool); }
  all(sql: string, params?: readonly unknown[]): Promise<HaSqlRow[]> { return this.#direct.all(sql, params); }
  run(sql: string, params?: readonly unknown[]): Promise<number> { return this.#direct.run(sql, params); }
  async transaction<T>(fn: (tx: HaSql) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      try {
        await client.query("SELECT pg_advisory_xact_lock($1)", [this.#lockKey]);
        const result = await fn(over(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    } finally {
      client.release();
    }
  }
  async close(): Promise<void> { /* pool owned by the session handle */ }
}
