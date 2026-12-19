/**
 * Engine-owned local forward proxy for model-run shell commands, and for the AWS SDK's Bedrock model calls
 * (runtime/pi/bedrock-egress.ts), which have no fetch hook.
 *
 * Plain HTTP is forwarded; HTTPS goes through CONNECT tunnelling (no TLS interception, so only host and port are visible).
 * The proxy resolves the destination itself, checks every resolved address with the egress policy and connects to an address it
 * checked, never to the name again, so DNS rebinding cannot swap a private address in after the check.
 *
 * Limits (defence in depth, not a sandbox boundary): it covers clients that honour the proxy environment (curl, git, pip, npm,
 * python requests, Go net/http and most tools). It does not stop raw sockets, `nc`, programs that ignore the proxy variables, or
 * a model that unsets them. See docs/design/command-hook-architecture.md (Egress proxy).
 *
 * Integration: start once per scan with `startEgressProxyFromConfig`, merge `egressEnvFor(proxy)` into the env of every shell
 * execution, stop in cleanup. `describeEgressProxyHooks()` lists the call sites.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { createEgressPolicy, splitHostPort, type EgressDenyCode, type EgressMode, type EgressPolicy, type EgressVerdict } from "./egress-policy.js";
import { resolveEgressProxyConfig } from "./egress-config.js";

export type EgressResolver = (hostname: string) => Promise<string[]>;

/** One decision for the audit log. Host and port only: no path, query string, headers or body. */
export interface EgressDecision {
  kind: "http" | "connect";
  host: string;
  port: number;
  decision: "allow" | "deny";
  reason: string;
  code?: EgressDenyCode;
  /** The address connected to, for an allow. */
  address?: string;
  mode: EgressMode;
}

export interface EgressProxyOptions {
  /** Declared scope entries (see policy/egress-policy.ts). Non-empty turns strict mode on. */
  scope?: readonly string[];
  /** The always-on floor. `false` is not supported: the floor cannot be turned off here, only the whole proxy via config. */
  floor?: true;
  allowHosts?: readonly string[];
  onDecision?: (decision: EgressDecision) => void;
  /** Replaces DNS, for tests. Called once per request. */
  resolve?: EgressResolver;
  connectTimeoutMs?: number;
  /** An allowed destination failed before it answered (the client gets a 502). `code` is the socket error code, if any. */
  onUpstreamFailure?: (failure: { host: string; port: number; code?: string }) => void;
  /** Do not keep the process alive for the listener alone (a long-lived, process-wide proxy). */
  unref?: boolean;
}

export interface EgressProxyStats { allowed: number; denied: number; active: number; http: number; connect: number }

export interface EgressProxy {
  url: string;
  host: string;
  port: number;
  mode: EgressMode;
  env: Record<string, string>;
  stats: Readonly<EgressProxyStats>;
  stop(): Promise<void>;
}

const defaultResolve: EgressResolver = async hostname => (await dnsLookup(hostname, { all: true })).map(entry => entry.address);

