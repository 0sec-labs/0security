// SCIM bearer tokens and groups behind one small async interface. SQLite is the default
// in the open product. A shared database for several replicas is an enterprise feature
// (`ha`) that implements this same interface; see docs/design/ha-server.md.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { ensureDatabaseDirectory } from "./db-directory.js";
import { resolveOsecDbPath } from "./database.js";
import { createShimmedDatabase, type ShimmedDatabase } from "./wasm-shim.js";
import type { ScimGroupRecord, ScimTokenRecord } from "./scim-store.js";

export type { ScimGroupRecord, ScimTokenRecord };

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export interface ScimStore {
  /** Make a token. The token is returned once; only its hash is stored. */
  createToken(name: string): Promise<{ record: ScimTokenRecord; token: string }>;
  listTokens(): Promise<ScimTokenRecord[]>;
  revokeToken(id: string): Promise<ScimTokenRecord | null>;
  /** The record for a presented token, or null when it is unknown or revoked. */
  verifyToken(token: string): Promise<ScimTokenRecord | null>;
  listGroups(): Promise<ScimGroupRecord[]>;
  getGroup(id: string): Promise<ScimGroupRecord | null>;
  groupNameTaken(displayName: string, exceptId?: string): Promise<boolean>;
  saveGroup(group: { id?: string; displayName: string; externalId: string | null; memberIds: string[] }): Promise<ScimGroupRecord>;
  deleteGroup(id: string): Promise<boolean>;
  close(): Promise<void>;
}

function toGroup(raw: Record<string, unknown>): ScimGroupRecord {
  let memberIds: string[] = [];
  try {
    const parsed: unknown = JSON.parse(String(raw.members_json));
    if (Array.isArray(parsed)) memberIds = parsed.filter((id): id is string => typeof id === "string");
  } catch { /* keep empty */ }
  return {
    id: String(raw.id), displayName: String(raw.display_name),
    externalId: raw.external_id === null ? null : String(raw.external_id),
    memberIds, createdAt: String(raw.created_at), updatedAt: String(raw.updated_at),
  };
}

function toToken(raw: Record<string, unknown>): ScimTokenRecord {
  return {
    id: String(raw.id), name: String(raw.name), createdAt: String(raw.created_at),
    revokedAt: raw.revoked_at === null ? null : String(raw.revoked_at),
    lastUsedAt: raw.last_used_at === null ? null : String(raw.last_used_at),
  };
}

