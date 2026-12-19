// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Sign-in state and counters in the shared database, so any replica can finish a sign-in another began
// and rate limits count across replicas. Keys of state entries are stored as SHA-256 hashes.
import { createHash } from "node:crypto";
import type { Pool } from "pg";

export type HaAuthStateKind = "oidc-pending" | "saml-pending" | "saml-ticket" | "saml-cache";
export interface HaAuthStateEntry { value: unknown; createdAt: number; expiresAt: number }
export type HaCounterKind = "team-login" | "access-login" | "access-login-global" | "scim-failures" | "webhook-source" | "webhook-global";
export interface HaCounterRow { count: number; windowEnd: number; lockedUntil: number }

const keyOf = (key: string): string => createHash("sha256").update(key).digest("hex");

export class PostgresAuthStateStore {
  readonly #pool: Pool;
  constructor(pool: Pool) { this.#pool = pool; }

  async put(kind: HaAuthStateKind, key: string, value: unknown, expiresAt: number, now: number, options: { ifAbsent?: boolean } = {}): Promise<boolean> {
    const k = keyOf(key);
    if (!options.ifAbsent) {
      await this.#pool.query(
        `INSERT INTO zero_ha_auth_state (kind, key, value, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (kind, key) DO UPDATE SET value = EXCLUDED.value, created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at`,
        [kind, k, JSON.stringify(value ?? null), now, expiresAt],
      );
      return true;
    }
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM zero_ha_auth_state WHERE kind = $1 AND key = $2 AND expires_at <= $3", [kind, k, now]);
      const inserted = await client.query(
        `INSERT INTO zero_ha_auth_state (kind, key, value, created_at, expires_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (kind, key) DO NOTHING`,
        [kind, k, JSON.stringify(value ?? null), now, expiresAt],
      );
      await client.query("COMMIT");
      return (inserted.rowCount ?? 0) > 0;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async get(kind: HaAuthStateKind, key: string, now: number): Promise<HaAuthStateEntry | null> {
    const found = await this.#pool.query("SELECT value, created_at, expires_at FROM zero_ha_auth_state WHERE kind = $1 AND key = $2 AND expires_at > $3", [kind, keyOf(key), now]);
    const row = found.rows[0];
    return row ? { value: row.value, createdAt: Number(row.created_at), expiresAt: Number(row.expires_at) } : null;
  }

  async take(kind: HaAuthStateKind, key: string, now: number): Promise<HaAuthStateEntry | null> {
    const removed = await this.#pool.query("DELETE FROM zero_ha_auth_state WHERE kind = $1 AND key = $2 RETURNING value, created_at, expires_at", [kind, keyOf(key)]);
    const row = removed.rows[0];
    if (!row || Number(row.expires_at) <= now) return null;
    return { value: row.value, createdAt: Number(row.created_at), expiresAt: Number(row.expires_at) };
  }

  async delete(kind: HaAuthStateKind, key: string): Promise<boolean> {
    return ((await this.#pool.query("DELETE FROM zero_ha_auth_state WHERE kind = $1 AND key = $2", [kind, keyOf(key)])).rowCount ?? 0) > 0;
  }

  async count(kind: HaAuthStateKind, now: number): Promise<number> {
    const result = await this.#pool.query("SELECT COUNT(*) AS n FROM zero_ha_auth_state WHERE kind = $1 AND expires_at > $2", [kind, now]);
    return Number(result.rows[0].n);
  }

  async countWhere(kind: HaAuthStateKind, field: string, match: string, now: number): Promise<number> {
    const result = await this.#pool.query("SELECT COUNT(*) AS n FROM zero_ha_auth_state WHERE kind = $1 AND expires_at > $2 AND value ->> $3 = $4", [kind, now, field, match]);
    return Number(result.rows[0].n);
  }

  async deleteExpired(kind: HaAuthStateKind, now: number): Promise<number> {
    return (await this.#pool.query("DELETE FROM zero_ha_auth_state WHERE kind = $1 AND expires_at <= $2", [kind, now])).rowCount ?? 0;
  }

  async close(): Promise<void> { /* the pool belongs to the session store handle */ }
}

const toRow = (row: Record<string, unknown>): HaCounterRow => ({ count: Number(row.count), windowEnd: Number(row.window_end), lockedUntil: Number(row.locked_until) });

export class PostgresCounterStore {
  readonly #pool: Pool;
  constructor(pool: Pool) { this.#pool = pool; }

  async get(kind: HaCounterKind, key: string): Promise<HaCounterRow | null> {
    const found = await this.#pool.query("SELECT count, window_end, locked_until FROM zero_ha_counters WHERE kind = $1 AND key = $2", [kind, key]);
    return found.rows[0] ? toRow(found.rows[0]) : null;
  }

  async update(kind: HaCounterKind, key: string, change: (row: HaCounterRow | null) => HaCounterRow | null): Promise<HaCounterRow | null> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize writers of one counter, including the first write when the row does not exist yet.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [kind, key]);
      const found = await client.query("SELECT count, window_end, locked_until FROM zero_ha_counters WHERE kind = $1 AND key = $2 FOR UPDATE", [kind, key]);
      const next = change(found.rows[0] ? toRow(found.rows[0]) : null);
      if (next === null) {
        await client.query("DELETE FROM zero_ha_counters WHERE kind = $1 AND key = $2", [kind, key]);
      } else {
        await client.query(
          `INSERT INTO zero_ha_counters (kind, key, count, window_end, locked_until) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (kind, key) DO UPDATE SET count = EXCLUDED.count, window_end = EXCLUDED.window_end, locked_until = EXCLUDED.locked_until`,
          [kind, key, next.count, next.windowEnd, next.lockedUntil],
        );
      }
      await client.query("COMMIT");
      return next === null ? null : { ...next };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async size(kind: HaCounterKind): Promise<number> {
    const result = await this.#pool.query("SELECT COUNT(*) AS n FROM zero_ha_counters WHERE kind = $1", [kind]);
    return Number(result.rows[0].n);
  }

  async deleteEnded(kind: HaCounterKind, before: number): Promise<number> {
    return (await this.#pool.query("DELETE FROM zero_ha_counters WHERE kind = $1 AND window_end <= $2", [kind, before])).rowCount ?? 0;
  }

  async clearKind(kind: HaCounterKind): Promise<void> {
    await this.#pool.query("DELETE FROM zero_ha_counters WHERE kind = $1", [kind]);
  }

  async touch(kind: HaCounterKind, key: string, at: number): Promise<void> {
    await this.#pool.query("UPDATE zero_ha_counters SET touched = $3 WHERE kind = $1 AND key = $2", [kind, key, at]);
  }

  async trimOldest(kind: HaCounterKind, keep: number): Promise<number> {
    return (await this.#pool.query(
      "DELETE FROM zero_ha_counters WHERE kind = $1 AND key IN (SELECT key FROM zero_ha_counters WHERE kind = $1 ORDER BY touched DESC, key OFFSET $2)",
      [kind, keep],
    )).rowCount ?? 0;
  }

  async close(): Promise<void> { /* the pool belongs to the session store handle */ }
}

export interface PostgresCounterStoreEviction {
  /** Drop the least recently touched rows of one kind beyond `keep`. */
  trimOldest(kind: HaCounterKind, keep: number): Promise<number>;
  touch(kind: HaCounterKind, key: string, at: number): Promise<void>;
}