const HOP_BY_HOP = new Set(["connection", "proxy-connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

export function denialMessage(host: string, reason?: string): string {
  return `egress denied by scope policy: ${host}\n${reason ? `reason: ${reason}\n` : ""}This destination is outside what this scan may contact. Do not retry it; work with in-scope targets or local files.\n`;
}

/** The proxy environment for a shell process. `NO_PROXY` is emptied so a value inherited from the host cannot bypass the proxy for loopback or private names. */
export function egressEnvFor(proxy: Pick<EgressProxy, "url">): Record<string, string> {
  return { HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, http_proxy: proxy.url, https_proxy: proxy.url, ALL_PROXY: proxy.url, all_proxy: proxy.url, NO_PROXY: "", no_proxy: "" };
}

export async function startEgressProxy(options: EgressProxyOptions = {}): Promise<EgressProxy> {
  const policy: EgressPolicy = createEgressPolicy({ scope: options.scope, allowHosts: options.allowHosts });
  const resolve = options.resolve ?? defaultResolve;
  const connectTimeout = options.connectTimeoutMs ?? 10_000;
  const stats: EgressProxyStats = { allowed: 0, denied: 0, active: 0, http: 0, connect: 0 };
  const sockets = new Set<Duplex>();
  const track = (socket: Duplex) => { sockets.add(socket); stats.active = sockets.size; socket.once("close", () => { sockets.delete(socket); stats.active = sockets.size; }); };

  const report = (decision: EgressDecision) => {
    if (decision.decision === "allow") stats.allowed++; else stats.denied++;
    try { options.onDecision?.(decision); } catch { /* an audit sink must not break the proxy */ }
  };

  /** Name check, one resolution, address check. Returns the checked addresses or a denial. */
  const authorise = async (kind: EgressDecision["kind"], rawHost: string, port: number): Promise<{ ok: true; addresses: string[] } | { ok: false; reason: string }> => {
    const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    const deny = (verdict: Extract<EgressVerdict, { allowed: false }>) => {
      report({ kind, host, port, decision: "deny", reason: verdict.reason, code: verdict.code, mode: policy.mode });
      return { ok: false as const, reason: verdict.reason };
    };
    const name = policy.checkName(host, port);
    if (!name.allowed) return deny(name);
    let addresses: string[];
    if (net.isIP(host)) addresses = [host];
    else {
      try { addresses = await resolve(host); } catch { return deny({ allowed: false, code: "unresolved", reason: "host did not resolve" }); }
    }
    const verdict = policy.checkAddresses(host, port, addresses);
    if (!verdict.allowed) return deny(verdict);
    return { ok: true, addresses };
  };

  const allowed = (kind: EgressDecision["kind"], rawHost: string, port: number, address: string, reason: string) =>
    report({ kind, host: rawHost.toLowerCase().replace(/^\[|\]$/g, ""), port, decision: "allow", reason, address, mode: policy.mode });

  /** Connect to the first address that accepts, trying only addresses that passed the policy. */
  const connectChecked = (addresses: readonly string[], port: number): Promise<net.Socket> => new Promise((resolveSocket, reject) => {
    let index = 0;
    let lastCode: string | undefined;
    const attempt = () => {
      const address = addresses[index++];
      if (address === undefined) { reject(Object.assign(new Error("could not connect"), { code: lastCode })); return; }
      const socket = net.connect({ host: address, port });
      track(socket);
      socket.setTimeout(connectTimeout, () => socket.destroy(new Error("connect timeout")));
      socket.once("connect", () => { socket.setTimeout(0); socket.removeAllListeners("error"); resolveSocket(socket); });
      socket.once("error", (error: NodeJS.ErrnoException) => { lastCode = error.code ?? (error.message === "connect timeout" ? "ETIMEDOUT" : lastCode); socket.destroy(); attempt(); });
    };
    attempt();
  });

  const upstreamFailed = (host: string, port: number, error: unknown) => {
    const code = (error as { code?: unknown } | undefined)?.code;
    try { options.onUpstreamFailure?.({ host: host.toLowerCase().replace(/^\[|\]$/g, ""), port, ...(typeof code === "string" ? { code } : {}) }); } catch { /* a hook must not break the proxy */ }
  };

  const server = http.createServer();
  server.on("connection", socket => track(socket));

  server.on("request", async (req, res) => {
    stats.http++;
    let url: URL;
    try { url = new URL(req.url ?? ""); } catch { res.writeHead(400, { "content-type": "text/plain", connection: "close" }).end("This is a forward proxy. Send an absolute http:// URL.\n"); return; }
    if (url.protocol !== "http:") { res.writeHead(400, { "content-type": "text/plain", connection: "close" }).end("Only http:// is forwarded here; use CONNECT for https.\n"); return; }
    const port = url.port ? Number(url.port) : 80;
    const host = url.hostname;
    const verdict = await authorise("http", host, port);
    if (!verdict.ok) { res.writeHead(403, { "content-type": "text/plain", "x-egress-denied": "1", connection: "close" }).end(denialMessage(host.replace(/^\[|\]$/g, ""), verdict.reason)); return; }
    let upstreamSocket: net.Socket;
    try { upstreamSocket = await connectChecked(verdict.addresses, port); } catch (error) { upstreamFailed(host, port, error); res.writeHead(502, { "content-type": "text/plain", connection: "close" }).end(`egress proxy could not connect to ${host}\n`); return; }
    allowed("http", host, port, upstreamSocket.remoteAddress ?? verdict.addresses[0]!, "allowed");
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(name) && value !== undefined) headers[name] = value;
    headers.host = url.host;
    headers.connection = "close";
    // Node sends the request over the socket opened to the checked address. Bun ignores createConnection and opens its
    // own, so it must be told the same checked address and port (never the name, which could resolve elsewhere); without
    // them it fell back to localhost:80 and every plain-HTTP request through the guard failed in the standalone binary.
    const checkedAddress = upstreamSocket.remoteAddress ?? verdict.addresses[0]!;
    const upstream = http.request({ method: req.method, host: checkedAddress, port, setHost: false, path: `${url.pathname}${url.search}`, headers, createConnection: () => upstreamSocket });
    // Under Bun the socket above is never used: close it once the request ends so it cannot keep the process alive.
    upstream.on("close", () => { if (!upstreamSocket.destroyed) upstreamSocket.destroy(); });
    upstream.on("response", upstreamRes => {
      const outHeaders: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) if (!HOP_BY_HOP.has(name) && value !== undefined) outHeaders[name] = value;
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, outHeaders);
      upstreamRes.pipe(res);
      upstreamRes.on("error", () => res.destroy());
    });
    upstream.on("error", (error) => { if (!res.headersSent) { upstreamFailed(host, port, error); res.writeHead(502, { "content-type": "text/plain", connection: "close" }).end(`egress proxy: upstream error from ${host}\n`); } else res.destroy(); });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });

  server.on("connect", async (req, clientSocket: Duplex, head: Buffer) => {
    stats.connect++;
    clientSocket.on("error", () => clientSocket.destroy());
    const target = splitHostPort(req.url ?? "");
    if (!target || target.port === undefined) { clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return; }
    const verdict = await authorise("connect", target.host, target.port);
    if (!verdict.ok) {
      const body = denialMessage(target.host, verdict.reason);
      clientSocket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nX-Egress-Denied: 1\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      return;
    }
    let upstream: net.Socket;
    try { upstream = await connectChecked(verdict.addresses, target.port); } catch (error) { upstreamFailed(target.host, target.port, error); clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return; }
    allowed("connect", target.host, target.port, upstream.remoteAddress ?? verdict.addresses[0]!, "allowed");
    upstream.on("error", () => clientSocket.destroy());
    if (clientSocket.destroyed) { upstream.destroy(); return; }
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
    clientSocket.on("close", () => upstream.destroy());
    upstream.on("close", () => clientSocket.destroy());
  });

  server.on("clientError", (_error, socket) => { socket.destroy(); });

  await new Promise<void>((resolveListen, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolveListen(); }); });
  if (options.unref) server.unref();
  const address = server.address() as net.AddressInfo;
  const url = `http://127.0.0.1:${address.port}`;
  let stopped: Promise<void> | undefined;
  return {
    url, host: "127.0.0.1", port: address.port, mode: policy.mode, env: egressEnvFor({ url }), stats,
    stop() {
      stopped ??= new Promise<void>(done => {
        // Resolve once the listener is closed AND every tracked socket has emitted close, so stats.active is 0 by then.
        const closing = [...sockets].map(socket => socket.closed ? Promise.resolve() : new Promise<void>(res => socket.once("close", () => res())));
        const listener = new Promise<void>(res => server.close(() => res()));
        server.closeAllConnections();
        for (const socket of sockets) socket.destroy();
        void Promise.all([listener, ...closing]).then(() => done());
      });
      return stopped;
    },
  };
}

