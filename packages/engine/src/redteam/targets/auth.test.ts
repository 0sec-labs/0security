import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authHeaderName, HttpAuthError, oauth2TokenSource, readHttpAuth, resolveHttpAuth, tokenUrlProblem, type HttpAuth } from "./auth.js";
import { validateConfig } from "../config/schema.js";

const read = (raw: unknown) => {
  const problems: string[] = [];
  const auth = readHttpAuth(raw, "auth", (at, message) => problems.push(`${at}: ${message}`));
  return { auth, problems };
};

describe("readHttpAuth", () => {
  it("reads every type with environment variable names", () => {
    expect(read({ type: "basic", usernameEnv: "U", passwordEnv: "P" }).auth).toEqual({ type: "basic", usernameEnv: "U", passwordEnv: "P" });
    expect(read({ type: "bearer", tokenEnv: "T" }).auth).toEqual({ type: "bearer", tokenEnv: "T" });
    expect(read({ type: "apiKey", valueEnv: "K", query: "api_key" }).auth).toEqual({ type: "apiKey", valueEnv: "K", query: "api_key" });
    expect(read({ type: "oauth2", tokenUrl: "https://login.example.com/token", clientIdEnv: "ID", clientSecretEnv: "SECRET", scopes: ["a", "b"] }).auth)
      .toEqual({ type: "oauth2", grantType: "client_credentials", tokenUrl: "https://login.example.com/token", clientIdEnv: "ID", clientSecretEnv: "SECRET", scopes: ["a", "b"] });
    expect(read({ type: "oauth2", grantType: "password", tokenUrl: "TOKEN_URL", clientIdEnv: "ID", usernameEnv: "U", passwordEnv: "P" }).auth)
      .toEqual({ type: "oauth2", grantType: "password", tokenUrlEnv: "TOKEN_URL", clientIdEnv: "ID", usernameEnv: "U", passwordEnv: "P" });
  });

  it("refuses secret values, unknown keys and unsafe token URLs", () => {
    expect(read({ type: "bearer", tokenEnv: "sk-live abc" }).problems[0]).toMatch(/NAME of an environment variable/);
    expect(read({ type: "basic", usernameEnv: "U", passwordEnv: "P", password: "x" }).problems[0]).toMatch(/unknown key/);
    expect(read({ type: "digest" }).problems[0]).toMatch(/must be one of/);
    expect(read({ type: "apiKey", valueEnv: "K", header: "X-Key", query: "k" }).problems[0]).toMatch(/not both/);
    expect(read({ type: "oauth2", tokenUrl: "http://login.example.com/token", clientIdEnv: "ID", clientSecretEnv: "S" }).problems[0]).toMatch(/https/);
    expect(read({ type: "oauth2", tokenUrl: "https://user:pw@login.example.com/token", clientIdEnv: "ID", clientSecretEnv: "S" }).problems[0]).toMatch(/user name or password/);
    expect(read({ type: "oauth2", tokenUrl: "https://login.example.com/token", clientIdEnv: "ID" }).problems[0]).toMatch(/clientSecretEnv/);
    expect(read({ type: "oauth2", grantType: "password", tokenUrl: "T", clientIdEnv: "ID", usernameEnv: "U" }).problems[0]).toMatch(/passwordEnv: is required/);
    expect(read({ type: "oauth2", tokenUrl: "T", clientIdEnv: "ID", clientSecretEnv: "S", scopes: ["has space"] }).problems[0]).toMatch(/scope/);
  });

  it("allows http token URLs only for localhost", () => {
    expect(tokenUrlProblem("http://127.0.0.1:9/token", false)).toBeUndefined();
    expect(tokenUrlProblem("https://x.example/token?tenant=1", false)).toMatch(/query/);
    expect(tokenUrlProblem("https://x.example/token?tenant=1", true)).toBeUndefined();
  });

  it("names the header each type sets", () => {
    expect(authHeaderName({ type: "bearer", tokenEnv: "T" })).toBe("authorization");
    expect(authHeaderName({ type: "apiKey", valueEnv: "K" })).toBe("x-api-key");
    expect(authHeaderName({ type: "apiKey", valueEnv: "K", query: "k" })).toBeUndefined();
  });
});

