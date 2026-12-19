// Findings API keys over HTTP: the scopes, the credential check and the browser routes. The keys themselves live in a
// `FindingsAccessKeyStore`, so one server reads a file and a shared database serves every replica (see
// docs/design/ha-server.md). Only the SHA-256 of a bearer value is ever stored.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { z } from "zod";
import {
  FINDINGS_KEY_SCOPES, FileFindingsAccessKeyStore, FindingsAccessError, hashFindingsKey, redactFindingsKey,
  type FindingsAccessKey, type FindingsAccessKeyRecord, type FindingsAccessKeyStore, type FindingsKeyScope,
} from "@0/engine/storage";
import { TeamAuth, TeamAuthError } from "./team-auth.js";
import { canReadFindingsServer, findingsServerMessage, hasFindingsServer } from "../findings-server-bridge.js";

export { FindingsAccessError, FINDINGS_KEY_SCOPES, type FindingsAccessKey, type FindingsKeyScope };

const createSchema = z.object({
  name: z.string().trim().min(1).max(160), scopes: z.tuple([z.enum(FINDINGS_KEY_SCOPES)]).optional(),
  expiresAt: z.string().datetime().nullable().optional(),
}).strict();

/** Explicit external read contract only. Browser/admin APIs never inherit this grant. */
export function findingsReadPath(method: string, pathname: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  return pathname === "/api/v1/findings" || pathname === "/api/v1/findings/export" || /^\/api\/v1\/findings\/[A-Za-z0-9_.:-]+(?:\/history)?$/.test(pathname);
}
/** The one write route: sending findings to the shared findings server. Only a `write:findings` key reaches it. */
export function findingsWritePath(method: string, pathname: string): boolean {
  return method === "POST" && pathname === "/api/v1/findings/ingest";
}
/**
 * The delete routes of the shared findings server: one finding, or every finding of a repository (`?repo=`). Only an
 * `admin:findings` key reaches them; it reads nothing and sends nothing, and read or write keys never delete.
 */
export function findingsAdminPath(method: string, pathname: string): boolean {
  return method === "DELETE" && (pathname === "/api/v1/findings" || /^\/api\/v1\/findings\/[^/]+$/.test(pathname));
}
const SCOPE_PATHS: Record<FindingsKeyScope, (method: string, pathname: string) => boolean> = {
  "read:findings": findingsReadPath, "write:findings": findingsWritePath, "admin:findings": findingsAdminPath,
};
const SCOPE_REFUSAL: Record<FindingsKeyScope, string> = {
  "read:findings": "This API credential permits read-only findings access.",
  "write:findings": "This API credential only permits sending findings.",
  "admin:findings": "This API credential only permits deleting findings.",
};

/**
 * One workspace's keys, on the local file store by default or on whatever `store` the caller supplies. `stateDir`
 * writes one JSON file per workspace; a shared database passes its own store and no `stateDir`.
 */
export class FindingsAccessTokenStore {
  readonly workspaceId: string;
  readonly keys: FindingsAccessKeyStore;
  readonly #now: () => number;
  constructor(options: { workspaceId: string; stateDir?: string; store?: FindingsAccessKeyStore; now?: () => number }) {
    if (!options.store && !options.stateDir) throw new FindingsAccessError("API access storage is not configured.", 500);
    this.workspaceId = options.workspaceId;
    this.#now = options.now ?? Date.now;
    this.keys = options.store ?? new FileFindingsAccessKeyStore({ workspaceId: options.workspaceId, stateDir: options.stateDir! });
  }

