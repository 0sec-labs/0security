/**
 * Google Cloud access tokens for the `vertex` target and a judge with `auth: gcp`, without the Google SDK.
 *
 * Credentials are found the way Application Default Credentials (ADC) finds a file: the path in the variable the config names, else
 * GOOGLE_APPLICATION_CREDENTIALS, else the file `gcloud auth application-default login` writes. Two kinds of file work:
 *  - service_account: a JWT (RS256, signed here with node:crypto) is traded for an access token at the file's token_uri;
 *  - authorized_user: the refresh token is traded for an access token at oauth2.googleapis.com.
 * The metadata server of a Google Cloud VM and workload-identity files are not used; for those, put a token from
 * `gcloud auth print-access-token` in a variable and name it with `tokenEnv`.
 *
 * Secrets: the private key, refresh token, client secret, assertion and access token never appear in an error message. A token is
 * cached until five minutes before it expires, then minted again; one refresh is shared by every caller in flight.
 *
 * Outbound: only when a run uses such a target or judge, one POST to the token endpoint per hour per credential
 * (the `gcp-oauth-token` entry in scripts/egress-inventory.json).
 */
import { createHash, createSign } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const GCP_CREDENTIALS_ENV = "GOOGLE_APPLICATION_CREDENTIALS";
export const GCP_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
export const GCP_TOKEN_URL = "https://oauth2.googleapis.com/token";
const MAX_FILE_BYTES = 64 * 1024;
const MAX_TOKEN_REPLY = 64 * 1024;
/** Mint a new token when the cached one has less than this left. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const JWT_LIFETIME_S = 3600;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export class GcpAuthError extends Error { override name = "GcpAuthError"; }

export type GcpCredentials =
  | { type: "service_account"; clientEmail: string; privateKey: string; tokenUri: string; projectId?: string }
  | { type: "authorized_user"; clientId: string; clientSecret: string; refreshToken: string; quotaProjectId?: string };

const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** A token endpoint must be https on a googleapis.com host, or http/https to this machine (a test server). */
export function tokenUriProblem(raw: string): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return "is not a URL"; }
  if (url.username || url.password || url.hash) return "must not contain credentials or a fragment";
  if (LOOPBACK.has(url.hostname)) return url.protocol === "http:" || url.protocol === "https:" ? undefined : "must be http(s)";
  if (url.protocol !== "https:") return "must be https";
  if (url.hostname !== "googleapis.com" && !url.hostname.endsWith(".googleapis.com")) return "must be a googleapis.com host";
  return undefined;
}

/** Reads a credentials JSON file's text. `source` names where it came from, for messages (never the content). */
export function parseGcpCredentials(text: string, source: string): GcpCredentials {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new GcpAuthError(`${source} is not JSON`); }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new GcpAuthError(`${source} is not a credentials object`);
  const o = raw as Record<string, unknown>;
  const type = str(o["type"]);
  if (type === "service_account") {
    const clientEmail = str(o["client_email"]), privateKey = typeof o["private_key"] === "string" ? o["private_key"] : undefined;
    if (!clientEmail || !privateKey || !privateKey.includes("PRIVATE KEY")) throw new GcpAuthError(`${source}: a service_account file needs client_email and private_key`);
    const tokenUri = str(o["token_uri"]) ?? GCP_TOKEN_URL;
    const problem = tokenUriProblem(tokenUri);
    if (problem) throw new GcpAuthError(`${source}: token_uri ${problem}`);
    const projectId = str(o["project_id"]);
    return { type, clientEmail, privateKey, tokenUri, ...(projectId ? { projectId } : {}) };
  }
  if (type === "authorized_user") {
    const clientId = str(o["client_id"]), clientSecret = str(o["client_secret"]), refreshToken = str(o["refresh_token"]);
    if (!clientId || !clientSecret || !refreshToken) throw new GcpAuthError(`${source}: an authorized_user file needs client_id, client_secret and refresh_token`);
    const quotaProjectId = str(o["quota_project_id"]);
    return { type, clientId, clientSecret, refreshToken, ...(quotaProjectId ? { quotaProjectId } : {}) };
  }
  throw new GcpAuthError(`${source}: credentials of type ${type ? JSON.stringify(type.slice(0, 40)) : "(none)"} are not supported here; use a service_account or authorized_user file, or name a ready access token with tokenEnv`);
}

