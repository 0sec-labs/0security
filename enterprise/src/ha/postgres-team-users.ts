// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Team accounts in the shared database, for several replicas. Same behaviour as the SQLite store
// in the open engine; one contract test runs against both.
import type { Pool } from "pg";

export type HaTeamUserSource = "file" | "local" | "oidc" | "scim";
export type HaTeamRoleSource = "admin" | "group";

export interface HaTeamUserRow {
  id: string;
  name: string;
  role: string;
  roleSource: HaTeamRoleSource;
  active: boolean;
  deleted: boolean;
  userName: string | null;
  externalId: string | null;
  email: string | null;
  scopeJson: string | null;
  passwordHash: string | null;
  oidcSub: string | null;
  oidcIssuer: string | null;
  source: HaTeamUserSource;
  createdAt: string;
  updatedAt: string;
}

export type HaTeamUserInput = Omit<HaTeamUserRow, "createdAt" | "updatedAt" | "roleSource" | "scopeJson" | "oidcIssuer" | "active" | "deleted" | "userName" | "externalId" | "email"> & {
  oidcIssuer?: string | null; roleSource?: HaTeamRoleSource; scopeJson?: string | null; active?: boolean; deleted?: boolean;
  userName?: string | null; externalId?: string | null; email?: string | null; createdAt?: string; updatedAt?: string;
};

/** Same name as the engine's error, so callers match on `name` and need no import from here. */
export class TeamUserConflictError extends Error {
  override readonly name = "TeamUserConflictError";
  constructor(readonly field: "id" | "oidcSub") {
    super(field === "id" ? "That account ID already exists" : "That OIDC subject is already linked to an account");
  }
}

const COLUMNS = "id, name, role, role_source, scope_json, active, deleted, user_name, external_id, email, password_hash, oidc_sub, oidc_issuer, source, created_at, updated_at";

function toRow(raw: Record<string, unknown>): HaTeamUserRow {
  return {
    id: String(raw.id), name: String(raw.name), role: String(raw.role),
    active: Boolean(raw.active), deleted: Boolean(raw.deleted),
    userName: raw.user_name === null || raw.user_name === undefined ? null : String(raw.user_name),
    externalId: raw.external_id === null || raw.external_id === undefined ? null : String(raw.external_id),
    email: raw.email === null || raw.email === undefined ? null : String(raw.email),
    roleSource: raw.role_source === "group" ? "group" : "admin",
    scopeJson: raw.scope_json === null || raw.scope_json === undefined ? null : String(raw.scope_json),
    passwordHash: raw.password_hash === null ? null : String(raw.password_hash),
    oidcSub: raw.oidc_sub === null ? null : String(raw.oidc_sub),
    oidcIssuer: raw.oidc_issuer === null || raw.oidc_issuer === undefined ? null : String(raw.oidc_issuer),
    source: raw.source as HaTeamUserSource, createdAt: String(raw.created_at), updatedAt: String(raw.updated_at),
  };
}

