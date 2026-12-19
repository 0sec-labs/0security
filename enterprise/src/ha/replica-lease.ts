// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Replica leases in the shared database (docs/design/ha-server.md, Phase 5). Each replica holds one row and renews
// it; work a replica owns carries its id, and once the lease lapses another replica closes that work out. This
// replaces the pid check one server uses, which means nothing across machines. All times are database time, so
// clock differences between replicas do not move a lease.
import type { Pool } from "pg";

export class PostgresReplicaLeaseStore {
  readonly #pool: Pool;
  constructor(pool: Pool) { this.#pool = pool; }

  /** Create or extend a lease for `ttlMs`. `lapsed` is true when an earlier lease of this id had already run out. */
  async renew(replicaId: string, ttlMs: number): Promise<{ lapsed: boolean }> {
    const result = await this.#pool.query(
      `WITH prev AS (SELECT expires_at <= now() AS lapsed FROM zero_ha_replica_leases WHERE replica_id = $1)
       INSERT INTO zero_ha_replica_leases (replica_id, expires_at) VALUES ($1, now() + $2 * interval '1 millisecond')
       ON CONFLICT (replica_id) DO UPDATE SET renewed_at = now(), expires_at = excluded.expires_at
       RETURNING (SELECT lapsed FROM prev) AS lapsed`,
      [replicaId, Math.max(1, Math.trunc(ttlMs))],
    );
    return { lapsed: result.rows[0]?.lapsed === true };
  }

  /** End a lease now, so other replicas close out its work without waiting for it to run out. */
  async release(replicaId: string): Promise<void> {
    await this.#pool.query("UPDATE zero_ha_replica_leases SET expires_at = now() WHERE replica_id = $1 AND expires_at > now()", [replicaId]);
  }

  /** Of these ids, the ones whose lease lapsed, with the time it lapsed (ISO); null for an id with no lease row. */
  async lapsed(replicaIds: readonly string[]): Promise<Map<string, string | null>> {
    const ids = [...new Set(replicaIds)];
    const out = new Map<string, string | null>();
    if (!ids.length) return out;
    const result = await this.#pool.query("SELECT replica_id, expires_at, expires_at <= now() AS lapsed FROM zero_ha_replica_leases WHERE replica_id = ANY($1::text[])", [ids]);
    const rows = new Map(result.rows.map(row => [String(row.replica_id), row as { expires_at: Date; lapsed: boolean }]));
    for (const id of ids) {
      const row = rows.get(id);
      if (!row) out.set(id, null);
      else if (row.lapsed) out.set(id, new Date(row.expires_at).toISOString());
    }
    return out;
  }

  /** Remove leases that ran out more than `olderThanMs` ago. */
  async prune(olderThanMs: number): Promise<number> {
    const result = await this.#pool.query("DELETE FROM zero_ha_replica_leases WHERE expires_at <= now() - $1 * interval '1 millisecond'", [Math.max(0, Math.trunc(olderThanMs))]);
    return result.rowCount ?? 0;
  }
}