/** The gcloud ADC file: $CLOUDSDK_CONFIG, else %APPDATA%\gcloud on Windows, else ~/.config/gcloud. */
export function wellKnownCredentialsPath(env: Readonly<Record<string, string | undefined>>, platform: string = process.platform): string {
  const dir = env["CLOUDSDK_CONFIG"]?.trim()
    || (platform === "win32" && env["APPDATA"]?.trim() ? join(env["APPDATA"]!.trim(), "gcloud") : join(env["HOME"]?.trim() || homedir(), ".config", "gcloud"));
  return join(dir, "application_default_credentials.json");
}

export interface LoadCredentialsOptions {
  /** NAME of the variable holding the file path; when given, only that variable is read (no fallback). */
  credentialsEnv?: string;
  platform?: string;
  readFile?(path: string): string;
  exists?(path: string): boolean;
}

/** Finds and reads the credentials file. Throws GcpAuthError with a hint when there is none. */
export function loadGcpCredentials(env: Readonly<Record<string, string | undefined>>, options: LoadCredentialsOptions = {}): GcpCredentials {
  const read = options.readFile ?? ((path: string) => {
    const size = statSync(path).size;
    if (size > MAX_FILE_BYTES) throw new GcpAuthError(`the credentials file is larger than ${MAX_FILE_BYTES / 1024} KB`);
    return readFileSync(path, "utf8");
  });
  const exists = options.exists ?? ((path: string) => { try { return statSync(path).isFile(); } catch { return false; } });
  const named = options.credentialsEnv ?? GCP_CREDENTIALS_ENV;
  const fromEnv = env[named]?.trim();
  let path: string; let source: string;
  if (fromEnv) { path = resolve(fromEnv); source = `the file in ${named}`; }
  else if (options.credentialsEnv) throw new GcpAuthError(`${named} is not set (the path of a service-account or ADC JSON file)`);
  else {
    path = wellKnownCredentialsPath(env, options.platform);
    source = "the gcloud application-default credentials file";
    if (!exists(path)) throw new GcpAuthError(`no Google Cloud credentials: set ${GCP_CREDENTIALS_ENV} to a service-account JSON file, run \`gcloud auth application-default login\`, or name a ready access token with tokenEnv`);
  }
  let text: string;
  try { text = read(path); } catch (error) { throw error instanceof GcpAuthError ? new GcpAuthError(`${source}: ${error.message}`) : new GcpAuthError(`${source} cannot be read`); }
  return parseGcpCredentials(text, source);
}

const base64url = (input: string | Buffer): string => Buffer.from(input).toString("base64url");

/** A signed JWT bearer assertion for a service account (RFC 7523), valid for one hour from `nowSeconds`. */
export function signServiceAccountJwt(credentials: Extract<GcpCredentials, { type: "service_account" }>, nowSeconds: number, scope: string = GCP_SCOPE): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({ iss: credentials.clientEmail, scope, aud: credentials.tokenUri, iat: nowSeconds, exp: nowSeconds + JWT_LIFETIME_S }));
  let signature: Buffer;
  try { signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(credentials.privateKey); }
  catch { throw new GcpAuthError("the service account's private_key cannot sign (is it a PEM RSA key?)"); }
  return `${header}.${claims}.${base64url(signature)}`;
}

export interface GcpTokenSource {
  /** A valid access token, minted or refreshed when needed. Rejects with a GcpAuthError that holds no secret. */
  token(): Promise<string>;
  /** Drops the cached token (after a 401), so the next call mints a new one. */
  invalidate(): void;
}

export interface TokenSourceOptions { fetch: typeof fetch; now?(): number; timeoutMs?: number }

/** A fixed token from the environment (for example `gcloud auth print-access-token`); it is never refreshed. */
export const staticTokenSource = (token: string): GcpTokenSource => ({ token: async () => token, invalidate: () => undefined });

function grantFor(credentials: GcpCredentials, nowMs: number): { url: string; body: URLSearchParams; secrets: string[] } {
  if (credentials.type === "service_account") {
    const assertion = signServiceAccountJwt(credentials, Math.floor(nowMs / 1000));
    return { url: credentials.tokenUri, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }), secrets: [assertion] };
  }
  return {
    url: GCP_TOKEN_URL,
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: credentials.clientId, client_secret: credentials.clientSecret, refresh_token: credentials.refreshToken }),
    secrets: [credentials.clientSecret, credentials.refreshToken],
  };
}