/**
 * Start the proxy when configuration says so (see policy/egress-config.ts). Returns undefined when disabled. This is the one call
 * the tool executor makes, once per scan.
 */
export async function startEgressProxyFromConfig(input: { scope?: readonly string[]; allowHosts?: readonly string[]; env?: NodeJS.ProcessEnv; onDecision?: EgressProxyOptions["onDecision"]; resolve?: EgressResolver } = {}): Promise<EgressProxy | undefined> {
  const config = resolveEgressProxyConfig(input);
  if (!config.enabled) return undefined;
  return startEgressProxy({ scope: config.scope, allowHosts: config.allowHosts, onDecision: input.onDecision, resolve: input.resolve });
}

/** For the integrator: where to wire the proxy. Plain data so a test can pin it. */
export function describeEgressProxyHooks(): { start: string; env: string; stop: string; audit: string; config: string; limits: string } {
  return {
    start: "ToolExecutor: once per scan, `proxy = await startEgressProxyFromConfig({ scope, allowHosts, onDecision })` (policy/egress-proxy.ts).",
    env: "shellExec: spread `egressEnvFor(proxy)` into the child env after the sanitised base env and any extension env, so it cannot be overridden by a stale NO_PROXY.",
    stop: "ToolExecutor cleanup: `await proxy?.stop()`, which closes the listener and every open tunnel.",
    audit: "onDecision receives host:port, decision, reason and mode only. Append it to the action log; do not add URLs or headers.",
    config: "ZERO_EGRESS_PROXY=off|floor|strict, ZERO_EGRESS_ALLOW_HOSTS=a,b, ZERO_EGRESS_ALLOW_REGISTRIES=1 (policy/egress-config.ts).",
    limits: "Covers clients that honour proxy env. Not raw sockets, nc, programs that ignore the env, or a model that unsets it. Defence in depth, not a sandbox boundary.",
  };
}
