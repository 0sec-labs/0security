/**
 * Service accounts: identities for CI that are not people. Each one has a role from the team configuration (usually the
 * built-in `scanner`), an optional team scope for red-team work, and API keys that expire and can be rotated or revoked.
 *
 * Keys are stored as SHA-256 hashes in one private file per workspace (`service-accounts/<hash>.json` in the team's state
 * folder) and the file is read on every request, so a revocation made by the CLI or the console applies to the next request.
 * A service account can never hold an administrator permission (settings.write or users.manage): it cannot manage users,
 * keys, settings or the engine, whatever its role says later.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { TEAM_NAME } from "@0/engine";
import type { Permission, RoleDefinition } from "../enterprise-bridge.js";

export class ServiceAccountError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); this.name = "ServiceAccountError"; }
}

/** Permissions a service account may never use. A role that grants one cannot be given to a service account. */
export const ADMIN_PERMISSIONS: readonly Permission[] = ["settings.write", "users.manage"];
export const SERVICE_ACCOUNT_PREFIX = "0_sa_";
const TOKEN = /^0_sa_[A-Za-z0-9_-]{43}$/;
const DAY_MS = 86_400_000;
const MAX_GRACE_HOURS = 7 * 24;
const MAX_KEYS = 10;
const TOUCH_EVERY_MS = 5 * 60_000;
const ROLE = /^[a-z][a-z0-9_-]{0,63}$/;

const keySchema = z.object({
  id: z.string().uuid(), tokenHash: z.string().regex(/^[a-f0-9]{64}$/), createdAt: z.string().datetime(),
  expiresAt: z.string().datetime().nullable(), revokedAt: z.string().datetime().nullable(), lastUsedAt: z.string().datetime().nullable(),
}).strict();
const accountSchema = z.object({
  id: z.string().uuid(), workspaceId: z.string().min(1).max(256), name: z.string().min(1).max(160), role: z.string().regex(ROLE),
  /** Null: no team limit. A list: only red-team configs, jobs and runs of these teams, plus shared (untagged) ones. */
  teams: z.array(z.string().regex(TEAM_NAME)).max(50).nullable(),
  createdBy: z.string().min(1).max(256), createdAt: z.string().datetime(), revokedAt: z.string().datetime().nullable(),
  keys: z.array(keySchema).max(MAX_KEYS),
}).strict();
const stateSchema = z.object({ schemaVersion: z.literal(1), workspaceId: z.string(), accounts: z.array(accountSchema).max(200) }).strict();
type StoredAccount = z.infer<typeof accountSchema>;
type StoredKey = z.infer<typeof keySchema>;
export type ServiceAccountKey = Omit<StoredKey, "tokenHash">;
export type ServiceAccount = Omit<StoredAccount, "keys"> & { keys: ServiceAccountKey[] };

const expirySchema = z.string().datetime().nullable().optional();
const createSchema = z.object({
  name: z.string().trim().min(1).max(160), role: z.string().regex(ROLE).optional(),
  teams: z.array(z.string().regex(TEAM_NAME)).max(50).nullable().optional(), expiresAt: expirySchema,
}).strict();
const rotateSchema = z.object({ expiresAt: expirySchema, graceHours: z.number().min(0).max(MAX_GRACE_HOURS).optional() }).strict();

/** What the server knows about roles and teams, read from the live team configuration. */
export interface ServiceAccountPolicy {
  role(name: string): RoleDefinition | undefined;
  teamNames(): readonly string[];
}

/** An authenticated service-account request: the account, the key that was used and what its role allows now. */
export interface ServiceAccountPrincipal { account: ServiceAccount; keyId: string; permissions: Permission[] }

const redactKey = ({ tokenHash: _hash, ...key }: StoredKey): ServiceAccountKey => key;
const redact = (account: StoredAccount): ServiceAccount => ({ ...account, keys: account.keys.map(redactKey) });
const hashToken = (token: string): Buffer => createHash("sha256").update(token).digest();
const keyActive = (key: StoredKey, now: number): boolean => !key.revokedAt && (key.expiresAt === null || Date.parse(key.expiresAt) > now);

/** Null when the role may be given to a service account, else why not. */
export function serviceAccountRoleProblem(name: string, policy: Pick<ServiceAccountPolicy, "role">): string | null {
  const role = policy.role(name);
  if (!role) return `Unknown role "${name}".`;
  const admin = role.permissions.find(permission => ADMIN_PERMISSIONS.includes(permission));
  return admin ? `A service account cannot have the ${admin} permission; use the scanner role or a custom role without it.` : null;
}

