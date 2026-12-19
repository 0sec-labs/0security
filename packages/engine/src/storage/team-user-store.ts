// Team accounts behind one small async interface. SQLite is the default and the only
// backend in the open product. A shared database for several replicas is an enterprise
// feature (`ha`) that implements this same interface; see docs/design/ha-server.md.
import { ensureDatabaseDirectory } from "./db-directory.js";
import { resolveOsecDbPath } from "./database.js";
import { createShimmedDatabase, type ShimmedDatabase } from "./wasm-shim.js";
import {
  TeamUserConflictError,
  type TeamRoleSource,
  type TeamUserInput,
  type TeamUserRow,
  type TeamUserSource,
} from "./team-users.js";

export type { TeamRoleSource, TeamUserInput, TeamUserRow, TeamUserSource };
export { TeamUserConflictError };

const COLUMNS = "id, name, role, role_source, scope_json, active, deleted, user_name, external_id, email, password_hash, oidc_sub, oidc_issuer, source, created_at, updated_at";

function toRow(raw: Record<string, unknown>): TeamUserRow {
  return {
    id: String(raw.id), name: String(raw.name), role: String(raw.role),
    active: raw.active === undefined || Number(raw.active) !== 0, deleted: Number(raw.deleted ?? 0) !== 0,
    userName: raw.user_name === null || raw.user_name === undefined ? null : String(raw.user_name),
    externalId: raw.external_id === null || raw.external_id === undefined ? null : String(raw.external_id),
    email: raw.email === null || raw.email === undefined ? null : String(raw.email),
    roleSource: raw.role_source === "group" ? "group" : "admin", scopeJson: raw.scope_json === null || raw.scope_json === undefined ? null : String(raw.scope_json),
    passwordHash: raw.password_hash === null ? null : String(raw.password_hash),
    oidcSub: raw.oidc_sub === null ? null : String(raw.oidc_sub),
    oidcIssuer: raw.oidc_issuer === null || raw.oidc_issuer === undefined ? null : String(raw.oidc_issuer),
    source: raw.source as TeamUserSource, createdAt: String(raw.created_at), updatedAt: String(raw.updated_at),
  };
}

/**
 * Every call is async so a shared database can sit behind the same interface.
 * Implementations must not cache rows: the caller decides how much to keep in memory.
 */
export interface TeamUserStore {
  count(): Promise<number>;
  list(): Promise<TeamUserRow[]>;
  get(id: string): Promise<TeamUserRow | null>;
  getByOidcSub(sub: string): Promise<TeamUserRow | null>;
  /** Insert one account. Rejects with TeamUserConflictError when the ID or the OIDC subject is taken. */
  insert(input: TeamUserInput): Promise<TeamUserRow>;
  /** Change the role, who set it, or the scope of one account. Null when there is no such account. */
  updateAccess(id: string, change: { role?: string; roleSource?: TeamRoleSource; scopeJson?: string | null }): Promise<TeamUserRow | null>;
  /**
   * Insert the accounts whose ID is not stored yet, in one transaction. Existing rows are never changed:
   * the database wins over the file. Returns the rows that were added.
   */
  importMissing(rows: readonly TeamUserInput[]): Promise<TeamUserRow[]>;
  /** Change the SCIM-managed fields of one account. Null when there is no such account. */
  updateProfile(id: string, change: {
    name?: string; active?: boolean; deleted?: boolean; userName?: string | null; externalId?: string | null;
    email?: string | null; oidcSub?: string | null; oidcIssuer?: string | null;
  }): Promise<TeamUserRow | null>;
  close(): Promise<void>;
}

