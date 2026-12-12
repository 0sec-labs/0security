/**
 * The `auth` block of an `http`, `websocket` or url `mcp` target in redteam.yaml: how each request proves who sends it.
 *
 *   auth: { type: basic, usernameEnv: API_USER, passwordEnv: API_PASSWORD }
 *   auth: { type: bearer, tokenEnv: API_TOKEN }
 *   auth: { type: apiKey, valueEnv: API_KEY, header: X-API-Key }      # or query: api_key
 *   auth:
 *     type: oauth2
 *     grantType: client_credentials                                     # or password (with usernameEnv and passwordEnv)
 *     tokenUrl: https://login.example.com/oauth/token                   # or the NAME of a variable holding it
 *     clientIdEnv: OAUTH_CLIENT_ID
 *     clientSecretEnv: OAUTH_CLIENT_SECRET
 *     scopes: [chat.write]
 *
 * Every secret is the NAME of an environment variable. An OAuth2 access token is fetched on first use, kept in memory only, shared
 * by every sender of a run that uses the same client, refreshed shortly before it expires (with the refresh token when the server
 * gave one, else the original grant), and dropped after a 401 so the next request gets a new one. The token URL must be https
 * (http only for localhost); redirects are refused; no secret, token or token-server reply text appears in an error.
 *
 * Outbound: the token request only, to the token URL the user names (the `redteam-target-oauth2-token` entry in
 * scripts/egress-inventory.json). The other types make no call of their own.
 */
import { createHash } from "node:crypto";

export const HTTP_AUTH_TYPES = ["basic", "bearer", "apiKey", "oauth2"] as const;
export const OAUTH2_GRANT_TYPES = ["client_credentials", "password"] as const;
export type OAuth2GrantType = (typeof OAUTH2_GRANT_TYPES)[number];

export type HttpAuth =
  | { type: "basic"; usernameEnv: string; passwordEnv: string }
  | { type: "bearer"; tokenEnv: string }
  | { type: "apiKey"; valueEnv: string; header?: string; query?: string }
  | { type: "oauth2"; grantType: OAuth2GrantType; tokenUrl?: string; tokenUrlEnv?: string; clientIdEnv: string; clientSecretEnv?: string; usernameEnv?: string; passwordEnv?: string; scopes?: string[]; audience?: string; clientAuth?: "body" | "basic" };

/** The header an apiKey auth uses when it names neither `header` nor `query`. */
export const API_KEY_DEFAULT_HEADER = "X-API-Key";
/** Refresh this long before a token's stated expiry, or at half its lifetime when that is shorter. */
export const TOKEN_REFRESH_MARGIN_MS = 60_000;
/** Lifetime assumed when the token answer has no expires_in; a 401 still drops the token earlier. */
export const TOKEN_DEFAULT_LIFETIME_MS = 3_600_000;
const TOKEN_REPLY_MAX_BYTES = 64 * 1024;
const TOKEN_TIMEOUT_MS = 30_000;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const QUERY_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const SCOPE = /^[\x21\x23-\x5B\x5D-\x7E]{1,200}$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

const KEYS: Record<HttpAuth["type"], readonly string[]> = {
  basic: ["type", "usernameEnv", "passwordEnv"],
  bearer: ["type", "tokenEnv"],
  apiKey: ["type", "valueEnv", "header", "query"],
  oauth2: ["type", "grantType", "tokenUrl", "clientIdEnv", "clientSecretEnv", "usernameEnv", "passwordEnv", "scopes", "audience", "clientAuth"],
};

/** Why a token URL is refused, or undefined: https, or http only for localhost; no credentials or fragment; a query only from the environment. */
export function tokenUrlProblem(raw: string, allowQuery: boolean): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return "is not a URL"; }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) return "must be https (http is allowed only for localhost)";
  if (url.username || url.password) return "must not contain a user name or password; use clientIdEnv and clientSecretEnv";
  if (url.hash || (!allowQuery && url.search)) return `must not contain ${allowQuery ? "a fragment" : "a query or fragment (put a URL with a query in an environment variable)"}`;
  return undefined;
}