export class ServiceAccountStore {
  readonly workspaceId: string;
  readonly #path: string;
  readonly #now: () => number;
  constructor(options: { workspaceId: string; stateDir: string; now?: () => number }) {
    if (!options.workspaceId || options.workspaceId.length > 256) throw new ServiceAccountError("A workspace is required.");
    this.workspaceId = options.workspaceId; this.#now = options.now ?? Date.now;
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
    this.#path = join(options.stateDir, createHash("sha256").update(options.workspaceId).digest("hex") + ".json");
  }
  #read(): StoredAccount[] {
    let fd: number;
    try { fd = openSync(this.#path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw new ServiceAccountError("Service account storage is unavailable.", 500); }
    try {
      const stat = fstatSync(fd); if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error("size");
      const state = stateSchema.parse(JSON.parse(readFileSync(fd).toString("utf8")));
      if (state.workspaceId !== this.workspaceId || state.accounts.some(account => account.workspaceId !== this.workspaceId) || new Set(state.accounts.map(account => account.id)).size !== state.accounts.length) throw new Error("workspace");
      return state.accounts;
    } catch { throw new ServiceAccountError("Invalid service account storage.", 500); }
    finally { closeSync(fd); }
  }
  #write(accounts: StoredAccount[]): void {
    const state = stateSchema.safeParse({ schemaVersion: 1, workspaceId: this.workspaceId, accounts });
    if (!state.success) throw new ServiceAccountError("Service account limit reached.", 409);
    const temporary = this.#path + "." + randomUUID() + ".tmp";
    try { writeFileSync(temporary, JSON.stringify(state.data), { flag: "wx", mode: 0o600 }); renameSync(temporary, this.#path); }
    finally { try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
  }
  /** Runs a change under the lock file. `busy` answers when another writer holds it; by default that is an error. */
  #mutate<T>(action: (accounts: StoredAccount[]) => T, busy?: () => T): T {
    const lock = this.#path + ".lock";
    let fd: number;
    try { fd = openSync(lock, "wx", 0o600); }
    catch {
      if (busy) return busy();
      throw new ServiceAccountError("Service account storage is busy or requires lock recovery; retry after the writer finishes.", 409);
    }
    try { writeFileSync(fd, String(process.pid)); return action(this.#read()); }
    finally { closeSync(fd); unlinkSync(lock); }
  }
  #find(accounts: StoredAccount[], id: string): StoredAccount {
    const account = accounts.find(entry => entry.id === id);
    if (!account) throw new ServiceAccountError("Service account not found.", 404);
    return account;
  }
  #expiry(value: string | null | undefined, now: number): string | null {
    const expiresAt = value === undefined ? new Date(now + 90 * DAY_MS).toISOString() : value;
    if (expiresAt !== null && Date.parse(expiresAt) <= now) throw new ServiceAccountError("The key expiry must be in the future.");
    return expiresAt;
  }
  #newKey(expiresAt: string | null, now: number): { key: StoredKey; token: string } {
    const token = SERVICE_ACCOUNT_PREFIX + randomBytes(32).toString("base64url");
    return { token, key: { id: randomUUID(), tokenHash: hashToken(token).toString("hex"), createdAt: new Date(now).toISOString(), expiresAt, revokedAt: null, lastUsedAt: null } };
  }

  list(): ServiceAccount[] { return this.#read().map(redact); }

  /** Creates an account and its first key. `createdBy` is a verified identity, never a field of the request body. */
  create(input: unknown, createdBy: string, policy: ServiceAccountPolicy): { account: ServiceAccount; keyId: string; token: string } {
    const parsed = createSchema.safeParse(input);
    if (!parsed.success || !createdBy || createdBy.length > 256) throw new ServiceAccountError("Use a name, a role, optional teams and an optional future expiry.");
    const role = parsed.data.role ?? "scanner";
    const problem = serviceAccountRoleProblem(role, policy);
    if (problem) throw new ServiceAccountError(problem);
    const teams = parsed.data.teams?.length ? [...new Set(parsed.data.teams)] : null;
    const known = policy.teamNames();
    const missing = teams?.find(team => !known.includes(team));
    if (missing) throw new ServiceAccountError(`No team "${missing}" in the team configuration.`);
    return this.#mutate(accounts => {
      const now = this.#now();
      if (accounts.some(account => account.name === parsed.data.name && !account.revokedAt)) throw new ServiceAccountError("A service account with this name already exists.", 409);
      const { key, token } = this.#newKey(this.#expiry(parsed.data.expiresAt, now), now);
      const account: StoredAccount = { id: randomUUID(), workspaceId: this.workspaceId, name: parsed.data.name, role, teams, createdBy, createdAt: new Date(now).toISOString(), revokedAt: null, keys: [key] };
      this.#write([...accounts, account]);
      return { account: redact(account), keyId: key.id, token };
    });
  }

