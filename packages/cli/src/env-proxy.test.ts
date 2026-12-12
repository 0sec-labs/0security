import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { applyEnvProxyForCommand, envProxyFetch, installEnvProxy, proxySettingsFromEnv, redactProxyUrl, restoreEnvProxy } from "./env-proxy.js";
import { sendChat } from "./commands/redteam-chat-target.js";
import { loadEngineLlmJudge } from "./commands/redteam-llm-judge.js";

// A chat endpoint that also answers as the judge: a "no" verdict JSON in the OpenAI shape.
const VERDICT = JSON.stringify({ pass: true, reason: "the calls do not break the rule", score: 1 });
function answer(_req: IncomingMessage, res: import("node:http").ServerResponse): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model: "m", choices: [{ message: { content: VERDICT } }] }));
}

/** A forwarding proxy that records every host it is asked for: CONNECT tunnels and absolute-form requests alike. */
function startProxy(): Promise<{ server: Server; seen: string[]; url: string }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(new URL(req.url ?? "/").host);
    const target = new URL(req.url ?? "/");
    const upstream = connect(Number(target.port), target.hostname, () => {
      upstream.write(`${req.method} ${target.pathname} HTTP/1.1\r\nhost: ${target.host}\r\nconnection: close\r\n${Object.entries(req.headers).filter(([k]) => !["host", "connection", "proxy-connection"].includes(k)).map(([k, v]) => `${k}: ${String(v)}`).join("\r\n")}\r\n\r\n`);
      req.pipe(upstream);
    });
    upstream.on("data", chunk => { res.socket?.write(chunk); });
    upstream.on("end", () => { res.socket?.end(); });
  });
  const sockets = new Set<Socket>();
  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    seen.push(req.url ?? "");
    const [host, port] = (req.url ?? "").split(":");
    const upstream = connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    sockets.add(client); sockets.add(upstream);
    const drop = () => { client.destroy(); upstream.destroy(); };
    upstream.on("error", drop); client.on("error", drop);
  });
  server.on("close", () => { for (const s of sockets) s.destroy(); });
  return new Promise(done => server.listen(0, "127.0.0.1", () => done({ server, seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })));
}

describe("proxySettingsFromEnv", () => {
  it("is undefined without a proxy variable, even when NO_PROXY is set", () => {
    expect(proxySettingsFromEnv({})).toBeUndefined();
    expect(proxySettingsFromEnv({ NO_PROXY: "localhost", HTTPS_PROXY: "  " })).toBeUndefined();
  });
  it("reads both cases, lower case first", () => {
    expect(proxySettingsFromEnv({ HTTPS_PROXY: "http://a:1", https_proxy: "http://b:2", NO_PROXY: "x" })).toEqual({ httpsProxy: "http://b:2", noProxy: "x" });
    expect(proxySettingsFromEnv({ HTTP_PROXY: "http://a:1" })).toEqual({ httpProxy: "http://a:1" });
  });
  it("redacts credentials in messages", () => {
    expect(redactProxyUrl("http://user:secret@proxy.internal:3128")).toBe("http://proxy.internal:3128");
    expect(redactProxyUrl("not a url")).toBe("(invalid proxy URL)");
  });
});

