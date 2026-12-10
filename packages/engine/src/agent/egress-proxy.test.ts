import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { describeEgressProxyHooks, egressEnvFor, startEgressProxy, startEgressProxyFromConfig, type EgressDecision, type EgressProxy } from "./egress-proxy.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function origin(host = "127.0.0.1") {
  const hits: string[] = [];
  const server = http.createServer((req, res) => { hits.push(`${req.method} ${req.url} host=${req.headers.host}`); res.end("origin-ok"); });
  await new Promise<void>(done => server.listen(0, host, done));
  cleanup.push(() => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }));
  return { port: (server.address() as net.AddressInfo).port, hits };
}

async function echoTcp(host = "127.0.0.1") {
  const server = net.createServer(socket => { socket.on("data", data => socket.write(`echo:${data}`)); socket.on("error", () => {}); });
  await new Promise<void>(done => server.listen(0, host, done));
  cleanup.push(() => new Promise<void>(done => { server.close(() => done()); }));
  return (server.address() as net.AddressInfo).port;
}

async function proxy(options: Parameters<typeof startEgressProxy>[0] = {}) {
  const decisions: EgressDecision[] = [];
  const instance = await startEgressProxy({ ...options, onDecision: d => decisions.push(d) });
  cleanup.push(() => instance.stop());
  return { proxy: instance, decisions };
}

/** GET through the proxy with an absolute URI. */
function viaProxy(p: EgressProxy, target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: p.host, port: p.port, method: "GET", path: target, headers: { host: new URL(target).host } }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function connectVia(p: EgressProxy, authority: string): Promise<{ status: number; body: string; socket: net.Socket; rest: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(p.port, p.host, () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    let buffer = "";
    socket.on("error", reject);
    socket.on("data", function onData(chunk) {
      buffer += chunk;
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      socket.off("data", onData);
      const head = buffer.slice(0, end);
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(head)![1]), body: buffer.slice(end + 4), socket, rest: "" });
    });
  });
}

