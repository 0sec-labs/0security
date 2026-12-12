/**
 * OAuth for url servers of an `mcp` target. Tokens live in memory only, for one process; nothing is written to disk.
 *
 * - client_credentials: `clientCredentialsTokens` posts the client id and secret (HTTP Basic, RFC 6749 section 2.3.1) to the token URL
 *   the target names and caches the access token until shortly before it expires. `withBearer` puts it on every MCP request and, on a
 *   401, fetches a new one and retries that request once.
 * - authorization_code (opt-in, interactive): `LoopbackOAuthProvider` is the MCP SDK's OAuthClientProvider. The SDK discovers the
 *   authorization server from the MCP server (RFC 9728 / RFC 8414), registers a client when no client id is given, and builds the PKCE
 *   authorization URL; this class hands that URL to the caller to print, and waits for the code on a one-shot listener bound to
 *   127.0.0.1. It never opens a browser by itself.
 *
 * Outbound: only the token URL the target names, or the authorization server the MCP server points to (both part of the user's own
 * target; see the `redteam-mcp-target` entry in scripts/egress-inventory.json). Redirects are refused.
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

const TOKEN_BODY_MAX = 64 * 1024;
const EXPIRY_MARGIN_MS = 60_000;
const DEFAULT_LIFETIME_MS = 5 * 60_000;
export const AUTHORIZATION_WAIT_MS = 5 * 60_000;

export interface TokenSource {
  /** A valid access token; `fresh` drops the cached one first (after the server refused it). */
  token(fresh?: boolean): Promise<string>;
}
export interface ClientCredentialsOptions {
  tokenUrl: string; clientId: string; clientSecret: string; scopes: readonly string[]; audience?: string;
  fetch?: typeof fetch; timeoutMs?: number; now?: () => number;
}

/** A cached client-credentials token source. Concurrent callers share one token request. */
export function clientCredentialsTokens(options: ClientCredentialsOptions): TokenSource {
  const fetchImpl = options.fetch ?? fetch; const now = options.now ?? Date.now;
  let cached: { value: string; until: number } | undefined; let pending: Promise<string> | undefined;
  const request = async (): Promise<string> => {
    const body = new URLSearchParams({ grant_type: "client_credentials" });
    if (options.scopes.length) body.set("scope", options.scopes.join(" "));
    if (options.audience) body.set("audience", options.audience);
    const basic = Buffer.from(`${encodeURIComponent(options.clientId)}:${encodeURIComponent(options.clientSecret)}`).toString("base64");
    const response = await fetchImpl(options.tokenUrl, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", authorization: `Basic ${basic}` }, body: body.toString(),
    });
    if (response.status >= 300 && response.status < 400) throw new Error("the token endpoint answered with a redirect, which is refused");
    const text = (await response.text()).slice(0, TOKEN_BODY_MAX);
    if (!response.ok) throw new Error(`the token endpoint answered HTTP ${response.status}${oauthError(text)}`);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new Error("the token endpoint did not answer with JSON"); }
    const record = typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : {};
    const value = record["access_token"];
    if (typeof value !== "string" || !value || /[\r\n]/.test(value)) throw new Error("the token endpoint answered without a usable access_token");
    const type = record["token_type"];
    if (typeof type === "string" && type.toLowerCase() !== "bearer") throw new Error(`the token endpoint gave a ${type.slice(0, 20)} token; only bearer tokens are supported`);
    const expiresIn = record["expires_in"];
    const lifetime = typeof expiresIn === "number" && expiresIn > 0 ? expiresIn * 1000 : DEFAULT_LIFETIME_MS;
    cached = { value, until: now() + Math.max(lifetime - EXPIRY_MARGIN_MS, lifetime / 2) };
    return value;
  };
  return {
    token(fresh = false) {
      if (fresh) cached = undefined;
      if (cached && now() < cached.until) return Promise.resolve(cached.value);
      pending ??= request().finally(() => { pending = undefined; });
      return pending;
    },
  };
}

/** The `error` / `error_description` of an OAuth error body, clipped, or "". Never echoes the request. */
function oauthError(text: string): string {
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    const code = typeof body["error"] === "string" ? body["error"].slice(0, 60) : "";
    return code ? ` (${code.replace(/[^\w.-]/g, "")})` : "";
  } catch { return ""; }
}

