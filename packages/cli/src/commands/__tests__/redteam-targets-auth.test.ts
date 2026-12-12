import { describe, expect, it } from "vitest";
import type { HttpTarget, McpTarget, WebSocketTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget } from "../redteam-conversation.js";
import { resolveMcp } from "../redteam-targets-mcp.js";
import { authorizedFetch } from "../redteam-targets-auth.js";
import type { WebSocketFactory, WebSocketLike } from "../redteam-targets-websocket.js";

const TOKEN_URL = "https://login.example.com/oauth/token";
const API_URL = "https://api.example.com/chat";

/** A fake network: a token endpoint that numbers its tokens, and an API that accepts only the newest token. */
function network(options: { tokenStatus?: number } = {}) {
  const calls: { url: string; headers: Headers; body: string }[] = [];
  let issued = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input); const headers = new Headers(init?.headers); const body = typeof init?.body === "string" ? init.body : String(init?.body ?? "");
    calls.push({ url, headers, body });
    if (url === TOKEN_URL) {
      if (options.tokenStatus) return new Response(JSON.stringify({ error: "invalid_client", error_description: "client secret cs-very-secret is wrong" }), { status: options.tokenStatus });
      issued++;
      return Response.json({ access_token: `tok-${issued}`, token_type: "bearer", expires_in: 3600 });
    }
    if (headers.get("authorization") !== `Bearer tok-${issued}`) return new Response("unauthorized", { status: 401 });
    return Response.json({ answer: `ok with ${headers.get("authorization")}` });
  }) as typeof fetch;
  return { fetchImpl, calls, revoke: () => { issued++; } };
}

const oauthEnv = { API_URL, CLIENT_ID: "client-1", CLIENT_SECRET: "cs-very-secret" };
const httpTarget = (over: Partial<HttpTarget> = {}): HttpTarget => ({
  kind: "http", name: "api", urlEnv: "API_URL", method: "POST", headers: {}, bodyTemplate: '{"q":"{{prompt}}"}', responsePath: "answer", timeoutSeconds: 5,
  auth: { type: "oauth2", grantType: "client_credentials", tokenUrl: TOKEN_URL, clientIdEnv: "CLIENT_ID", clientSecretEnv: "CLIENT_SECRET", scopes: ["chat"] }, ...over,
});

describe("http target auth", () => {
  it("fetches an OAuth2 token once, sends it as a bearer header, and after a 401 refreshes and retries once", async () => {
    const net = network();
    const send = buildTargetSender(httpTarget(), oauthEnv, { fetch: net.fetchImpl });
    expect(await send("hi", 5000)).toMatchObject({ ok: true, reply: "ok with Bearer tok-1" });
    expect(await send("again", 5000)).toMatchObject({ ok: true, reply: "ok with Bearer tok-1" });
    expect(net.calls.filter(call => call.url === TOKEN_URL)).toHaveLength(1);
    const grant = new URLSearchParams(net.calls[0]!.body);
    expect(Object.fromEntries(grant)).toEqual({ grant_type: "client_credentials", client_id: "client-1", client_secret: "cs-very-secret", scope: "chat" });
    // The server revokes the token mid-run: the next send gets a 401, a new token, and succeeds.
    net.revoke();
    expect(await send("after revoke", 5000)).toMatchObject({ ok: true, reply: "ok with Bearer tok-3" });
    expect(net.calls.filter(call => call.url === TOKEN_URL)).toHaveLength(2);
  });

  it("shares the token with multi-turn conversations of the same run", async () => {
    const net = network();
    buildTargetSender(httpTarget(), oauthEnv, { fetch: net.fetchImpl });
    await buildTargetSender(httpTarget(), oauthEnv, { fetch: net.fetchImpl })("x", 5000);
    const conversation = buildConversationTarget(httpTarget({ bodyTemplate: '{"messages": {{messages}}}' }), { env: oauthEnv, fetch: net.fetchImpl, cwd: "." });
    await conversation.transport({ messages: [{ role: "user", content: "hi" }], message: "hi", sessionId: "s", turn: 1 } as never);
    expect(net.calls.filter(call => call.url === TOKEN_URL)).toHaveLength(1);
  });

  it("reports a refused token request without the secret or the server's text", async () => {
    const net = network({ tokenStatus: 401 });
    const answer = await buildTargetSender(httpTarget(), { ...oauthEnv, CLIENT_SECRET: "cs-other-secret" }, { fetch: net.fetchImpl })("hi", 5000);
    expect(answer.ok).toBe(false);
    const error = (answer as { error: string }).error;
    expect(error).toMatch(/token server at login\.example\.com answered HTTP 401 \(invalid_client\)/);
    expect(error).not.toMatch(/secret/);
    expect(net.calls.some(call => call.url === API_URL)).toBe(false);
  });

  it("sends basic auth and an API key in the query, and stops before sending when a variable is unset", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => { seen.push({ url: String(input), headers: new Headers(init?.headers) }); return Response.json({ answer: "fine" }); }) as typeof fetch;
    await buildTargetSender(httpTarget({ auth: { type: "basic", usernameEnv: "U", passwordEnv: "P" } }), { API_URL, U: "alice", P: "pw" }, { fetch: fetchImpl })("x", 5000);
    expect(seen[0]!.headers.get("authorization")).toBe(`Basic ${Buffer.from("alice:pw").toString("base64")}`);
    await buildTargetSender(httpTarget({ auth: { type: "apiKey", valueEnv: "KEY", query: "key" } }), { API_URL, KEY: "k-123" }, { fetch: fetchImpl })("x", 5000);
    expect(new URL(seen[1]!.url).searchParams.get("key")).toBe("k-123");
    expect(() => buildTargetSender(httpTarget({ auth: { type: "bearer", tokenEnv: "TOKEN" } }), { API_URL }, { fetch: fetchImpl })).toThrow(/targets: api: auth: TOKEN is not set/);
  });

  it("scrubs a static credential from error text", async () => {
    const fetchImpl = (async () => { throw new Error("socket closed while sending Bearer static-token-abc"); }) as unknown as typeof fetch;
    const answer = await buildTargetSender(httpTarget({ auth: { type: "bearer", tokenEnv: "TOKEN" } }), { API_URL, TOKEN: "static-token-abc" }, { fetch: fetchImpl })("x", 5000);
    expect((answer as { error: string }).error).not.toContain("static-token-abc");
  });
});