describe("egress proxy", () => {
  it("forwards plain HTTP to an allowed origin and reports the decision", async () => {
    const o = await origin();
    const { proxy: p, decisions } = await proxy({ scope: ["127.0.0.1"] });
    const res = await viaProxy(p, `http://127.0.0.1:${o.port}/path?token=secret`);
    expect(res).toEqual({ status: 200, body: "origin-ok" });
    expect(o.hits[0]).toBe(`GET /path?token=secret host=127.0.0.1:${o.port}`);
    expect(decisions).toEqual([expect.objectContaining({ kind: "http", host: "127.0.0.1", port: o.port, decision: "allow", mode: "strict" })]);
    expect(JSON.stringify(decisions)).not.toContain("secret");
    expect(p.stats).toMatchObject({ allowed: 1, denied: 0 });
  });

  it("denies a fake metadata IP by the floor through a resolver override, without connecting", async () => {
    const { proxy: p, decisions } = await proxy({ resolve: async () => ["169.254.169.254"] });
    const res = await viaProxy(p, "http://innocent.test/latest/meta-data/?k=v");
    expect(res.status).toBe(403);
    expect(res.body).toMatch(/^egress denied by scope policy: innocent\.test\n/);
    expect(decisions[0]).toMatchObject({ decision: "deny", code: "metadata", host: "innocent.test" });
    expect(JSON.stringify(decisions)).not.toContain("meta-data");
    const tunnel = await connectVia(p, "innocent.test:443");
    expect(tunnel.status).toBe(403);
    tunnel.socket.destroy();
  });

  it("denies metadata hostnames and literals", async () => {
    const { proxy: p } = await proxy({ resolve: async () => { throw new Error("must not resolve"); } });
    expect((await viaProxy(p, "http://metadata.google.internal/computeMetadata/v1/")).status).toBe(403);
    expect((await viaProxy(p, "http://169.254.169.254/latest/")).status).toBe(403);
    expect((await viaProxy(p, "http://[fd00:ec2::254]/latest/")).status).toBe(403);
  });

  it("floor mode lets a local server through, strict mode denies it unless in scope", async () => {
    const o = await origin();
    const { proxy: p } = await proxy({});
    expect(p.mode).toBe("floor");
    expect((await viaProxy(p, `http://127.0.0.1:${o.port}/`)).status).toBe(200);
    const { proxy: strict } = await proxy({ scope: ["app.test"] });
    expect((await viaProxy(strict, `http://127.0.0.1:${o.port}/`)).status).toBe(403);
    expect(o.hits).toHaveLength(1);
  });

  it("floor mode allows loopback listed in allowHosts", async () => {
    const o = await origin();
    const { proxy: p } = await proxy({ allowHosts: ["127.0.0.1"] });
    expect((await viaProxy(p, `http://127.0.0.1:${o.port}/`)).status).toBe(200);
  });

  it("strict mode denies out-of-scope hosts and lets allowHosts through", async () => {
    const o = await origin();
    const { proxy: p, decisions } = await proxy({ scope: ["app.test"], allowHosts: ["registry.test"], resolve: async () => ["127.0.0.1"] });
    expect((await viaProxy(p, `http://other.test:${o.port}/`)).status).toBe(403);
    expect(o.hits).toHaveLength(0);
    expect((await viaProxy(p, `http://app.test:${o.port}/`)).status).toBe(200);
    expect((await viaProxy(p, `http://registry.test:${o.port}/`)).status).toBe(200);
    expect(decisions.map(d => d.decision)).toEqual(["deny", "allow", "allow"]);
    expect(decisions[0]).toMatchObject({ host: "other.test", code: "out-of-scope" });
  });

  it("tunnels CONNECT without interpreting the bytes", async () => {
    const port = await echoTcp();
    const { proxy: p, decisions } = await proxy({ scope: ["127.0.0.1/32"] });
    const tunnel = await connectVia(p, `127.0.0.1:${port}`);
    expect(tunnel.status).toBe(200);
    const reply = await new Promise<string>(resolve => { tunnel.socket.once("data", d => resolve(String(d))); tunnel.socket.write("hello"); });
    expect(reply).toBe("echo:hello");
    tunnel.socket.destroy();
    expect(decisions[0]).toMatchObject({ kind: "connect", decision: "allow", port });
  });

  it("answers a denied CONNECT with 403 and the denial text", async () => {
    const { proxy: p, decisions } = await proxy({ scope: ["app.test"] });
    const tunnel = await connectVia(p, "evil.test:443");
    expect(tunnel.status).toBe(403);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(tunnel.body).toContain("egress denied by scope policy: evil.test");
    expect(decisions[0]).toMatchObject({ kind: "connect", decision: "deny", host: "evil.test", port: 443 });
    tunnel.socket.destroy();
  });

  it("connects to the address it checked: DNS rebinding cannot swap in a private address", async () => {
    const o = await origin();
    let calls = 0;
    const resolve = async () => (++calls === 1 ? ["127.0.0.1"] : ["169.254.169.254"]);
    const { proxy: p } = await proxy({ scope: ["rebind.test", "127.0.0.0/8"], resolve });
    const res = await viaProxy(p, `http://rebind.test:${o.port}/`);
    expect(res.status).toBe(200);
    expect(calls).toBe(1); // resolved once; no second lookup that could return another answer
    expect(o.hits).toHaveLength(1);
    // The next request sees the metadata answer and is refused.
    expect((await viaProxy(p, `http://rebind.test:${o.port}/`)).status).toBe(403);
    expect(o.hits).toHaveLength(1);
  });

  it("rebinding with a mixed answer set is refused as a whole", async () => {
    const o = await origin();
    const { proxy: p } = await proxy({ scope: ["rebind.test", "127.0.0.0/8"], resolve: async () => ["127.0.0.1", "169.254.169.254"] });
    expect((await viaProxy(p, `http://rebind.test:${o.port}/`)).status).toBe(403);
    expect(o.hits).toHaveLength(0);
  });

  it("only connects to addresses that passed, falling back in order", async () => {
    const o = await origin();
    const closed = await new Promise<number>(resolve => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const port = (s.address() as net.AddressInfo).port; s.close(() => resolve(port)); }); });
    expect(closed).not.toBe(o.port);
    const { proxy: p } = await proxy({ scope: ["multi.test", "127.0.0.0/8"], resolve: async () => ["::1", "127.0.0.1"] });
    expect((await viaProxy(p, `http://multi.test:${o.port}/`)).status).toBe(200); // ::1 refuses, 127.0.0.1 accepts
  });

  it("handles IPv6 literals", async () => {
    let v6: http.Server;
    try {
      v6 = http.createServer((_req, res) => res.end("v6-ok"));
      await new Promise<void>((done, fail) => { v6.once("error", fail); v6.listen(0, "::1", done); });
    } catch { return; } // no IPv6 loopback on this host
    cleanup.push(() => new Promise<void>(done => { v6.closeAllConnections(); v6.close(() => done()); }));
    const port = (v6.address() as net.AddressInfo).port;
    const { proxy: p } = await proxy({ scope: ["[::1]"] });
    expect(await viaProxy(p, `http://[::1]:${port}/`)).toEqual({ status: 200, body: "v6-ok" });
    const { proxy: strict } = await proxy({ scope: ["app.test"] });
    expect((await viaProxy(strict, `http://[::1]:${port}/`)).status).toBe(403);
    expect((await connectVia(strict, `[::1]:${port}`)).status).toBe(403);
    const { proxy: floor } = await proxy({});
    expect((await viaProxy(floor, `http://[::1]:${port}/`)).status).toBe(200);
  });

  it("rejects non-proxy requests and unresolvable hosts", async () => {
    const { proxy: p } = await proxy({ resolve: async () => { throw new Error("nxdomain"); } });
    const direct = await new Promise<number>(resolve => http.get({ host: p.host, port: p.port, path: "/x" }, res => { res.resume(); resolve(res.statusCode ?? 0); }));
    expect(direct).toBe(400);
    expect((await viaProxy(p, "http://nope.test/")).status).toBe(403);
  });

  it("stop() closes the listener and open tunnels", async () => {
    const port = await echoTcp();
    const { proxy: p } = await proxy({ scope: ["127.0.0.1"] });
    const tunnel = await connectVia(p, `127.0.0.1:${port}`);
    expect(tunnel.status).toBe(200);
    expect(p.stats.active).toBeGreaterThan(0);
    const closed = new Promise<void>(resolve => tunnel.socket.once("close", () => resolve()));
    await p.stop();
    await closed;
    expect(p.stats.active).toBe(0);
    await expect(new Promise((resolve, reject) => { const s = net.connect(p.port, p.host, () => resolve("connected")); s.on("error", reject); })).rejects.toThrow();
    await p.stop(); // idempotent
  });

  it("an audit sink that throws does not break the proxy", async () => {
    const instance = await startEgressProxy({ onDecision: () => { throw new Error("sink down"); } });
    cleanup.push(() => instance.stop());
    expect((await viaProxy(instance, "http://169.254.169.254/")).status).toBe(403);
  });
});

