// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// SCIM tokens and groups in the shared database. Token values are stored as SHA-256 hashes only.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";

export interface HaScimTokenRecord { id: string; name: string; createdAt: string; revokedAt: string | null; lastUsedAt: string | null }
export interface HaScimGroupRecord { id: string; displayName: string; externalId: string | null; memberIds: string[]; createdAt: string; updatedAt: string }

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

function toToken(raw: Record<string, unknown>): HaScimTokenRecord {
  return {
    id: String(raw.id), name: String(raw.name), createdAt: String(raw.created_at),
    revokedAt: raw.revoked_at === null ? null : String(raw.revoked_at),
    lastUsedAt: raw.last_used_at === null ? null : String(raw.last_used_at),
  };
}

function toGroup(raw: Record<string, unknown>): HaScimGroupRecord {
  const members = raw.members_json;
  let memberIds: string[] = [];
  if (Array.isArray(members)) memberIds = members.filter((id): id is string => typeof id === "string");
  else if (typeof members === "string") {
    try {
      const parsed: unknown = JSON.parse(members);
      if (Array.isArray(parsed)) memberIds = parsed.filter((id): id is string => typeof id === "string");
    } catch { /* keep empty */ }
  }
  return {
    id: String(raw.id), displayName: String(raw.display_name),
    externalId: raw.external_id === null ? null : String(raw.external_id),
    memberIds, createdAt: String(raw.created_at), updatedAt: String(raw.updated_at),
  };
}

export class PostgresScimStore {
  readonly #pool: Pool;
  constructor(pool: Pool) { this.#pool = pool; }

  async createToken(name: string): Promise<{ record: HaScimTokenRecord; token: string }> {
    const token = `scim_${randomBytes(32).toString("base64url")}`;
    const record: HaScimTokenRecord = { id: randomUUID(), name, createdAt: new Date().toISOString(), revokedAt: null, lastUsedAt: null };
    await this.#pool.query(
      "INSERT INTO zero_ha_scim_tokens (id, name, token_hash, created_at) VALUES ($1, $2, $3, $4)",
      [record.id, name, hashToken(token), record.createdAt],
    );
    return { record, token };
  }
  async listTokens(): Promise<HaScimTokenRecord[]> {
    return (await this.#pool.query("SELECT id, name, created_at, revoked_at, last_used_at FROM zero_ha_scim_tokens ORDER BY created_at")).rows.map(toToken);
  }
  async revokeToken(id: string): Promise<HaScimTokenRecord | null> {
    await this.#pool.query("UPDATE zero_ha_scim_tokens SET revoked_at = COALESCE(revoked_at, $1) WHERE id = $2", [new Date().toISOString(), id]);
    return (await this.listTokens()).find(token => token.id === id) ?? null;
  }
  async verifyToken(token: string): Promise<HaScimTokenRecord | null> {
    const found = await this.#pool.query(
      "SELECT id, name, created_at, revoked_at, last_used_at FROM zero_ha_scim_tokens WHERE token_hash = $1",
      [hashToken(token)],
    );
    const raw = found.rows[0];
    if (!raw || raw.revoked_at !== null) return null;
    const now = new Date().toISOString();
    await this.#pool.query("UPDATE zero_ha_scim_tokens SET last_used_at = $1 WHERE id = $2", [now, String(raw.id)]);
    return { id: String(raw.id), name: String(raw.name), createdAt: String(raw.created_at), revokedAt: null, lastUsedAt: now };
  }
  async listGroups(): Promise<HaScimGroupRecord[]> {
    return (await this.#pool.query("SELECT * FROM zero_ha_scim_groups ORDER BY created_at, id")).rows.map(toGroup);
  }
  async getGroup(id: string): Promise<HaScimGroupRecord | null> {
    const found = await this.#pool.query("SELECT * FROM zero_ha_scim_groups WHERE id = $1", [id]);
    return found.rows[0] ? toGroup(found.rows[0]) : null;
  }
  async groupNameTaken(displayName: string, exceptId?: string): Promise<boolean> {
    const found = await this.#pool.query("SELECT id FROM zero_ha_scim_groups WHERE lower(display_name) = lower($1)", [displayName]);
    const raw = found.rows[0] as { id: string } | undefined;
    return Boolean(raw && raw.id !== exceptId);
  }
  async saveGroup(group: { id?: string; displayName: string; externalId: string | null; memberIds: string[] }): Promise<HaScimGroupRecord> {
    const now = new Date().toISOString();
    const existing = group.id ? await this.getGroup(group.id) : null;
    const id = existing?.id ?? group.id ?? randomUUID();
    const members = JSON.stringify([...new Set(group.memberIds)]);
    if (existing) {
      await this.#pool.query(
        "UPDATE zero_ha_scim_groups SET display_name = $1, external_id = $2, members_json = $3::jsonb, updated_at = $4 WHERE id = $5",
        [group.displayName, group.externalId, members, now, id],
      );
    } else {
      await this.#pool.query(
        "INSERT INTO zero_ha_scim_groups (id, display_name, external_id, members_json, created_at, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6)",
        [id, group.displayName, group.externalId, members, now, now],
      );
    }
    return (await this.getGroup(id))!;
  }
  async deleteGroup(id: string): Promise<boolean> {
    return ((await this.#pool.query("DELETE FROM zero_ha_scim_groups WHERE id = $1", [id])).rowCount ?? 0) > 0;
  }
  async close(): Promise<void> { /* the pool belongs to the session store handle */ }
}