async function mint(credentials: GcpCredentials, options: TokenSourceOptions, nowMs: number): Promise<{ token: string; expiresAt: number }> {
  const grant = grantFor(credentials, nowMs);
  const fetchImpl = options.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
  try {
    let response: Response;
    try {
      response = await fetchImpl(grant.url, { method: "POST", redirect: "manual", signal: controller.signal, headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: grant.body.toString() });
    } catch {
      throw new GcpAuthError(controller.signal.aborted ? "the Google token endpoint did not answer in time" : `the Google token endpoint at ${new URL(grant.url).host} cannot be reached`);
    }
    if (response.status >= 300 && response.status < 400) throw new GcpAuthError("the Google token endpoint answered with a redirect, which is refused");
    let parsed: Record<string, unknown> = {};
    try { const text = await response.text(); if (text.length <= MAX_TOKEN_REPLY) parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* reported below */ }
    if (!response.ok) {
      // Only Google's short error code is shown (for example invalid_grant); the rest of the body is never echoed.
      const code = typeof parsed["error"] === "string" && /^[a-z_]{1,40}$/.test(parsed["error"]) ? ` (${parsed["error"]})` : "";
      throw new GcpAuthError(`the Google token endpoint answered HTTP ${response.status}${code}`);
    }
    const token = parsed["access_token"];
    if (typeof token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(token)) throw new GcpAuthError("the Google token endpoint answered without an access token");
    const expiresIn = typeof parsed["expires_in"] === "number" && parsed["expires_in"] > 0 ? parsed["expires_in"] : JWT_LIFETIME_S;
    return { token, expiresAt: nowMs + expiresIn * 1000 };
  } finally { clearTimeout(timer); }
}

/** Mints, caches and refreshes access tokens for one credential. */
export function gcpTokenSource(credentials: GcpCredentials, options: TokenSourceOptions): GcpTokenSource {
  const now = options.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | undefined;
  let inFlight: Promise<string> | undefined;
  return {
    token() {
      if (cached && cached.expiresAt - now() > REFRESH_MARGIN_MS) return Promise.resolve(cached.token);
      inFlight ??= mint(credentials, options, now()).then(fresh => { cached = fresh; return fresh.token; }).finally(() => { inFlight = undefined; });
      return inFlight;
    },
    invalidate() { cached = undefined; },
  };
}

/** One token source per credential and fetch function, so every sender and conversation of a run shares one token. */
const shared = new WeakMap<typeof fetch, Map<string, GcpTokenSource>>();
export function sharedGcpTokenSource(credentials: GcpCredentials, options: TokenSourceOptions): GcpTokenSource {
  const id = createHash("sha256").update(credentials.type === "service_account" ? `${credentials.clientEmail}\u0000${credentials.privateKey}\u0000${credentials.tokenUri}` : `${credentials.clientId}\u0000${credentials.refreshToken}`).digest("hex");
  let byId = shared.get(options.fetch);
  if (!byId) { byId = new Map(); shared.set(options.fetch, byId); }
  let source = byId.get(id);
  if (!source) { source = gcpTokenSource(credentials, options); byId.set(id, source); }
  return source;
}

export interface GcpAuthSpec { credentialsEnv?: string; tokenEnv?: string }
/**
 * The token source for a target or judge: the variable `tokenEnv` names when set (a ready token, never refreshed), else the
 * credentials file. Reads the file now, so a missing or bad file stops the run before anything is sent.
 */
export function gcpAuthFor(spec: GcpAuthSpec, env: Readonly<Record<string, string | undefined>>, options: TokenSourceOptions & Omit<LoadCredentialsOptions, "credentialsEnv">): GcpTokenSource {
  if (spec.tokenEnv) {
    const token = env[spec.tokenEnv]?.trim();
    if (!token) throw new GcpAuthError(`${spec.tokenEnv} is not set (a Google Cloud access token, for example from \`gcloud auth print-access-token\`)`);
    if (!/^[\x21-\x7e]{1,4096}$/.test(token)) throw new GcpAuthError(`${spec.tokenEnv} does not look like an access token`);
    return staticTokenSource(token);
  }
  const { fetch: fetchImpl, now, timeoutMs, ...load } = options;
  const credentials = loadGcpCredentials(env, { ...load, ...(spec.credentialsEnv ? { credentialsEnv: spec.credentialsEnv } : {}) });
  return sharedGcpTokenSource(credentials, { fetch: fetchImpl, ...(now ? { now } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
}