/** Wraps fetch so each request carries the bearer token; a 401 gets one retry with a new token. */
export function withBearer(base: typeof fetch, tokens: TokenSource): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const send = async (fresh: boolean) => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${await tokens.token(fresh)}`);
      return base(input, { ...init, headers });
    };
    const first = await send(false);
    if (first.status !== 401) return first;
    await first.body?.cancel().catch(() => undefined);
    return send(true);
  }) as typeof fetch;
}

export interface LoopbackOAuthOptions {
  clientId?: string; clientSecret?: string; scopes: readonly string[];
  /** Fixed loopback port; default any free port (the port is then kept for the life of the provider). */
  port?: number;
  /** Receives the authorization URL the user must open. */
  onAuthorizationUrl: (url: string) => void;
  /** How long to wait for the user. Default 5 minutes. */
  waitMs?: number;
}

const LOOPBACK_AUTH_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PAGE = (message: string) => `<!doctype html><meta charset="utf-8"><title>0security</title><p>${message}</p>`;

/**
 * The authorization-code client for one MCP server: in-memory tokens, client registration and PKCE verifier, plus the loopback
 * listener the authorization server redirects back to. `serialize` keeps concurrent sessions from starting two authorizations.
 */
export class LoopbackOAuthProvider implements OAuthClientProvider {
  private saved?: OAuthTokens; private client?: OAuthClientInformationMixed; private verifier?: string; private expectedState?: string;
  private server?: Server; private port: number; private waiting?: Promise<string>; private chain: Promise<unknown> = Promise.resolve();
  /** True once the SDK asked the user to authorize and the code has not been used yet. */
  awaitingCode = false;

  constructor(private readonly options: LoopbackOAuthOptions) { this.port = options.port ?? 0; }

  get redirectUrl(): string { return `http://127.0.0.1:${this.port}/callback`; }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "0security red team", redirect_uris: [this.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      token_endpoint_auth_method: this.options.clientSecret ? "client_secret_basic" : "none", ...(this.options.scopes.length ? { scope: this.options.scopes.join(" ") } : {}),
    };
  }
  state(): string { this.expectedState = randomBytes(16).toString("hex"); return this.expectedState; }
  clientInformation(): OAuthClientInformationMixed | undefined {
    if (this.options.clientId) return { client_id: this.options.clientId, ...(this.options.clientSecret ? { client_secret: this.options.clientSecret } : {}) };
    return this.client;
  }
  saveClientInformation(info: OAuthClientInformationMixed): void { this.client = info; }
  tokens(): OAuthTokens | undefined { return this.saved; }
  saveTokens(tokens: OAuthTokens): void { this.saved = tokens; }
  saveCodeVerifier(verifier: string): void { this.verifier = verifier; }
  codeVerifier(): string { if (!this.verifier) throw new Error("no PKCE verifier was saved"); return this.verifier; }
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all" || scope === "tokens") this.saved = undefined;
    if (scope === "all" || scope === "client") this.client = undefined;
    if (scope === "all" || scope === "verifier") this.verifier = undefined;
  }
  async redirectToAuthorization(url: URL): Promise<void> {
    if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_AUTH_HOSTS.has(url.hostname))) throw new Error("the authorization URL must be https (http only for localhost)");
    this.awaitingCode = true;
    this.waiting = this.listenForCode();
    this.waiting.catch(() => undefined);
    this.options.onAuthorizationUrl(url.href);
  }

  /** Binds the loopback listener (before the SDK reads redirectUrl), so a free port is known. */
  async listen(): Promise<void> {
    if (this.server) return;
    const server = createServer();
    await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(this.port, "127.0.0.1", () => { server.off("error", fail); done(); }); });
    const address = server.address();
    if (address && typeof address === "object") this.port = address.port;
    this.server = server;
  }

  /** The code the authorization server sent to the loopback listener. Rejects on a denial, a state mismatch or the wait limit. */
  waitForCode(): Promise<string> {
    if (!this.waiting) return Promise.reject(new Error("no authorization is in progress"));
    return this.waiting.finally(() => { this.awaitingCode = false; this.waiting = undefined; });
  }

  private async listenForCode(): Promise<string> {
    await this.listen();
    const server = this.server!;
    return new Promise<string>((done, fail) => {
      const finish = (error: Error | undefined, code?: string) => { clearTimeout(timer); server.removeAllListeners("request"); void this.close(); if (error) fail(error); else done(code!); };
      const timer = setTimeout(() => finish(new Error(`nobody completed the authorization within ${Math.round((this.options.waitMs ?? AUTHORIZATION_WAIT_MS) / 1000)} seconds`)), this.options.waitMs ?? AUTHORIZATION_WAIT_MS);
      timer.unref();
      server.on("request", (req, res) => {
        const url = new URL(req.url ?? "/", this.redirectUrl);
        if (req.method !== "GET" || url.pathname !== "/callback") { res.writeHead(404).end(); return; }
        const state = url.searchParams.get("state"); const code = url.searchParams.get("code"); const error = url.searchParams.get("error");
        if (!this.expectedState || state !== this.expectedState) { res.writeHead(400, { "content-type": "text/html" }).end(PAGE("This authorization does not belong to the running test.")); return; }
        if (error || !code) {
          res.writeHead(400, { "content-type": "text/html" }).end(PAGE("Authorization was not granted. You can close this tab."));
          finish(new Error(`authorization was not granted${error ? ` (${error.replace(/[^\w.-]/g, "").slice(0, 60)})` : ""}`));
          return;
        }
        res.writeHead(200, { "content-type": "text/html" }).end(PAGE("Authorized. You can close this tab and return to the terminal."));
        finish(undefined, code);
      });
    });
  }

  /** Runs `task` after every earlier one of this provider finished, so only one authorization is ever in progress. */
  serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    const server = this.server; this.server = undefined;
    if (server) await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
  }
}
