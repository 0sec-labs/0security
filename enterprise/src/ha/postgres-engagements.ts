// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Shared reports ("engagements") in the shared database, one document per workspace. The version column makes a save
// a compare-and-swap, so two replicas that read the same version cannot both write: the loser re-reads and applies
// its change again instead of silently dropping the report the other replica saved. The document is JSON text, not
// JSONB, because report notes may hold characters JSONB refuses.
import type { Pool } from "pg";

const LIMIT = 200;
const MAX_BYTES = 8 * 1024 * 1024;

export class PostgresEngagementDocumentStore {
  readonly workspace: string;
  readonly #pool: Pool;
  constructor(pool: Pool, workspace: string) {
    if (!workspace) throw new Error("A workspace is required.");
    this.#pool = pool;
    this.workspace = workspace;
  }

  async load(): Promise<{ engagements: unknown[]; version: number }> {
    const found = await this.#pool.query("SELECT engagements, version FROM zero_ha_engagements WHERE workspace = $1", [this.workspace]);
    const row = found.rows[0];
    if (!row) return { engagements: [], version: 0 };
    let engagements: unknown;
    try { engagements = JSON.parse(String(row.engagements)); } catch { engagements = undefined; }
    if (!Array.isArray(engagements)) throw Object.assign(new Error("Invalid engagement storage."), { statusCode: 500 });
    return { engagements, version: Number(row.version) };
  }

  async save(engagements: unknown[], expectedVersion: number): Promise<boolean> {
    if (engagements.length > LIMIT) throw Object.assign(new Error("Engagement limit reached."), { statusCode: 409 });
    const body = JSON.stringify(engagements);
    if (Buffer.byteLength(body) + Buffer.byteLength(this.workspace) > MAX_BYTES) throw Object.assign(new Error("Engagement storage limit reached."), { statusCode: 409 });
    // One statement, so the compare and the write cannot be split by another replica's write.
    const updated = await this.#pool.query(
      `INSERT INTO zero_ha_engagements (workspace, engagements, version, updated_at) VALUES ($1, $2, 1, now())
         ON CONFLICT (workspace) DO UPDATE SET engagements = EXCLUDED.engagements, version = zero_ha_engagements.version + 1, updated_at = now()
         WHERE zero_ha_engagements.version = $3
       RETURNING version`,
      [this.workspace, body, expectedVersion],
    );
    return updated.rowCount === 1;
  }
}
