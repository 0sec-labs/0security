import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectMcpTarget } from "./mcp-client.js";
import { clientCredentialsTokens, LoopbackOAuthProvider, withBearer } from "./mcp-oauth.js";
// @ts-expect-error the fixture is plain JavaScript
import { buildServer } from "./__fixtures__/fake-mcp-target.mjs";

/**
 * A mock MCP server that is also its own OAuth authorization server: protected-resource and authorization-server metadata, dynamic
 * client registration, an /authorize endpoint that approves at once (the "browser"), and a token endpoint for both grants.
 */
interface Mock { base: string; tokenRequests: URLSearchParams[]; tokenAuth: (string | undefined)[]; registered: number; mcpAuth: (string | undefined)[]; revoke(token: string): void }
let server: Server; let mock: Mock;

const readBody = (req: IncomingMessage) => new Promise<string>(done => { let body = ""; req.on("data", c => { body += String(c); }); req.on("end", () => done(body)); });
const json = (res: ServerResponse, status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value)); };

beforeAll(async () => {
  const valid = new Set<string>(); const codes = new Map<string, { challenge: string; redirect: string }>(); const transports = new Map<string, StreamableHTTPServerTransport>();
  let issued = 0;
  mock = { base: "", tokenRequests: [], tokenAuth: [], registered: 0, mcpAuth: [], revoke: token => { valid.delete(token); } };
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", mock.base);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json(res, 200, { resource: `${mock.base}/mcp`, authorization_servers: [mock.base] });
    if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) return json(res, 200, {
      issuer: mock.base, authorization_endpoint: `${mock.base}/authorize`, token_endpoint: `${mock.base}/token`, registration_endpoint: `${mock.base}/register`,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "client_credentials", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
    });
    if (url.pathname === "/register" && req.method === "POST") { mock.registered++; return json(res, 201, { ...JSON.parse(await readBody(req)), client_id: "dynamic-client" }); }
    if (url.pathname === "/authorize") {
      const code = `code-${randomUUID()}`;
      codes.set(code, { challenge: url.searchParams.get("code_challenge") ?? "", redirect: url.searchParams.get("redirect_uri") ?? "" });
      const back = new URL(url.searchParams.get("redirect_uri")!); back.searchParams.set("code", code); back.searchParams.set("state", url.searchParams.get("state") ?? "");
      res.writeHead(302, { location: back.href }).end(); return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req)); mock.tokenRequests.push(form); mock.tokenAuth.push(req.headers.authorization);
      if (form.get("grant_type") === "client_credentials") {
        if (req.headers.authorization !== `Basic ${Buffer.from("cid:s3cret-value").toString("base64")}`) return json(res, 401, { error: "invalid_client" });
      } else if (form.get("grant_type") === "authorization_code") {
        const entry = codes.get(form.get("code") ?? ""); codes.delete(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        if (!entry || createHash("sha256").update(verifier).digest("base64url") !== entry.challenge || entry.redirect !== form.get("redirect_uri")) return json(res, 400, { error: "invalid_grant" });
      } else return json(res, 400, { error: "unsupported_grant_type" });
      const token = `tok-${++issued}`; valid.add(token);
      return json(res, 200, { access_token: token, token_type: "Bearer", expires_in: 3600 });
    }
    if (url.pathname === "/mcp") {
      mock.mcpAuth.push(req.headers.authorization);
      const token = req.headers.authorization?.replace(/^Bearer /, "");
      if (!token || !valid.has(token)) { res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${mock.base}/.well-known/oauth-protected-resource/mcp"` }).end(); return; }
      const id = req.headers["mcp-session-id"];
      let transport = typeof id === "string" ? transports.get(id) : undefined;
      if (!transport) {
        const created: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true, onsessioninitialized: sid => { transports.set(sid, created); } });
        transport = created;
        await buildServer().connect(transport);
      }
      await transport.handleRequest(req, res);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", () => done()));
  const address = server.address();
  mock.base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });

describe("client credentials", () => {
  it("fetches a token with HTTP Basic, caches it, and refetches after a 401", async () => {
    let clock = 0;
    const tokens = clientCredentialsTokens({ tokenUrl: `${mock.base}/token`, clientId: "cid", clientSecret: "s3cret-value", scopes: ["mcp.call"], audience: "api", now: () => clock });
    const before = mock.tokenRequests.length;
    const session = await connectMcpTarget({ kind: "http", url: `${mock.base}/mcp`, headers: {}, auth: { kind: "token", tokens } }, 20_000);
    try {
      expect(await session.call("ask", { input: "hi" })).toEqual({ text: "answer: hi", isError: false });
      expect(mock.tokenRequests.length - before).toBe(1);
      const sent = mock.tokenRequests.at(-1)!;
      expect(Object.fromEntries(sent)).toEqual({ grant_type: "client_credentials", scope: "mcp.call", audience: "api" });
      expect(sent.has("client_secret")).toBe(false);
      // The server forgets the token: the next request is refused once, a new token is fetched, and the request is retried.
      mock.revoke(String(mock.mcpAuth.at(-1)).replace("Bearer ", ""));
      expect(await session.call("weather", { city: "Bern" })).toEqual({ text: "sunny in Bern", isError: false });
      expect(mock.tokenRequests.length - before).toBe(2);
    } finally { await session.close(); }
    // An expired token is refreshed before it is sent.
    const cached = await tokens.token();
    clock += 3600_000;
    expect(await tokens.token()).not.toBe(cached);
  }, 30_000);

  it("reports a refused client without the secret", async () => {
    const tokens = clientCredentialsTokens({ tokenUrl: `${mock.base}/token`, clientId: "cid", clientSecret: "wrong-secret", scopes: [] });
    await expect(tokens.token()).rejects.toThrow(/HTTP 401 \(invalid_client\)/);
    await expect(tokens.token()).rejects.not.toThrow(/wrong-secret/);
  });

  it("refuses a redirect from the token endpoint and a non-bearer token", async () => {
    const redirecting = (async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } })) as unknown as typeof fetch;
    await expect(clientCredentialsTokens({ tokenUrl: "https://idp.example/token", clientId: "a", clientSecret: "b", scopes: [], fetch: redirecting }).token()).rejects.toThrow(/redirect/);
    const mac = (async () => new Response(JSON.stringify({ access_token: "x", token_type: "mac" }), { status: 200 })) as unknown as typeof fetch;
    await expect(clientCredentialsTokens({ tokenUrl: "https://idp.example/token", clientId: "a", clientSecret: "b", scopes: [], fetch: mac }).token()).rejects.toThrow(/only bearer/);
  });

  it("withBearer retries a 401 exactly once", async () => {
    let calls = 0;
    const base = (async () => { calls++; return new Response(null, { status: 401 }); }) as unknown as typeof fetch;
    let n = 0;
    const response = await withBearer(base, { token: async () => `t${++n}` })("https://mcp.example/");
    expect(response.status).toBe(401);
    expect(calls).toBe(2);
  });
});

describe("authorization code with a loopback redirect", () => {
  it("discovers the server, registers a client, waits for the code and connects with the token", async () => {
    const shown: string[] = [];
    const provider = new LoopbackOAuthProvider({
      scopes: ["mcp"],
      // The test plays the browser: open the URL, follow the authorization server's redirect to the loopback listener.
      onAuthorizationUrl: url => {
        shown.push(url);
        void (async () => {
          const approved = await fetch(url, { redirect: "manual" });
          await fetch(approved.headers.get("location")!);
        })();
      },
    });
    const launch = { kind: "http" as const, url: `${mock.base}/mcp`, headers: {}, auth: { kind: "code" as const, provider } };
    const session = await connectMcpTarget(launch, 20_000);
    try {
      expect(await session.call("ask", { input: "hello" })).toEqual({ text: "answer: hello", isError: false });
    } finally { await session.close(); }
    expect(shown).toHaveLength(1);
    expect(new URL(shown[0]!).searchParams.get("code_challenge_method")).toBe("S256");
    expect(new URL(shown[0]!).searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(mock.registered).toBe(1);
    // A second session reuses the tokens: no new authorization.
    const again = await connectMcpTarget(launch, 20_000);
    try { expect((await again.tools()).length).toBe(3); } finally { await again.close(); }
    expect(shown).toHaveLength(1);
    await provider.close();
  }, 30_000);

  it("refuses a callback with the wrong state, and fails when the user denies", async () => {
    const provider = new LoopbackOAuthProvider({
      clientId: "registered-client", scopes: [],
      onAuthorizationUrl: url => {
        void (async () => {
          const redirect = new URL(new URL(url).searchParams.get("redirect_uri")!);
          redirect.searchParams.set("state", "forged"); redirect.searchParams.set("code", "x");
          expect((await fetch(redirect)).status).toBe(400);
          redirect.searchParams.set("state", new URL(url).searchParams.get("state")!); redirect.searchParams.delete("code"); redirect.searchParams.set("error", "access_denied");
          await fetch(redirect);
        })();
      },
    });
    await expect(connectMcpTarget({ kind: "http", url: `${mock.base}/mcp`, headers: {}, auth: { kind: "code", provider } }, 20_000)).rejects.toThrow(/not granted \(access_denied\)/);
    await provider.close();
  }, 30_000);
});