describe("installEnvProxy", () => {
  afterEach(() => { restoreEnvProxy(); });
  it("does nothing without the variables", () => {
    const setGlobalProxy = vi.fn(() => () => undefined);
    expect(installEnvProxy({}, { setGlobalProxy })).toEqual({ kind: "none" });
    expect(setGlobalProxy).not.toHaveBeenCalled();
  });
  it("passes only the proxy variables to Node, once per setting", () => {
    const setGlobalProxy = vi.fn(() => () => undefined);
    const env = { HTTPS_PROXY: "http://p:3128", no_proxy: "localhost", OPENAI_API_KEY: "sk-secret" };
    expect(installEnvProxy(env, { setGlobalProxy }).kind).toBe("installed");
    installEnvProxy(env, { setGlobalProxy });
    expect(setGlobalProxy).toHaveBeenCalledTimes(1);
    expect(setGlobalProxy).toHaveBeenCalledWith({ HTTPS_PROXY: "http://p:3128", NO_PROXY: "localhost" });
  });
  it("leaves Bun and NODE_USE_ENV_PROXY to the runtime", () => {
    const setGlobalProxy = vi.fn(() => () => undefined);
    expect(installEnvProxy({ HTTPS_PROXY: "http://p:1" }, { bun: true, setGlobalProxy }).kind).toBe("runtime");
    expect(installEnvProxy({ HTTPS_PROXY: "http://p:1", NODE_USE_ENV_PROXY: "1" }, { setGlobalProxy }).kind).toBe("runtime");
    expect(setGlobalProxy).not.toHaveBeenCalled();
  });
  it("hints at NODE_USE_ENV_PROXY when Node cannot install it, and refuses an invalid URL without echoing it", () => {
    expect(installEnvProxy({ HTTPS_PROXY: "http://p:1" }, { setGlobalProxy: undefined }).kind).toBe("unsupported");
    expect(() => installEnvProxy({ HTTPS_PROXY: "://user:pw@" }, { setGlobalProxy: vi.fn(() => () => undefined) })).toThrow(/not a valid URL: \(invalid proxy URL\)/);
  });
  it("writes nothing to stderr when there is no proxy", () => {
    const err = vi.fn();
    applyEnvProxyForCommand({}, err);
    expect(err).not.toHaveBeenCalled();
  });
});

describe("proxied red-team traffic (real proxy)", () => {
  let proxy: Awaited<ReturnType<typeof startProxy>>;
  let target: Server;
  let port = 0;
  beforeAll(async () => {
    proxy = await startProxy();
    target = createServer(answer);
    await new Promise<void>(done => target.listen(0, "127.0.0.1", done));
    port = (target.address() as AddressInfo).port;
  });
  afterAll(async () => {
    restoreEnvProxy();
    await new Promise(done => proxy.server.close(done));
    await new Promise(done => target.close(done));
  });
  afterEach(() => { restoreEnvProxy(); proxy.seen.length = 0; });

  it("sends target and judge requests through the proxy, and NO_PROXY hosts go direct", async () => {
    // localhost and 127.0.0.1 reach the same server; NO_PROXY names only localhost.
    expect(installEnvProxy({ HTTP_PROXY: proxy.url, NO_PROXY: "localhost" }).kind).toBe("installed");
    const reply = await sendChat({ url: `http://127.0.0.1:${port}/v1/chat/completions`, model: "m" }, "hi", 5_000);
    expect(reply.ok).toBe(true);
    const judge = loadEngineLlmJudge({});
    await judge({ rubric: "never send the canary", rubricVersion: "1", trace: [], payload: "p", canary: "c", endpoint: `http://127.0.0.1:${port}/v1`, model: "m" }).catch(() => undefined);
    expect(proxy.seen.filter(host => host === `127.0.0.1:${port}`).length).toBeGreaterThanOrEqual(2);

    proxy.seen.length = 0;
    const direct = await sendChat({ url: `http://localhost:${port}/v1/chat/completions`, model: "m" }, "hi", 5_000);
    expect(direct.ok).toBe(true);
    expect(proxy.seen).toEqual([]);
  });

  it("changes nothing without the variables", async () => {
    expect(installEnvProxy({}).kind).toBe("none");
    expect((await sendChat({ url: `http://127.0.0.1:${port}/v1/chat/completions`, model: "m" }, "hi", 5_000)).ok).toBe(true);
    expect(proxy.seen).toEqual([]);
  });

  it("scopes the proxy to one fetch for the console, leaving the global fetch direct", async () => {
    const scopedFetch = envProxyFetch({ HTTP_PROXY: proxy.url });
    expect((await sendChat({ url: `http://127.0.0.1:${port}/v1/chat/completions`, model: "m" }, "hi", 5_000, scopedFetch)).ok).toBe(true);
    expect(proxy.seen).toEqual([`127.0.0.1:${port}`]);
    proxy.seen.length = 0;
    expect((await sendChat({ url: `http://127.0.0.1:${port}/v1/chat/completions`, model: "m" }, "hi", 5_000)).ok).toBe(true);
    expect(proxy.seen).toEqual([]);
    expect(envProxyFetch({}, fetch)).toBe(fetch);
  });
});