/** Validates an `auth` block. Reports problems through `add` and returns undefined for a bad block. */
export function readHttpAuth(raw: unknown, path: string, add: Add): HttpAuth | undefined {
  if (!isObject(raw)) { add(path, `must be an object with type: ${HTTP_AUTH_TYPES.join(", ")}`); return undefined; }
  const type = raw["type"];
  if (typeof type !== "string" || !(HTTP_AUTH_TYPES as readonly string[]).includes(type)) { add(`${path}.type`, `must be one of: ${HTTP_AUTH_TYPES.join(", ")}`); return undefined; }
  const kind = type as HttpAuth["type"];
  let ok = true;
  for (const key of Object.keys(raw)) if (!KEYS[kind].includes(key)) { add(`${path}.${key.slice(0, 40)}`, `unknown key for type: ${kind} (allowed: ${KEYS[kind].join(", ")})`); ok = false; }
  const env = (key: string, required: boolean): string | undefined => {
    const value = raw[key];
    if (value === undefined) { if (required) { add(`${path}.${key}`, "is required"); ok = false; } return undefined; }
    if (typeof value !== "string" || !ENV_NAME.test(value)) { add(`${path}.${key}`, "must be the NAME of an environment variable, never the value (no secret belongs in this file)"); ok = false; return undefined; }
    return value;
  };
  if (kind === "basic") { const usernameEnv = env("usernameEnv", true), passwordEnv = env("passwordEnv", true); return ok && usernameEnv && passwordEnv ? { type: kind, usernameEnv, passwordEnv } : undefined; }
  if (kind === "bearer") { const tokenEnv = env("tokenEnv", true); return ok && tokenEnv ? { type: kind, tokenEnv } : undefined; }
  if (kind === "apiKey") {
    const valueEnv = env("valueEnv", true);
    const header = raw["header"], query = raw["query"];
    if (header !== undefined && query !== undefined) { add(path, "set header or query, not both"); ok = false; }
    if (header !== undefined && (typeof header !== "string" || !HEADER_NAME.test(header))) { add(`${path}.header`, "is not a valid header name"); ok = false; }
    if (query !== undefined && (typeof query !== "string" || !QUERY_NAME.test(query))) { add(`${path}.query`, "is not a valid query parameter name"); ok = false; }
    return ok && valueEnv ? { type: kind, valueEnv, ...(typeof header === "string" ? { header } : {}), ...(typeof query === "string" ? { query } : {}) } : undefined;
  }
  const grantType = raw["grantType"] ?? "client_credentials";
  if (typeof grantType !== "string" || !(OAUTH2_GRANT_TYPES as readonly string[]).includes(grantType)) { add(`${path}.grantType`, `must be one of: ${OAUTH2_GRANT_TYPES.join(", ")}`); ok = false; }
  let tokenUrl: string | undefined; let tokenUrlEnv: string | undefined;
  const urlRaw = raw["tokenUrl"];
  if (typeof urlRaw !== "string" || !urlRaw.trim()) { add(`${path}.tokenUrl`, "is required: an https URL or the NAME of an environment variable holding it"); ok = false; }
  else if (ENV_NAME.test(urlRaw)) tokenUrlEnv = urlRaw;
  else { const problem = tokenUrlProblem(urlRaw.trim(), false); if (problem) { add(`${path}.tokenUrl`, problem); ok = false; } else tokenUrl = urlRaw.trim(); }
  const password = grantType === "password";
  const clientIdEnv = env("clientIdEnv", true), clientSecretEnv = env("clientSecretEnv", false);
  const usernameEnv = env("usernameEnv", password), passwordEnv = env("passwordEnv", password);
  if (!password && (raw["usernameEnv"] !== undefined || raw["passwordEnv"] !== undefined)) { add(`${path}.${raw["usernameEnv"] !== undefined ? "usernameEnv" : "passwordEnv"}`, "is used only with grantType: password"); ok = false; }
  if (!password && raw["clientSecretEnv"] === undefined) { add(`${path}.clientSecretEnv`, "is required with grantType: client_credentials"); ok = false; }
  let scopes: string[] | undefined;
  if (raw["scopes"] !== undefined) {
    if (!Array.isArray(raw["scopes"]) || raw["scopes"].length > 50 || !raw["scopes"].every(scope => typeof scope === "string" && SCOPE.test(scope))) { add(`${path}.scopes`, "must be a list of at most 50 scope names (no spaces or quotes)"); ok = false; }
    else scopes = raw["scopes"] as string[];
  }
  const audience = raw["audience"];
  if (audience !== undefined && (typeof audience !== "string" || !audience.trim() || audience.length > 500 || /[\u0000-\u001F\u007F]/.test(audience))) { add(`${path}.audience`, "must be a string of at most 500 characters"); ok = false; }
  const clientAuth = raw["clientAuth"];
  if (clientAuth !== undefined && clientAuth !== "body" && clientAuth !== "basic") { add(`${path}.clientAuth`, "must be body or basic"); ok = false; }
  if (!ok || !clientIdEnv || !(tokenUrl || tokenUrlEnv)) return undefined;
  return {
    type: "oauth2", grantType: grantType as OAuth2GrantType, ...(tokenUrl ? { tokenUrl } : {}), ...(tokenUrlEnv ? { tokenUrlEnv } : {}), clientIdEnv,
    ...(clientSecretEnv ? { clientSecretEnv } : {}), ...(usernameEnv ? { usernameEnv } : {}), ...(passwordEnv ? { passwordEnv } : {}),
    ...(scopes ? { scopes } : {}), ...(typeof audience === "string" ? { audience: audience.trim() } : {}), ...(clientAuth ? { clientAuth: clientAuth as "body" | "basic" } : {}),
  };
}