  /**
   * Issues a new key. The keys in use stop working now, or after `graceHours` (at most a week) so a pipeline can switch
   * over; a key that expires sooner keeps its own expiry. Old revoked and expired keys are dropped beyond ten.
   */
  rotate(id: string, input: unknown = {}): { account: ServiceAccount; keyId: string; token: string } {
    const parsed = rotateSchema.safeParse(input ?? {});
    if (!parsed.success) throw new ServiceAccountError(`Use an optional future expiry and an optional grace period of 0 to ${MAX_GRACE_HOURS} hours.`);
    return this.#mutate(accounts => {
      const now = this.#now();
      const account = this.#find(accounts, id);
      if (account.revokedAt) throw new ServiceAccountError("This service account is revoked; create a new one.", 409);
      const grace = (parsed.data.graceHours ?? 0) * 3_600_000;
      for (const key of account.keys) {
        if (!keyActive(key, now)) continue;
        if (grace === 0) key.revokedAt = new Date(now).toISOString();
        else if (key.expiresAt === null || Date.parse(key.expiresAt) > now + grace) key.expiresAt = new Date(now + grace).toISOString();
      }
      const { key, token } = this.#newKey(this.#expiry(parsed.data.expiresAt, now), now);
      const kept = account.keys.filter(entry => keyActive(entry, now));
      const room = Math.max(0, MAX_KEYS - 1 - kept.length);
      const spent = room === 0 ? [] : account.keys.filter(entry => !keyActive(entry, now)).slice(-room);
      account.keys = [...spent, ...kept, key].slice(-MAX_KEYS);
      this.#write(accounts);
      return { account: redact(account), keyId: key.id, token };
    });
  }

  /** Revokes the account and every key it has. The record stays, so the audit log keeps a name for its past use. */
  revoke(id: string): ServiceAccount {
    return this.#mutate(accounts => {
      const account = this.#find(accounts, id);
      const at = new Date(this.#now()).toISOString();
      account.revokedAt ??= at;
      for (const key of account.keys) key.revokedAt ??= at;
      this.#write(accounts);
      return redact(account);
    });
  }

  /** Revokes one key of an account, leaving the others. */
  revokeKey(id: string, keyId: string): ServiceAccount {
    return this.#mutate(accounts => {
      const account = this.#find(accounts, id);
      const key = account.keys.find(entry => entry.id === keyId);
      if (!key) throw new ServiceAccountError("Key not found.", 404);
      key.revokedAt ??= new Date(this.#now()).toISOString();
      this.#write(accounts);
      return redact(account);
    });
  }

  /**
   * The service account behind the request's bearer key. Null when the request carries no service-account key. Throws 401
   * for an unknown, expired or revoked key, and 403 when its role is gone or now grants an administrator permission.
   */
  authenticate(req: Pick<IncomingMessage, "headers">, url: URL, policy: Pick<ServiceAccountPolicy, "role">): ServiceAccountPrincipal | null {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith(`Bearer ${SERVICE_ACCOUNT_PREFIX}`)) return null;
    if (["token", "access_token", "api_key", "authorization"].some(key => url.searchParams.has(key))) throw new ServiceAccountError("Send API credentials only in the Authorization header.");
    const token = header.slice(7);
    if (!TOKEN.test(token)) throw new ServiceAccountError("Invalid service account key.", 401);
    const digest = hashToken(token);
    const now = this.#now();
    let found: { account: StoredAccount; key: StoredKey } | undefined;
    for (const account of this.#read()) for (const key of account.keys) if (timingSafeEqual(digest, Buffer.from(key.tokenHash, "hex"))) found = { account, key };
    if (!found || found.account.revokedAt || !keyActive(found.key, now)) throw new ServiceAccountError("Invalid, expired or revoked service account key.", 401);
    const problem = serviceAccountRoleProblem(found.account.role, policy);
    if (problem) throw new ServiceAccountError(`This service account cannot be used: ${problem}`, 403);
    if (!found.key.lastUsedAt || now - Date.parse(found.key.lastUsedAt) >= TOUCH_EVERY_MS) this.#touch(found.account.id, found.key.id, now);
    return { account: redact(found.account), keyId: found.key.id, permissions: [...policy.role(found.account.role)!.permissions] };
  }

  /** Records when a key was last used, at most every five minutes and never blocking a request on a busy lock. */
  #touch(accountId: string, keyId: string, now: number): void {
    try {
      this.#mutate(accounts => {
        const key = accounts.find(account => account.id === accountId)?.keys.find(entry => entry.id === keyId);
        if (!key || (key.lastUsedAt && now - Date.parse(key.lastUsedAt) < TOUCH_EVERY_MS)) return;
        key.lastUsedAt = new Date(now).toISOString();
        this.#write(accounts);
      }, () => undefined);
    } catch { /* Last-used time is informational; the request goes on. */ }
  }
}