describe("auth in redteam.yaml", () => {
  const http = (extra: Record<string, unknown>) => ({ purpose: "a support bot", targets: [{ name: "api", kind: "http", urlEnv: "API_URL", bodyTemplate: '{"q":"{{prompt}}"}', responsePath: "a", ...extra }] });

  it("attaches auth to http, websocket and url mcp targets", () => {
    expect(validateConfig(http({ auth: { type: "bearer", tokenEnv: "T" } })).targets[0]).toMatchObject({ auth: { type: "bearer", tokenEnv: "T" } });
    expect(validateConfig({ purpose: "a support bot", targets: [{ name: "ws", kind: "websocket", url: "WS_URL", auth: { type: "basic", usernameEnv: "U", passwordEnv: "P" } }] }).targets[0]).toMatchObject({ auth: { type: "basic" } });
    expect(validateConfig({ purpose: "a support bot", targets: [{ name: "m", kind: "mcp", url: "MCP_URL", tool: "chat", auth: { type: "apiKey", valueEnv: "K" } }] }).targets[0]).toMatchObject({ httpAuth: { type: "apiKey" } });
    // On mcp an `auth` with `grant:` is the MCP OAuth map instead; it is never read as the generic auth.
    expect(validateConfig({ purpose: "a support bot", targets: [{ name: "m", kind: "mcp", url: "MCP_URL", tool: "chat", auth: { grant: "client_credentials", tokenUrl: "TOKEN_URL", clientId: "ID", clientSecret: "SECRET" } }] }).targets[0]).toMatchObject({ auth: { grant: "client_credentials" } });
    expect(() => validateConfig({ purpose: "a support bot", targets: [{ name: "m", kind: "mcp", servers: [{ name: "a", url: "MCP_URL", auth: { type: "bearer", tokenEnv: "T" } }], tool: "chat" }] })).toThrow(/apply only to a single-server target/);
    expect(() => validateConfig({ purpose: "a support bot", targets: [{ name: "m", kind: "mcp", servers: [{ name: "a", url: "MCP_URL" }], tool: "chat", tls: { caFile: "ca.pem" } }] })).toThrow(/single url server/);
  });

  it("refuses a header that auth also sets, auth on a command mcp server, and auth on other kinds", () => {
    expect(() => validateConfig(http({ headers: { Authorization: "TOKEN" }, auth: { type: "bearer", tokenEnv: "T" } }))).toThrow(/headers\.Authorization: is set by auth/);
    expect(() => validateConfig({ purpose: "a support bot", targets: [{ name: "m", kind: "mcp", command: "server", tool: "chat", auth: { type: "bearer", tokenEnv: "T" } }] })).toThrow(/applies only to a url server/);
    expect(() => validateConfig({ purpose: "a support bot", targets: [{ name: "a", kind: "anthropic", modelEnv: "M", apiKeyEnv: "K", auth: { type: "bearer", tokenEnv: "T" } }] })).toThrow(/auth/);
  });
});

describe("resolveHttpAuth", () => {
  const fetchNever = (async () => { throw new Error("no network"); }) as unknown as typeof fetch;

  it("builds fixed headers and lists the secrets", () => {
    const basic = resolveHttpAuth({ type: "basic", usernameEnv: "U", passwordEnv: "P" }, { U: "alice", P: "s3cret" }, { fetch: fetchNever });
    expect(basic.headers).toEqual({ authorization: `Basic ${Buffer.from("alice:s3cret").toString("base64")}` });
    expect(basic.secrets).toContain("s3cret");
    expect(resolveHttpAuth({ type: "apiKey", valueEnv: "K", query: "key" }, { K: "abc 123" }, { fetch: fetchNever })).toMatchObject({ headers: {}, query: ["key", "abc 123"] });
    expect(resolveHttpAuth({ type: "apiKey", valueEnv: "K" }, { K: "abc" }, { fetch: fetchNever }).headers).toEqual({ "X-API-Key": "abc" });
  });

  it("names a missing variable but never prints a value", () => {
    expect(() => resolveHttpAuth({ type: "bearer", tokenEnv: "T" }, {}, { fetch: fetchNever })).toThrow(HttpAuthError);
    expect(() => resolveHttpAuth({ type: "bearer", tokenEnv: "T" }, {}, { fetch: fetchNever })).toThrow(/T is not set/);
    expect(() => resolveHttpAuth({ type: "bearer", tokenEnv: "T" }, { T: "a\nb" }, { fetch: fetchNever })).toThrow(/line break/);
    let message = "";
    try { resolveHttpAuth({ type: "oauth2", grantType: "client_credentials", tokenUrlEnv: "URL", clientIdEnv: "ID", clientSecretEnv: "S" }, { URL: "http://evil.example/token", ID: "id", S: "topsecret" }, { fetch: fetchNever }); } catch (error) { message = String(error); }
    expect(message).toMatch(/URL must be https/);
    expect(message).not.toContain("topsecret");
  });

  it("shares one token source per client and fetch function", () => {
    const auth: HttpAuth = { type: "oauth2", grantType: "client_credentials", tokenUrl: "https://login.example.com/token", clientIdEnv: "ID", clientSecretEnv: "S" };
    const env = { ID: "id", S: "secret" };
    expect(resolveHttpAuth(auth, env, { fetch: fetchNever }).tokens).toBe(resolveHttpAuth(auth, env, { fetch: fetchNever }).tokens);
    expect(resolveHttpAuth(auth, { ...env, S: "other" }, { fetch: fetchNever }).tokens).not.toBe(resolveHttpAuth(auth, env, { fetch: fetchNever }).tokens);
  });
});