/** The lower-case header the auth sets, so a target's own `headers` cannot set it too; undefined for an apiKey in the query. */
export function authHeaderName(auth: HttpAuth): string | undefined {
  if (auth.type === "apiKey") return auth.query ? undefined : (auth.header ?? API_KEY_DEFAULT_HEADER).toLowerCase();
  return "authorization";
}

export class HttpAuthError extends Error {}

export interface TokenSource {
  /** A valid access token, fetched or refreshed when needed. */
  token(): Promise<string>;
  /** Drops the cached token when it is still `stale` (or always without it), so the next call fetches a new one. */
  invalidate(stale?: string): void;
}

export interface OAuth2Client {
  grantType: OAuth2GrantType; tokenUrl: string; clientId: string; clientSecret?: string; username?: string; password?: string;
  scopes?: readonly string[]; audience?: string; clientAuth?: "body" | "basic";
}
export interface HttpAuthOptions { fetch: typeof fetch; now?(): number; timeoutMs?: number }

interface Cached { accessToken: string; expiresAt: number; refreshToken?: string }

const basicCredentials = (user: string, password: string): string => Buffer.from(`${user}:${password}`, "utf8").toString("base64");

async function readCappedText(response: Response, max: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => undefined); throw new HttpAuthError(`the token answer is larger than ${max} bytes`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The short `error` code of an OAuth2 error answer (RFC 6749 section 5.2), checked to be a plain code; never the description. */
const errorCode = (parsed: unknown): string | undefined => {
  const code = isObject(parsed) ? parsed["error"] : undefined;
  return typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : undefined;
};

/** A token source for one OAuth2 client. Concurrent callers share one token request. */
export function oauth2TokenSource(client: OAuth2Client, options: HttpAuthOptions): TokenSource {
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetch;
  const host = new URL(client.tokenUrl).host;
  let cached: Cached | undefined; let pending: Promise<Cached> | undefined;
  const request = async (form: URLSearchParams): Promise<Cached> => {
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    if (client.clientAuth === "basic" && client.clientSecret !== undefined) headers["authorization"] = `Basic ${basicCredentials(encodeURIComponent(client.clientId), encodeURIComponent(client.clientSecret))}`;
    else { form.set("client_id", client.clientId); if (client.clientSecret !== undefined) form.set("client_secret", client.clientSecret); }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? TOKEN_TIMEOUT_MS);
    try {
      let response: Response;
      try { response = await fetchImpl(client.tokenUrl, { method: "POST", headers, body: form.toString(), redirect: "manual", signal: controller.signal }); }
      catch { throw new HttpAuthError(controller.signal.aborted ? `the OAuth2 token server at ${host} did not answer in time` : `the OAuth2 token request to ${host} failed`); }
      if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") throw new HttpAuthError(`the OAuth2 token server at ${host} answered with a redirect, which is refused`);
      let parsed: unknown;
      try { parsed = JSON.parse(await readCappedText(response, TOKEN_REPLY_MAX_BYTES)); } catch (error) { if (error instanceof HttpAuthError) throw error; parsed = undefined; }
      if (!response.ok) { const code = errorCode(parsed); throw new HttpAuthError(`the OAuth2 token server at ${host} answered HTTP ${response.status}${code ? ` (${code})` : ""}`); }
      if (!isObject(parsed)) throw new HttpAuthError(`the OAuth2 token answer from ${host} is not JSON`);
      const accessToken = parsed["access_token"];
      if (typeof accessToken !== "string" || !accessToken || /[\s]/.test(accessToken) || accessToken.length > 16_384) throw new HttpAuthError(`the OAuth2 token answer from ${host} has no usable access_token`);
      const tokenType = parsed["token_type"];
      if (tokenType !== undefined && !(typeof tokenType === "string" && tokenType.toLowerCase() === "bearer")) throw new HttpAuthError(`the OAuth2 token from ${host} is not a bearer token`);
      const rawExpiry = parsed["expires_in"];
      const seconds = typeof rawExpiry === "number" ? rawExpiry : typeof rawExpiry === "string" && /^\d+$/.test(rawExpiry) ? Number(rawExpiry) : undefined;
      const lifetime = seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : TOKEN_DEFAULT_LIFETIME_MS;
      const margin = Math.min(TOKEN_REFRESH_MARGIN_MS, lifetime / 2);
      const refreshToken = parsed["refresh_token"];
      return { accessToken, expiresAt: now() + lifetime - margin, ...(typeof refreshToken === "string" && refreshToken && !/\s/.test(refreshToken) ? { refreshToken } : {}) };
    } finally { clearTimeout(timer); }
  };
  const grant = (): URLSearchParams => {
    const form = new URLSearchParams({ grant_type: client.grantType });
    if (client.grantType === "password") { form.set("username", client.username ?? ""); form.set("password", client.password ?? ""); }
    if (client.scopes?.length) form.set("scope", client.scopes.join(" "));
    if (client.audience) form.set("audience", client.audience);
    return form;
  };
  const fetchToken = async (previous: Cached | undefined): Promise<Cached> => {
    if (previous?.refreshToken) {
      try {
        const refreshed = await request(new URLSearchParams({ grant_type: "refresh_token", refresh_token: previous.refreshToken }));
        // A server may keep the same refresh token and leave it out of the answer.
        return refreshed.refreshToken ? refreshed : { ...refreshed, refreshToken: previous.refreshToken };
      } catch { /* an expired or revoked refresh token: fall back to the original grant */ }
    }
    return request(grant());
  };
  return {
    async token() {
      if (cached && now() < cached.expiresAt) return cached.accessToken;
      if (!pending) {
        const previous = cached;
        pending = fetchToken(previous).then(fresh => { cached = fresh; return fresh; }).finally(() => { pending = undefined; });
      }
      return (await pending).accessToken;
    },
    invalidate(stale) {
      // Several requests can fail with the same old token; only the first drop matters, later ones must not discard a new token.
      if (cached && (stale === undefined || cached.accessToken === stale)) cached = { ...cached, expiresAt: Number.NEGATIVE_INFINITY };
    },
  };
}