  async list(): Promise<FindingsAccessKey[]> { return (await this.keys.list()).map(redactFindingsKey); }
  /** Caller supplies a verified owner identity, never createdBy from the HTTP body. */
  async create(input: unknown, createdBy: string): Promise<{ credential: FindingsAccessKey; token: string }> {
    const parsed = createSchema.safeParse(input);
    if (!parsed.success || !createdBy || createdBy.length > 256) throw new FindingsAccessError("Use a name, an optional read:findings, write:findings or admin:findings scope and a future expiry.");
    const now = this.#now();
    const scopes = parsed.data.scopes ?? ["read:findings"] as ["read:findings"];
    // A key that can send findings only makes sense with the shared findings server.
    if (scopes[0] === "write:findings" && !hasFindingsServer()) throw new FindingsAccessError(findingsServerMessage(), 403);
    // A delete key needs findings server data to delete. Like deleting in the console, it still works after the license expires.
    if (scopes[0] === "admin:findings" && !canReadFindingsServer()) throw new FindingsAccessError(findingsServerMessage(), 403);
    const expiresAt = parsed.data.expiresAt === undefined ? new Date(now + 90 * 86400000).toISOString() : parsed.data.expiresAt;
    if (expiresAt !== null && Date.parse(expiresAt) <= now) throw new FindingsAccessError("API credential expiry must be in the future.");
    const token = "0_find_" + randomBytes(32).toString("base64url");
    const record: FindingsAccessKeyRecord = { id: randomUUID(), workspaceId: this.workspaceId, name: parsed.data.name, scopes, createdBy, createdAt: new Date(now).toISOString(), expiresAt, revokedAt: null, tokenHash: hashFindingsKey(token) };
    await this.keys.create(record);
    return { credential: redactFindingsKey(record), token };
  }

  async revoke(id: string): Promise<FindingsAccessKey> {
    const record = await this.keys.revoke(id, new Date(this.#now()).toISOString());
    if (!record) throw new FindingsAccessError("API credential not found.", 404);
    return redactFindingsKey(record);
  }

  /** Revoke every API key a person created. Returns how many were still active. */
  async revokeCreatedBy(userId: string): Promise<number> { return this.keys.revokeCreatedBy(userId, new Date(this.#now()).toISOString()); }

  /** Returns null for other transports; a valid findings bearer never bypasses its read-only path scope. */
  async authenticate(req: Pick<IncomingMessage, "headers" | "method">, url: URL): Promise<FindingsAccessKey | null> {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer 0_find_")) return null;
    if (["token", "access_token", "api_key", "authorization"].some(key => url.searchParams.has(key))) throw new FindingsAccessError("Send API credentials only in the Authorization header.");
    if (!/^Bearer 0_find_[A-Za-z0-9_-]{43}$/.test(header)) throw new FindingsAccessError("Invalid findings API credential.", 401);
    // The lookup is by the hash, so a store that returns a row proved the bearer value hashes to it.
    const found = await this.keys.findByTokenHash(createHash("sha256").update(header.slice(7)).digest("hex"));
    if (!found || found.revokedAt || (found.expiresAt !== null && Date.parse(found.expiresAt) <= this.#now())) throw new FindingsAccessError("Invalid or expired findings API credential.", 401);
    const method = req.method ?? "GET";
    const scope = found.scopes[0];
    if (found.workspaceId !== this.workspaceId || !SCOPE_PATHS[scope](method, url.pathname)) throw new FindingsAccessError(SCOPE_REFUSAL[scope], 403);
    return redactFindingsKey(found);
  }
}

/** Root validates the browser control transport first, including in personal account-free mode. */
export async function handleFindingsAccessTokenRequest(
  req: IncomingMessage, url: URL, auth: TeamAuth, store: FindingsAccessTokenStore,
  readBody: () => Promise<unknown>,
): Promise<{ status: number; data: unknown } | undefined> {
  const match = /^\/api\/findings-access(?:\/([a-f0-9-]{36}))?$/.exec(url.pathname);
  if (!match) return;
  let owner = "local-owner";
  if (auth.enabled) {
    const actor = await auth.resolveSession(req);
    if (!actor) throw new TeamAuthError("Sign in to this workspace.");
    if (actor.role !== "owner" || actor.workspaceId !== store.workspaceId) throw new TeamAuthError("Only workspace owners can manage findings API credentials.", 403);
    owner = actor.userId;
  }
  if (req.method === "GET" && !match[1]) return { status: 200, data: { credentials: await store.list() } };
  if (req.method === "POST" && !match[1]) return { status: 201, data: await store.create(await readBody(), owner) };
  if (req.method === "DELETE" && match[1]) return { status: 200, data: { credential: await store.revoke(match[1]) } };
  throw new FindingsAccessError("Method not allowed.", 405);
}
