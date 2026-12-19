// Persistence for findings API keys behind one small async interface. A key is kept as its SHA-256 hash only.
// The file store is the single-node default (one JSON file per workspace and a lock file). A shared database for
// several replicas is an enterprise feature (`ha`) that implements this same interface; see docs/design/ha-server.md.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export class FindingsAccessError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); this.name = "FindingsAccessError"; }
}

/** One scope per key. Each reaches only its own routes; none implies another. */
export const FINDINGS_KEY_SCOPES = ["read:findings", "write:findings", "admin:findings"] as const;
export type FindingsKeyScope = typeof FINDINGS_KEY_SCOPES[number];
export const FINDINGS_KEY_LIMIT = 1000;
export const FINDINGS_KEY_FILE_MAX_BYTES = 2 * 1024 * 1024;

const scopesSchema = z.tuple([z.enum(FINDINGS_KEY_SCOPES)]);
export const findingsAccessPublicSchema = z.object({
  id: z.string().uuid(), workspaceId: z.string().min(1).max(256), name: z.string().min(1).max(160),
  scopes: scopesSchema, createdBy: z.string().min(1).max(256), createdAt: z.string().datetime(),
  expiresAt: z.string().datetime().nullable(), revokedAt: z.string().datetime().nullable(),
}).strict();
export const findingsAccessRecordSchema = findingsAccessPublicSchema.extend({ tokenHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const stateSchema = z.object({ schemaVersion: z.literal(1), workspaceId: z.string(), tokens: z.array(findingsAccessRecordSchema).max(FINDINGS_KEY_LIMIT) }).strict();

/** A key without its hash: what lists and API replies carry. */
export type FindingsAccessKey = z.infer<typeof findingsAccessPublicSchema>;
/** A key as stored. `tokenHash` is the SHA-256 of the bearer value, never the value itself. */
export type FindingsAccessKeyRecord = z.infer<typeof findingsAccessRecordSchema>;

export const hashFindingsKey = (token: string): string => createHash("sha256").update(token).digest("hex");
export const redactFindingsKey = (record: FindingsAccessKeyRecord): FindingsAccessKey => { const { tokenHash: _hash, ...publicRecord } = record; return publicRecord; };

/**
 * Each store serves one workspace. Callers pass the clock as an ISO timestamp where one is written, so expiry and
 * revocation follow the caller's clock and tests need no timers.
 */
export interface FindingsAccessKeyStore {
  readonly workspaceId: string;
  /** Every key of the workspace, oldest first, with hashes. */
  list(): Promise<FindingsAccessKeyRecord[]>;
  /** Add a key. Rejects with a 409 FindingsAccessError at the key limit, and with a 500 one when the id or hash is taken. */
  create(record: FindingsAccessKeyRecord): Promise<void>;
  /** Mark one key revoked. The first revocation time is kept. Null when the key is unknown. */
  revoke(id: string, revokedAt: string): Promise<FindingsAccessKeyRecord | null>;
  /** Revoke every still-active key one person created. Returns how many were still active. */
  revokeCreatedBy(userId: string, revokedAt: string): Promise<number>;
  /** The key whose bearer value hashes to `tokenHash`, revoked or not, or null. */
  findByTokenHash(tokenHash: string): Promise<FindingsAccessKeyRecord | null>;
  close(): Promise<void>;
}

function checkWorkspace(workspaceId: string): void {
  if (!workspaceId || workspaceId.length > 256) throw new FindingsAccessError("A workspace is required.");
}

const sameHash = (a: string, b: string): boolean => timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

/** Keys held in memory. For tests and for a process that wants no state on disk. */
export class MemoryFindingsAccessKeyStore implements FindingsAccessKeyStore {
  readonly workspaceId: string;
  #records: FindingsAccessKeyRecord[] = [];
  constructor(workspaceId: string) { checkWorkspace(workspaceId); this.workspaceId = workspaceId; }
  async list(): Promise<FindingsAccessKeyRecord[]> { return structuredClone(this.#records); }
  async create(record: FindingsAccessKeyRecord): Promise<void> {
    const parsed = findingsAccessRecordSchema.safeParse(record);
    if (!parsed.success || parsed.data.workspaceId !== this.workspaceId) throw new FindingsAccessError("Invalid API credential.", 500);
    if (this.#records.length >= FINDINGS_KEY_LIMIT) throw new FindingsAccessError("API credential limit reached.", 409);
    if (this.#records.some(item => item.id === record.id || item.tokenHash === record.tokenHash)) throw new FindingsAccessError("Invalid API credential.", 500);
    this.#records.push(structuredClone(parsed.data));
  }
  async revoke(id: string, revokedAt: string): Promise<FindingsAccessKeyRecord | null> {
    const record = this.#records.find(item => item.id === id);
    if (!record) return null;
    record.revokedAt ??= revokedAt;
    return structuredClone(record);
  }
  async revokeCreatedBy(userId: string, revokedAt: string): Promise<number> {
    let count = 0;
    for (const record of this.#records) if (record.createdBy === userId && !record.revokedAt) { record.revokedAt = revokedAt; count++; }
    return count;
  }
  async findByTokenHash(tokenHash: string): Promise<FindingsAccessKeyRecord | null> {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return null;
    let found: FindingsAccessKeyRecord | undefined;
    for (const record of this.#records) if (sameHash(tokenHash, record.tokenHash)) found = record;
    return found ? structuredClone(found) : null;
  }
  async close(): Promise<void> { this.#records = []; }
}

/**
 * One JSON file per workspace under `stateDir`, written atomically while a lock file is held. The `*Sync` methods are
 * the whole implementation; the interface methods call them, so a caller that cannot await keeps working.
 */
export class FileFindingsAccessKeyStore implements FindingsAccessKeyStore {
  readonly workspaceId: string;
  readonly #path: string;
  constructor(options: { workspaceId: string; stateDir: string }) {
    checkWorkspace(options.workspaceId);
    this.workspaceId = options.workspaceId;
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
    this.#path = join(options.stateDir, createHash("sha256").update(options.workspaceId).digest("hex") + ".json");
  }
  #read(): FindingsAccessKeyRecord[] {
    let fd: number;
    try { fd = openSync(this.#path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw new FindingsAccessError("API access storage is unavailable.", 500); }
    try {
      const stat = fstatSync(fd); if (!stat.isFile() || stat.size > FINDINGS_KEY_FILE_MAX_BYTES) throw new Error("size");
      const bytes = readFileSync(fd); if (bytes.length > FINDINGS_KEY_FILE_MAX_BYTES) throw new Error("size");
      const state = stateSchema.parse(JSON.parse(bytes.toString("utf8")));
      if (state.workspaceId !== this.workspaceId || state.tokens.some(token => token.workspaceId !== this.workspaceId) || new Set(state.tokens.map(token => token.id)).size !== state.tokens.length) throw new Error("workspace");
      return state.tokens;
    } catch { throw new FindingsAccessError("Invalid API access storage.", 500); }
    finally { closeSync(fd); }
  }
  #write(records: FindingsAccessKeyRecord[]): void {
    const state = stateSchema.safeParse({ schemaVersion: 1, workspaceId: this.workspaceId, tokens: records });
    if (!state.success) throw new FindingsAccessError("API credential limit reached.", 409);
    const temporary = this.#path + "." + randomUUID() + ".tmp";
    try { writeFileSync(temporary, JSON.stringify(state.data), { flag: "wx", mode: 0o600 }); renameSync(temporary, this.#path); }
    finally { try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
  }
  #mutate<T>(action: () => T): T {
    const path = this.#path + ".lock";
    let fd: number;
    try { fd = openSync(path, "wx", 0o600); }
    catch { throw new FindingsAccessError("API access storage is busy or requires lock recovery; retry after the writer finishes.", 409); }
    try { writeFileSync(fd, String(process.pid)); return action(); }
    finally { closeSync(fd); unlinkSync(path); }
  }
  listSync(): FindingsAccessKeyRecord[] { return this.#read(); }
  createSync(record: FindingsAccessKeyRecord): void {
    this.#mutate(() => {
      const records = this.#read();
      if (records.some(item => item.id === record.id || item.tokenHash === record.tokenHash)) throw new FindingsAccessError("Invalid API credential.", 500);
      this.#write([...records, record]);
    });
  }
  revokeSync(id: string, revokedAt: string): FindingsAccessKeyRecord | null {
    return this.#mutate(() => {
      const records = this.#read(); const record = records.find(item => item.id === id);
      if (!record) return null;
      record.revokedAt ??= revokedAt; this.#write(records);
      return record;
    });
  }
  revokeCreatedBySync(userId: string, revokedAt: string): number {
    return this.#mutate(() => {
      const records = this.#read(); let count = 0;
      for (const record of records) if (record.createdBy === userId && !record.revokedAt) { record.revokedAt = revokedAt; count++; }
      if (count > 0) this.#write(records);
      return count;
    });
  }
  findByTokenHashSync(tokenHash: string): FindingsAccessKeyRecord | null {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return null;
    let found: FindingsAccessKeyRecord | undefined;
    for (const record of this.#read()) if (sameHash(tokenHash, record.tokenHash)) found = record;
    return found ?? null;
  }
  async list(): Promise<FindingsAccessKeyRecord[]> { return this.listSync(); }
  async create(record: FindingsAccessKeyRecord): Promise<void> { this.createSync(record); }
  async revoke(id: string, revokedAt: string): Promise<FindingsAccessKeyRecord | null> { return this.revokeSync(id, revokedAt); }
  async revokeCreatedBy(userId: string, revokedAt: string): Promise<number> { return this.revokeCreatedBySync(userId, revokedAt); }
  async findByTokenHash(tokenHash: string): Promise<FindingsAccessKeyRecord | null> { return this.findByTokenHashSync(tokenHash); }
  async close(): Promise<void> { /* nothing is held open */ }
}