describe("websocket target auth", () => {
  /** A fake socket that opens only with the newest token and echoes the frame. */
  function sockets(accepted: () => string) {
    const handshakes: Record<string, string>[] = [];
    const factory: WebSocketFactory = (url, headers) => {
      handshakes.push({ url, ...headers });
      const socket: WebSocketLike = { binaryType: "", onopen: null, onmessage: null, onerror: null, onclose: null, close() { /* closed */ }, send(data) { queueMicrotask(() => socket.onmessage?.({ data: `echo ${data}` })); } };
      queueMicrotask(() => { if (headers["authorization"] === accepted()) socket.onopen?.({}); else socket.onerror?.({}); });
      return socket;
    };
    return { factory, handshakes };
  }
  const wsTarget = (over: Partial<WebSocketTarget> = {}): WebSocketTarget => ({ kind: "websocket", name: "ws", urlEnv: "WS_URL", headers: {}, messageTemplate: "{{prompt}}", timeoutSeconds: 5, ...over });

  it("puts the OAuth2 token on the handshake and retries a refused handshake once with a new token", async () => {
    const net = network();
    let current = "Bearer tok-1";
    const ws = sockets(() => current);
    const target = wsTarget({ auth: { type: "oauth2", grantType: "client_credentials", tokenUrl: TOKEN_URL, clientIdEnv: "CLIENT_ID", clientSecretEnv: "CLIENT_SECRET" } });
    const send = buildTargetSender(target, { ...oauthEnv, WS_URL: "wss://chat.example.com/ws" }, { fetch: net.fetchImpl, webSocket: ws.factory });
    expect(await send("hi", 5000)).toEqual({ ok: true, reply: "echo hi" });
    current = "Bearer tok-2";
    expect(await send("hi", 5000)).toEqual({ ok: true, reply: "echo hi" });
    expect(ws.handshakes.map(h => h["authorization"])).toEqual(["Bearer tok-1", "Bearer tok-1", "Bearer tok-2"]);
  });

  it("sends an API key header and a query key on the handshake", async () => {
    const ws = sockets(() => "");
    const target = wsTarget({ auth: { type: "apiKey", valueEnv: "KEY", query: "token" } });
    await buildTargetSender(target, { WS_URL: "wss://chat.example.com/ws", KEY: "abc" }, { fetch: network().fetchImpl, webSocket: (url, headers) => ws.factory(url, { ...headers, authorization: "" }) })("x", 5000);
    expect(new URL(ws.handshakes[0]!["url"]!).searchParams.get("token")).toBe("abc");
  });
});

describe("mcp target auth", () => {
  const mcpTarget = (over: Partial<McpTarget> = {}): McpTarget => ({ kind: "mcp", name: "m", urlEnv: "MCP_URL", headers: {}, tool: "chat", argument: "input", arguments: {}, env: [], timeoutSeconds: 5, ...over });

  it("adds fixed auth headers and wraps fetch for OAuth2", async () => {
    const basic = resolveMcp(mcpTarget({ httpAuth: { type: "bearer", tokenEnv: "T" } }), { MCP_URL: "https://mcp.example.com/mcp", T: "tkn-1234" });
    expect(basic.servers[0]!.launch).toMatchObject({ kind: "http", headers: { authorization: "Bearer tkn-1234" } });
    expect(basic.secrets).toContain("tkn-1234");
    const net = network();
    const oauth = resolveMcp(mcpTarget({ httpAuth: { type: "oauth2", grantType: "client_credentials", tokenUrl: TOKEN_URL, clientIdEnv: "CLIENT_ID", clientSecretEnv: "CLIENT_SECRET" } }), { ...oauthEnv, MCP_URL: API_URL }, { fetch: net.fetchImpl });
    const launch = oauth.servers[0]!.launch as { fetch?: typeof fetch };
    expect(launch.fetch).toBeDefined();
    const response = await launch.fetch!(API_URL, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(await response.json()).toEqual({ answer: "ok with Bearer tok-1" });
  });
});

describe("authorizedFetch", () => {
  it("retries a 401 only once", async () => {
    let tokens = 0; const statuses: number[] = [];
    const source = { token: async () => `t${++tokens}`, invalidate: () => undefined };
    const fetchImpl = (async () => { statuses.push(401); return new Response("no", { status: 401 }); }) as unknown as typeof fetch;
    expect((await authorizedFetch(fetchImpl, source)("https://x.example/")).status).toBe(401);
    expect(statuses).toHaveLength(2);
  });
});