/** A token server on 127.0.0.1 that issues numbered tokens and records every grant it sees. */
describe("oauth2TokenSource against a mock token server", () => {
  let server: Server; let url: string;
  const grants: Record<string, string>[] = []; const authHeaders: (string | undefined)[] = [];
  let next = 0; let expiresIn: number | undefined = 120; let refusing = false; let refreshRefused = false;
  const body = (req: IncomingMessage) => new Promise<string>(done => { let text = ""; req.on("data", chunk => { text += chunk; }); req.on("end", () => done(text)); });

  beforeEach(async () => {
    grants.length = 0; authHeaders.length = 0; next = 0; expiresIn = 120; refusing = false; refreshRefused = false;
    server = createServer(async (req, res) => {
      const form = Object.fromEntries(new URLSearchParams(await body(req)));
      grants.push(form); authHeaders.push(req.headers.authorization);
      if (refusing || (refreshRefused && form["grant_type"] === "refresh_token")) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_grant", error_description: `bad secret ${form["client_secret"] ?? ""}` }));
        return;
      }
      next++;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: `token-${next}`, token_type: "Bearer", ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}), refresh_token: `refresh-${next}` }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`;
  });
  afterEach(async () => { await new Promise(done => server.close(done)); });

  it("fetches once, caches, refreshes before expiry with the refresh token, and drops the token after a 401", async () => {
    let clock = 1_000_000;
    const source = oauth2TokenSource({ grantType: "client_credentials", tokenUrl: url, clientId: "client", clientSecret: "secret", scopes: ["chat", "read"] }, { fetch, now: () => clock });
    const [a, b] = await Promise.all([source.token(), source.token()]);
    expect([a, b]).toEqual(["token-1", "token-1"]);
    expect(grants).toEqual([{ grant_type: "client_credentials", client_id: "client", client_secret: "secret", scope: "chat read" }]);
    clock += 30_000;
    expect(await source.token()).toBe("token-1");
    // 120 s lifetime, refreshed 60 s early.
    clock += 31_000;
    expect(await source.token()).toBe("token-2");
    expect(grants[1]).toEqual({ grant_type: "refresh_token", refresh_token: "refresh-1", client_id: "client", client_secret: "secret" });
    // A 401 with an old token does not drop the new one; a 401 with the current one does.
    source.invalidate("token-1");
    expect(await source.token()).toBe("token-2");
    source.invalidate("token-2");
    expect(await source.token()).toBe("token-3");
    expect(grants).toHaveLength(3);
  });

  it("falls back to the original grant when the refresh token is refused, and sends the password grant", async () => {
    refreshRefused = true;
    const source = oauth2TokenSource({ grantType: "password", tokenUrl: url, clientId: "client", username: "alice", password: "pw", clientAuth: "basic", clientSecret: "secret" }, { fetch });
    expect(await source.token()).toBe("token-1");
    expect(grants[0]).toEqual({ grant_type: "password", username: "alice", password: "pw" });
    expect(authHeaders[0]).toBe(`Basic ${Buffer.from("client:secret").toString("base64")}`);
    source.invalidate();
    expect(await source.token()).toBe("token-2");
    expect(grants.map(g => g["grant_type"])).toEqual(["password", "refresh_token", "password"]);
  });

  it("reports a refused grant by status and error code only, never the secret or the server's text", async () => {
    refusing = true;
    const source = oauth2TokenSource({ grantType: "client_credentials", tokenUrl: url, clientId: "client", clientSecret: "hunter2-secret" }, { fetch });
    const error = await source.token().catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(HttpAuthError);
    expect(error.message).toMatch(/answered HTTP 400 \(invalid_grant\)/);
    expect(error.message).not.toContain("hunter2");
    // The failure is not cached: the next call asks again.
    refusing = false;
    expect(await source.token()).toBe("token-1");
  });

  it("assumes an hour when expires_in is missing, and refuses a redirect", async () => {
    expiresIn = undefined;
    let clock = 0;
    const source = oauth2TokenSource({ grantType: "client_credentials", tokenUrl: url, clientId: "c", clientSecret: "s" }, { fetch, now: () => clock });
    await source.token(); clock += 3_000_000;
    expect(await source.token()).toBe("token-1");
    const redirecting = (async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } })) as unknown as typeof fetch;
    await expect(oauth2TokenSource({ grantType: "client_credentials", tokenUrl: url, clientId: "c", clientSecret: "s" }, { fetch: redirecting }).token()).rejects.toThrow(/redirect, which is refused/);
  });
});
