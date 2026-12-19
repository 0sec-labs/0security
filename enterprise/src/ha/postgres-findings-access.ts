// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Findings API keys in the shared database. Only a SHA-256 of the bearer value is stored.
import type { Pool } from "pg";

export type HaFindingsKeyScope = "read:findings" | "write:findings" | "admin:findings";
export interface HaFindingsAccessKeyRecord {
  id: string; workspaceId: string; name: string; scopes: [HaFindingsKeyScope];
  createdBy: string; createdAt: string; expiresAt: string | null; revokedAt: string | null; tokenHash: string;
}

const KEY_LIMIT = 1000;

function toRecord(row: Record<string, unknown>): HaFindingsAccessKeyRecord {
  const scopes = Array.isArray(row.scopes) ? row.scopes : JSON.parse(String(row.scopes));
  return {
    id: String(row.id), workspaceId: String(row.workspace_id), name: String(row.name),
    scopes: scopes as [HaFindingsKeyScope], createdBy: String(row.created_by), createdAt: String(row.created_at),
    expiresAt: row.expires_at === null ? null : String(row.expires_at),
    revokedAt: row.revoked_at === null ? null : String(row.revoked_at),
    tokenHash: String(row.token_hash),
  };
}

export class PostgresFindingsAccessKeyStore {
  readonly workspaceId: string;
  readonly #pool: Pool;
  constructor(pool: Pool, workspaceId: string) {
    if (!workspaceId || workspaceId.length > 256) throw new Error("A workspace is required.");
    this.#pool = pool;
    this.workspaceId = workspaceId;
  }

  async list(): Promise<HaFindingsAccessKeyRecord[]> {
    const rows = await this.#pool.query(
      "SELECT id, workspace_id, name, scopes, created_by, created_at, expires_at, revoked_at, token_hash FROM zero_ha_findings_access_tokens WHERE workspace_id = $1 ORDER BY created_at, id",
      [this.workspaceId],
    );
    return rows.rows.map(toRecord);
  }

  async create(record: HaFindingsAccessKeyRecord): Promise<void> {
    if (record.workspaceId !== this.workspaceId) throw new Error("Invalid API credential.");
    const count = await this.#pool.query("SELECT COUNT(*) AS n FROM zero_ha_findings_access_tokens WHERE workspace_id = $1", [this.workspaceId]);
    if (Number(count.rows[0].n) >= KEY_LIMIT) throw Object.assign(new Error("API credential limit reached."), { statusCode: 409, name: "FindingsAccessError" });
    try {
      await this.#pool.query(
        `INSERT INTO zero_ha_findings_access_tokens (id, workspace_id, name, scopes, created_by, created_at, expires_at, revoked_at, token_hash)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9)`,
        [record.id, record.workspaceId, record.name, JSON.stringify(record.scopes), record.createdBy, record.createdAt, record.expiresAt, record.revokedAt, record.tokenHash],
      );
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw Object.assign(new Error("Invalid API credential."), { statusCode: 500, name: "FindingsAccessError" });
      throw error;
    }
  }

  async revoke(id: string, revokedAt: string): Promise<HaFindingsAccessKeyRecord | null> {
    const updated = await this.#pool.query(
      `UPDATE zero_ha_findings_access_tokens SET revoked_at = COALESCE(revoked_at, $3)
       WHERE workspace_id = $1 AND id = $2
       RETURNING id, workspace_id, name, scopes, created_by, created_at, expires_at, revoked_at, token_hash`,
      [this.workspaceId, id, revokedAt],
    );
    return updated.rows[0] ? toRecord(updated.rows[0]) : null;
  }

  async revokeCreatedBy(userId: string, revokedAt: string): Promise<number> {
    const result = await this.#pool.query(
      `UPDATE zero_ha_findings_access_tokens SET revoked_at = $3
       WHERE workspace_id = $1 AND created_by = $2 AND revoked_at IS NULL`,
      [this.workspaceId, userId, revokedAt],
    );
    return result.rowCount ?? 0;
  }

  async findByTokenHash(tokenHash: string): Promise<HaFindingsAccessKeyRecord | null> {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return null;
    const found = await this.#pool.query(
      `SELECT id, workspace_id, name, scopes, created_by, created_at, expires_at, revoked_at, token_hash
       FROM zero_ha_findings_access_tokens WHERE workspace_id = $1 AND token_hash = $2`,
      [this.workspaceId, tokenHash],
    );
    return found.rows[0] ? toRecord(found.rows[0]) : null;
  }

  async close(): Promise<void> { /* the pool belongs to the session store handle */ }
}