/** SCIM tokens and groups in the server database file. One process owns the file. */
export class SqliteScimStore implements ScimStore {
  readonly #db: ShimmedDatabase;
  constructor(dbPath?: string) {
    const path = dbPath === ":memory:" ? ":memory:" : resolveOsecDbPath(dbPath);
    if (path !== ":memory:") ensureDatabaseDirectory(path);
    this.#db = createShimmedDatabase(path);
    this.#db.pragma("busy_timeout = 5000");
    this.#db.exec(`CREATE TABLE IF NOT EXISTS scim_tokens (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, revoked_at TEXT, last_used_at TEXT);
      CREATE TABLE IF NOT EXISTS scim_groups (id TEXT PRIMARY KEY, display_name TEXT NOT NULL UNIQUE, external_id TEXT, members_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  }

  async createToken(name: string): Promise<{ record: ScimTokenRecord; token: string }> {
    const token = `scim_${randomBytes(32).toString("base64url")}`;
    const record: ScimTokenRecord = { id: randomUUID(), name, createdAt: new Date().toISOString(), revokedAt: null, lastUsedAt: null };
    this.#db.prepare("INSERT INTO scim_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)").run(record.id, name, hashToken(token), record.createdAt);
    return { record, token };
  }
  async listTokens(): Promise<ScimTokenRecord[]> {
    return (this.#db.prepare("SELECT id, name, created_at, revoked_at, last_used_at FROM scim_tokens ORDER BY created_at").all() as Array<Record<string, unknown>>).map(toToken);
  }
  async revokeToken(id: string): Promise<ScimTokenRecord | null> {
    this.#db.prepare("UPDATE scim_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?").run(new Date().toISOString(), id);
    return (await this.listTokens()).find(token => token.id === id) ?? null;
  }
  async verifyToken(token: string): Promise<ScimTokenRecord | null> {
    const raw = this.#db.prepare("SELECT id, name, created_at, revoked_at, last_used_at FROM scim_tokens WHERE token_hash = ?").get(hashToken(token)) as Record<string, unknown> | undefined;
    if (!raw || raw.revoked_at !== null) return null;
    const now = new Date().toISOString();
    this.#db.prepare("UPDATE scim_tokens SET last_used_at = ? WHERE id = ?").run(now, String(raw.id));
    return { id: String(raw.id), name: String(raw.name), createdAt: String(raw.created_at), revokedAt: null, lastUsedAt: now };
  }
  async listGroups(): Promise<ScimGroupRecord[]> {
    return (this.#db.prepare("SELECT * FROM scim_groups ORDER BY created_at, id").all() as Array<Record<string, unknown>>).map(toGroup);
  }
  async getGroup(id: string): Promise<ScimGroupRecord | null> {
    const raw = this.#db.prepare("SELECT * FROM scim_groups WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return raw ? toGroup(raw) : null;
  }
  async groupNameTaken(displayName: string, exceptId?: string): Promise<boolean> {
    const raw = this.#db.prepare("SELECT id FROM scim_groups WHERE lower(display_name) = lower(?)").get(displayName) as { id: string } | undefined;
    return Boolean(raw && raw.id !== exceptId);
  }
  async saveGroup(group: { id?: string; displayName: string; externalId: string | null; memberIds: string[] }): Promise<ScimGroupRecord> {
    const now = new Date().toISOString();
    const existing = group.id ? await this.getGroup(group.id) : null;
    const id = existing?.id ?? group.id ?? randomUUID();
    const members = JSON.stringify([...new Set(group.memberIds)]);
    if (existing) this.#db.prepare("UPDATE scim_groups SET display_name = ?, external_id = ?, members_json = ?, updated_at = ? WHERE id = ?").run(group.displayName, group.externalId, members, now, id);
    else this.#db.prepare("INSERT INTO scim_groups (id, display_name, external_id, members_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, group.displayName, group.externalId, members, now, now);
    return (await this.getGroup(id))!;
  }
  async deleteGroup(id: string): Promise<boolean> {
    const had = (await this.getGroup(id)) !== null;
    this.#db.prepare("DELETE FROM scim_groups WHERE id = ?").run(id);
    return had;
  }
  async close(): Promise<void> { try { this.#db.close(); } catch { /* already closed */ } }
}

/** Adapt the legacy sync ScimTable to the async store interface. */
export function scimStoreFromTable(table: {
  createToken(name: string): { record: ScimTokenRecord; token: string };
  listTokens(): ScimTokenRecord[];
  revokeToken(id: string): ScimTokenRecord | null;
  verifyToken(token: string): ScimTokenRecord | null;
  listGroups(): ScimGroupRecord[];
  getGroup(id: string): ScimGroupRecord | null;
  groupNameTaken(displayName: string, exceptId?: string): boolean;
  saveGroup(group: { id?: string; displayName: string; externalId: string | null; memberIds: string[] }): ScimGroupRecord;
  deleteGroup(id: string): boolean;
  close(): void;
}): ScimStore {
  return {
    createToken: async name => table.createToken(name),
    listTokens: async () => table.listTokens(),
    revokeToken: async id => table.revokeToken(id),
    verifyToken: async token => table.verifyToken(token),
    listGroups: async () => table.listGroups(),
    getGroup: async id => table.getGroup(id),
    groupNameTaken: async (displayName, exceptId) => table.groupNameTaken(displayName, exceptId),
    saveGroup: async group => table.saveGroup(group),
    deleteGroup: async id => table.deleteGroup(id),
    close: async () => { table.close(); },
  };
}