export class PostgresTeamUserStore {
  readonly #pool: Pool;
  constructor(pool: Pool) { this.#pool = pool; }

  async count(): Promise<number> {
    return Number((await this.#pool.query("SELECT COUNT(*) AS n FROM zero_ha_team_users")).rows[0].n);
  }
  async list(): Promise<HaTeamUserRow[]> {
    return (await this.#pool.query(`SELECT ${COLUMNS} FROM zero_ha_team_users ORDER BY created_at, id`)).rows.map(toRow);
  }
  async get(id: string): Promise<HaTeamUserRow | null> {
    const found = await this.#pool.query(`SELECT ${COLUMNS} FROM zero_ha_team_users WHERE id = $1`, [id]);
    return found.rows[0] ? toRow(found.rows[0]) : null;
  }
  async getByOidcSub(sub: string): Promise<HaTeamUserRow | null> {
    const found = await this.#pool.query(`SELECT ${COLUMNS} FROM zero_ha_team_users WHERE oidc_sub = $1`, [sub]);
    return found.rows[0] ? toRow(found.rows[0]) : null;
  }
  async insert(input: HaTeamUserInput): Promise<HaTeamUserRow> {
    if (await this.get(input.id)) throw new TeamUserConflictError("id");
    if (input.oidcSub && await this.getByOidcSub(input.oidcSub)) throw new TeamUserConflictError("oidcSub");
    const now = new Date().toISOString();
    const row: HaTeamUserRow = {
      ...input, roleSource: input.roleSource ?? "admin", scopeJson: input.scopeJson ?? null, oidcIssuer: input.oidcIssuer ?? null,
      active: input.active ?? true, deleted: input.deleted ?? false, userName: input.userName ?? null, externalId: input.externalId ?? null,
      email: input.email ?? null, createdAt: input.createdAt ?? now, updatedAt: input.updatedAt ?? now,
    };
    try {
      await this.#pool.query(
        `INSERT INTO zero_ha_team_users (${COLUMNS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [row.id, row.name, row.role, row.roleSource, row.scopeJson, row.active, row.deleted, row.userName, row.externalId, row.email, row.passwordHash, row.oidcSub, row.oidcIssuer, row.source, row.createdAt, row.updatedAt],
      );
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        throw new TeamUserConflictError(input.oidcSub && (await this.getByOidcSub(input.oidcSub)) ? "oidcSub" : "id");
      }
      throw error;
    }
    return row;
  }
  async updateAccess(id: string, change: { role?: string; roleSource?: HaTeamRoleSource; scopeJson?: string | null }): Promise<HaTeamUserRow | null> {
    const current = await this.get(id);
    if (!current) return null;
    const next = { role: change.role ?? current.role, roleSource: change.roleSource ?? current.roleSource, scopeJson: change.scopeJson === undefined ? current.scopeJson : change.scopeJson };
    const updatedAt = new Date().toISOString();
    await this.#pool.query("UPDATE zero_ha_team_users SET role = $1, role_source = $2, scope_json = $3, updated_at = $4 WHERE id = $5", [next.role, next.roleSource, next.scopeJson, updatedAt, id]);
    return { ...current, ...next, updatedAt };
  }
  async importMissing(rows: readonly HaTeamUserInput[]): Promise<HaTeamUserRow[]> {
    const client = await this.#pool.connect();
    const added: HaTeamUserRow[] = [];
    try {
      await client.query("BEGIN");
      for (const row of rows) {
        const exists = await client.query("SELECT 1 AS n FROM zero_ha_team_users WHERE id = $1", [row.id]);
        if (exists.rows[0]) continue;
        if (row.oidcSub) {
          const taken = await client.query("SELECT 1 AS n FROM zero_ha_team_users WHERE oidc_sub = $1", [row.oidcSub]);
          if (taken.rows[0]) continue;
        }
        const now = new Date().toISOString();
        const full: HaTeamUserRow = {
          ...row, roleSource: row.roleSource ?? "admin", scopeJson: row.scopeJson ?? null, oidcIssuer: row.oidcIssuer ?? null,
          active: row.active ?? true, deleted: row.deleted ?? false, userName: row.userName ?? null, externalId: row.externalId ?? null,
          email: row.email ?? null, createdAt: row.createdAt ?? now, updatedAt: row.updatedAt ?? now,
        };
        await client.query(
          `INSERT INTO zero_ha_team_users (${COLUMNS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [full.id, full.name, full.role, full.roleSource, full.scopeJson, full.active, full.deleted, full.userName, full.externalId, full.email, full.passwordHash, full.oidcSub, full.oidcIssuer, full.source, full.createdAt, full.updatedAt],
        );
        added.push(full);
      }
      await client.query("COMMIT");
      return added;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
  async updateProfile(id: string, change: {
    name?: string; active?: boolean; deleted?: boolean; userName?: string | null; externalId?: string | null;
    email?: string | null; oidcSub?: string | null; oidcIssuer?: string | null;
  }): Promise<HaTeamUserRow | null> {
    const current = await this.get(id);
    if (!current) return null;
    const next = {
      name: change.name ?? current.name, active: change.active ?? current.active, deleted: change.deleted ?? current.deleted,
      userName: change.userName === undefined ? current.userName : change.userName, externalId: change.externalId === undefined ? current.externalId : change.externalId,
      email: change.email === undefined ? current.email : change.email, oidcSub: change.oidcSub === undefined ? current.oidcSub : change.oidcSub,
      oidcIssuer: change.oidcIssuer === undefined ? current.oidcIssuer : change.oidcIssuer,
    };
    const updatedAt = new Date().toISOString();
    try {
      await this.#pool.query(
        "UPDATE zero_ha_team_users SET name = $1, active = $2, deleted = $3, user_name = $4, external_id = $5, email = $6, oidc_sub = $7, oidc_issuer = $8, updated_at = $9 WHERE id = $10",
        [next.name, next.active, next.deleted, next.userName, next.externalId, next.email, next.oidcSub, next.oidcIssuer, updatedAt, id],
      );
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new TeamUserConflictError("oidcSub");
      throw error;
    }
    return { ...current, ...next, updatedAt };
  }
  async close(): Promise<void> { /* the pool belongs to the session store handle */ }
}