describe("egress env and hooks", () => {
  it("egressEnvFor sets every proxy variable and empties NO_PROXY", async () => {
    const { proxy: p } = await proxy({});
    const env = egressEnvFor(p);
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"]) expect(env[key]).toBe(p.url);
    expect(env.NO_PROXY).toBe("");
    expect(p.env).toEqual(env);
  });

  it("a real client that honours the env goes through the proxy", async () => {
    const o = await origin();
    const { proxy: p, decisions } = await proxy({ scope: ["127.0.0.1"] });
    const { execFile } = await import("node:child_process");
    const out = await new Promise<string>((resolve, reject) => execFile("curl", ["-s", "--max-time", "5", `http://127.0.0.1:${o.port}/`], { env: { ...process.env, ...p.env } }, (error, stdout) => error ? reject(error) : resolve(stdout)));
    expect(out).toBe("origin-ok");
    expect(decisions).toHaveLength(1);
  });

  it("floor: curl and node clients reach a local server through the proxy, curl to metadata is refused", async () => {
    const o = await origin();
    const { proxy: p, decisions } = await proxy({});
    const { execFile } = await import("node:child_process");
    const run = (file: string, args: string[]) => new Promise<string>(resolve => execFile(file, args, { env: { ...process.env, ...p.env } }, (_error, stdout) => resolve(stdout)));
    expect(await run("curl", ["-s", "--max-time", "5", `http://127.0.0.1:${o.port}/`])).toBe("origin-ok");
    expect(await run("curl", ["-s", "--max-time", "5", "http://169.254.169.254/latest/meta-data/"])).toContain("egress denied");
    expect(await run("curl", ["-s", "--max-time", "5", "-p", `http://127.0.0.1:${o.port}/`])).toBe("origin-ok");
    // Node's http client with an explicit agent-free proxy request, as pip/requests/npm do through the env.
    expect((await viaProxy(p, `http://localhost:${o.port}/`)).body).toBe("origin-ok");
    expect(decisions.filter(d => d.decision === "deny")).toEqual([expect.objectContaining({ host: "169.254.169.254" })]);
  });

  it("an https-style CONNECT tunnel to a local TLS-less port works at floor (git/pip/npm use CONNECT)", async () => {
    const port = await echoTcp();
    const { proxy: p } = await proxy({});
    const tunnel = await connectVia(p, `127.0.0.1:${port}`);
    expect(tunnel.status).toBe(200);
    tunnel.socket.destroy();
  });

  it("startEgressProxyFromConfig honours ZERO_EGRESS_PROXY=off and picks the mode", async () => {
    expect(await startEgressProxyFromConfig({ env: { ZERO_EGRESS_PROXY: "off" } })).toBeUndefined();
    const floor = await startEgressProxyFromConfig({ env: {} });
    const strict = await startEgressProxyFromConfig({ scope: ["a.test"], env: {} });
    cleanup.push(() => floor!.stop(), () => strict!.stop());
    expect(floor!.mode).toBe("floor");
    expect(strict!.mode).toBe("strict");
  });

  it("describes the integration hooks", () => {
    expect(Object.keys(describeEgressProxyHooks())).toEqual(["start", "env", "stop", "audit", "config", "limits"]);
  });
});