/** One token source per client and fetch function, so the senders and conversations of a run share one token. */
const shared = new WeakMap<typeof fetch, Map<string, TokenSource>>();

/** What an auth block resolves to for one run. */
export interface ResolvedHttpAuth {
  /** Headers with fixed values (basic, bearer, apiKey in a header). */
  headers: Record<string, string>;
  /** An apiKey sent in the query: [name, value]. */
  query?: [string, string];
  /** OAuth2: the token source; the caller sets `authorization: Bearer <token>` on each request. */
  tokens?: TokenSource;
  /** OAuth2: the token server host, for notices. */
  tokenHost?: string;
  /** Every secret value, for scrubbing error text. */
  secrets: string[];
}

/**
 * Reads the variables an auth block names. Throws HttpAuthError naming the first unset or unsafe variable (never its value), so a
 * run stops before anything is sent. Nothing is fetched here: an OAuth2 token is requested on the first `tokens.token()`.
 */
export function resolveHttpAuth(auth: HttpAuth, env: Readonly<Record<string, string | undefined>>, options: HttpAuthOptions): ResolvedHttpAuth {
  const read = (name: string, what: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new HttpAuthError(`${name} is not set (${what})`);
    if (/[\r\n]/.test(value)) throw new HttpAuthError(`${name} must not contain a line break`);
    return value;
  };
  if (auth.type === "basic") {
    const user = read(auth.usernameEnv, "the basic auth user name"), password = read(auth.passwordEnv, "the basic auth password");
    if (user.includes(":")) throw new HttpAuthError(`${auth.usernameEnv} must not contain a colon (basic auth)`);
    const encoded = basicCredentials(user, password);
    return { headers: { authorization: `Basic ${encoded}` }, secrets: [password, encoded] };
  }
  if (auth.type === "bearer") { const token = read(auth.tokenEnv, "the bearer token"); return { headers: { authorization: `Bearer ${token}` }, secrets: [token] }; }
  if (auth.type === "apiKey") {
    const value = read(auth.valueEnv, "the API key");
    return auth.query ? { headers: {}, query: [auth.query, value], secrets: [value, encodeURIComponent(value)] } : { headers: { [auth.header ?? API_KEY_DEFAULT_HEADER]: value }, secrets: [value] };
  }
  const rawUrl = auth.tokenUrlEnv ? read(auth.tokenUrlEnv, "the OAuth2 token URL") : auth.tokenUrl!;
  const problem = tokenUrlProblem(rawUrl, Boolean(auth.tokenUrlEnv));
  if (problem) throw new HttpAuthError(`${auth.tokenUrlEnv ?? "tokenUrl"} ${problem}`);
  const client: OAuth2Client = {
    grantType: auth.grantType, tokenUrl: new URL(rawUrl).href, clientId: read(auth.clientIdEnv, "the OAuth2 client id"),
    ...(auth.clientSecretEnv ? { clientSecret: read(auth.clientSecretEnv, "the OAuth2 client secret") } : {}),
    ...(auth.grantType === "password" ? { username: read(auth.usernameEnv!, "the OAuth2 user name"), password: read(auth.passwordEnv!, "the OAuth2 password") } : {}),
    ...(auth.scopes ? { scopes: auth.scopes } : {}), ...(auth.audience ? { audience: auth.audience } : {}), ...(auth.clientAuth ? { clientAuth: auth.clientAuth } : {}),
  };
  const id = createHash("sha256").update(JSON.stringify(client)).digest("hex");
  let byId = shared.get(options.fetch);
  if (!byId) { byId = new Map(); shared.set(options.fetch, byId); }
  let tokens = byId.get(id);
  if (!tokens) { tokens = oauth2TokenSource(client, options); byId.set(id, tokens); }
  const secrets = [client.clientSecret, client.password].filter((value): value is string => Boolean(value));
  if (auth.tokenUrlEnv) secrets.push(client.tokenUrl);
  return { headers: {}, tokens, tokenHost: new URL(client.tokenUrl).host, secrets };
}