function ensureTeamUsersSchema(db: ShimmedDatabase): void {
  db.exec(`CREATE TABLE IF NOT EXISTS team_users (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, password_hash TEXT, oidc_sub TEXT UNIQUE,
    source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  const have = new Set((db.prepare("PRAGMA table_info(team_users)").all() as Array<{ name: string }>).map(column => column.name));
  if (!have.has("role_source")) db.exec("ALTER TABLE team_users ADD COLUMN role_source TEXT NOT NULL DEFAULT 'admin'");
  if (!have.has("scope_json")) db.exec("ALTER TABLE team_users ADD COLUMN scope_json TEXT");
  if (!have.has("active")) db.exec("ALTER TABLE team_users ADD COLUMN active INTEGER NOT NULL DEFAULT 1");
  if (!have.has("deleted")) db.exec("ALTER TABLE team_users ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0");
  for (const column of ["user_name", "external_id", "email", "oidc_issuer"]) if (!have.has(column)) db.exec(`ALTER TABLE team_users ADD COLUMN ${column} TEXT`);
}

/** Team accounts in the server database file. One process owns the file. */
export class SqliteTeamUserStore implements TeamUserStore {
  readonly #db: ShimmedDatabase;
  readonly #path: string;
  constructor(dbPath?: string) {
    const path = dbPath === ":memory:" ? ":memory:" : resolveOsecDbPath(dbPath);
    this.#path = path;
    if (path !== ":memory:") ensureDatabaseDirectory(path);
    this.#db = createShimmedDatabase(path);
    this.#db.pragma("busy_timeout = 5000");
    ensureTeamUsersSchema(this.#db);
  }

  /** The file the store lives in, so a related store can open its own connection to it. */
  get databasePath(): string { return this.#path; }

  async count(): Promise<number> {
    return Number((this.#db.prepare("SELECT COUNT(*) AS n FROM team_users").get() as { n: number }).n);
  }
  async list(): Promise<TeamUserRow[]> {
    return (this.#db.prepare(`SELECT ${COLUMNS} FROM team_users ORDER BY created_at, id`).all() as Array<Record<string, unknown>>).map(toRow);
  }
  async get(id: string): Promise<TeamUserRow | null> {
    const raw = this.#db.prepare(`SELECT ${COLUMNS} FROM team_users WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return raw ? toRow(raw) : null;
  }
  async getByOidcSub(sub: string): Promise<TeamUserRow | null> {
    const raw = this.#db.prepare(`SELECT ${COLUMNS} FROM team_users WHERE oidc_sub = ?`).get(sub) as Record<string, unknown> | undefined;
    return raw ? toRow(raw) : null;
  }
  async insert(input: TeamUserInput): Promise<TeamUserRow> {
    if (await this.get(input.id)) throw new TeamUserConflictError("id");
    if (input.oidcSub && await this.getByOidcSub(input.oidcSub)) throw new TeamUserConflictError("oidcSub");
    const now = new Date().toISOString();
    const row: TeamUserRow = {
      ...input, roleSource: input.roleSource ?? "admin", scopeJson: input.scopeJson ?? null, oidcIssuer: input.oidcIssuer ?? null,
      active: input.active ?? true, deleted: input.deleted ?? false, userName: input.userName ?? null, externalId: input.externalId ?? null,
      email: input.email ?? null, createdAt: input.createdAt ?? now, updatedAt: input.updatedAt ?? now,
    };
    try {
      this.#db.prepare(`INSERT INTO team_users (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.id, row.name, row.role, row.roleSource, row.scopeJson, row.active ? 1 : 0, row.deleted ? 1 : 0, row.userName, row.externalId, row.email, row.passwordHash, row.oidcSub, row.oidcIssuer, row.source, row.createdAt, row.updatedAt);
    } catch (error) {
      if (/UNIQUE|PRIMARY KEY|constraint/i.test(error instanceof Error ? error.message : String(error))) {
        throw new TeamUserConflictError(input.oidcSub && (await this.getByOidcSub(input.oidcSub)) ? "oidcSub" : "id");
      }
      throw error;
    }
    return row;
  }
  async updateAccess(id: string, change: { role?: string; roleSource?: TeamRoleSource; scopeJson?: string | null }): Promise<TeamUserRow | null> {
    this.#db.prepare(`UPDATE team_users SET
        role = COALESCE(?, role),
        role_source = COALESCE(?, role_source),
        scope_json = CASE WHEN ? THEN ? ELSE scope_json END,
        updated_at = ? WHERE id = ?`)
      .run(change.role ?? null, change.roleSource ?? null, change.scopeJson === undefined ? 0 : 1, change.scopeJson ?? null, new Date().toISOString(), id);
    return this.get(id);
  }
  async importMissing(rows: readonly TeamUserInput[]): Promise<TeamUserRow[]> {
    const added: TeamUserRow[] = [];
    this.#db.transaction(() => {
      for (const row of rows) {
        const exists = this.#db.prepare("SELECT 1 AS n FROM team_users WHERE id = ?").get(row.id) as { n: number } | undefined;
        if (exists) continue;
        if (row.oidcSub) {
          const taken = this.#db.prepare("SELECT 1 AS n FROM team_users WHERE oidc_sub = ?").get(row.oidcSub) as { n: number } | undefined;
          if (taken) continue;
        }
        const now = new Date().toISOString();
        const full: TeamUserRow = {
          ...row, roleSource: row.roleSource ?? "admin", scopeJson: row.scopeJson ?? null, oidcIssuer: row.oidcIssuer ?? null,
          active: row.active ?? true, deleted: row.deleted ?? false, userName: row.userName ?? null, externalId: row.externalId ?? null,
          email: row.email ?? null, createdAt: row.createdAt ?? now, updatedAt: row.updatedAt ?? now,
        };
        this.#db.prepare(`INSERT INTO team_users (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(full.id, full.name, full.role, full.roleSource, full.scopeJson, full.active ? 1 : 0, full.deleted ? 1 : 0, full.userName, full.externalId, full.email, full.passwordHash, full.oidcSub, full.oidcIssuer, full.source, full.createdAt, full.updatedAt);
        added.push(full);
      }
    })();
    return added;
  }
  async updateProfile(id: string, change: {
    name?: string; active?: boolean; deleted?: boolean; userName?: string | null; externalId?: string | null;
    email?: string | null; oidcSub?: string | null; oidcIssuer?: string | null;
  }): Promise<TeamUserRow | null> {
    const flag = (value: unknown) => (value === undefined ? 0 : 1);
    const bit = (value: boolean | undefined) => (value === undefined ? null : value ? 1 : 0);
    try {
      this.#db.prepare(`UPDATE team_users SET
          name = CASE WHEN ? THEN ? ELSE name END,
          active = CASE WHEN ? THEN ? ELSE active END,
          deleted = CASE WHEN ? THEN ? ELSE deleted END,
          user_name = CASE WHEN ? THEN ? ELSE user_name END,
          external_id = CASE WHEN ? THEN ? ELSE external_id END,
          email = CASE WHEN ? THEN ? ELSE email END,
          oidc_sub = CASE WHEN ? THEN ? ELSE oidc_sub END,
          oidc_issuer = CASE WHEN ? THEN ? ELSE oidc_issuer END,
          updated_at = ? WHERE id = ?`)
        .run(
          flag(change.name), change.name ?? null,
          flag(change.active), bit(change.active),
          flag(change.deleted), bit(change.deleted),
          flag(change.userName), change.userName ?? null,
          flag(change.externalId), change.externalId ?? null,
          flag(change.email), change.email ?? null,
          flag(change.oidcSub), change.oidcSub ?? null,
          flag(change.oidcIssuer), change.oidcIssuer ?? null,
          new Date().toISOString(), id,
        );
    } catch (error) {
      if (/UNIQUE|constraint/i.test(error instanceof Error ? error.message : String(error))) throw new TeamUserConflictError("oidcSub");
      throw error;
    }
    return this.get(id);
  }
  async close(): Promise<void> { try { this.#db.close(); } catch { /* already closed */ } }
}

/** Adapt the legacy sync TeamUserTable to the async store interface. */
export function teamUserStoreFromTable(table: {
  count(): number;
  list(): TeamUserRow[];
  get(id: string): TeamUserRow | null;
  getByOidcSub(sub: string): TeamUserRow | null;
  insert(input: TeamUserInput): TeamUserRow;
  updateAccess(id: string, change: { role?: string; roleSource?: TeamRoleSource; scopeJson?: string | null }): TeamUserRow | null;
  importMissing(rows: readonly TeamUserInput[]): TeamUserRow[];
  updateProfile(id: string, change: {
    name?: string; active?: boolean; deleted?: boolean; userName?: string | null; externalId?: string | null;
    email?: string | null; oidcSub?: string | null; oidcIssuer?: string | null;
  }): TeamUserRow | null;
  close(): void;
}): TeamUserStore {
  return {
    count: async () => table.count(),
    list: async () => table.list(),
    get: async id => table.get(id),
    getByOidcSub: async sub => table.getByOidcSub(sub),
    insert: async input => table.insert(input),
    updateAccess: async (id, change) => table.updateAccess(id, change),
    importMissing: async rows => table.importMissing(rows),
    updateProfile: async (id, change) => table.updateProfile(id, change),
    close: async () => { table.close(); },
  };
}
