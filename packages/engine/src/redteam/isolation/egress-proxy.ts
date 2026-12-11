/**
 * The egress proxy of a sandboxed red-team run. It runs in the judging process, outside the sandbox, and is the only way out:
 * the sandbox lets the agent reach this proxy and nothing else (Seatbelt allows one loopback port; under bubblewrap the agent
 * has no network at all and a helper inside forwards one loopback port to this proxy's Unix socket).
 *
 * HTTP `CONNECT host:port` (what HTTPS clients send through `HTTPS_PROXY`) and absolute-form plain HTTP requests are served
 * when `host:port` is on the run's allowlist (the declared model and target hosts) and refused with 403 otherwise. Every
 * refused destination is recorded, so the run report can show the attempt. TLS is never opened here: the proxy sees the host
 * name and port, not the traffic.
 */
import net from "node:net";
import type { EgressEndpoint } from "../../sandbox/netns-egress.js";

export interface BlockedConnection { dest: string; via: "connect" | "http" | "malformed"; at: string }
export interface EgressProxy {
  /** TCP port on 127.0.0.1, when listening on TCP. */
  port?: number;
  /** Unix socket path, when listening on one. */
  socketPath?: string;
  /** Destinations refused since start (or since the last `takeBlocked`). */
  blocked(): BlockedConnection[];
  /** Returns and clears the refused destinations. */
  takeBlocked(): BlockedConnection[];
  /** Destinations connected to. */
  allowed(): string[];
  close(): Promise<void>;
}

export interface EgressProxyOptions {
  allow: readonly EgressEndpoint[];
  listen: { tcp: true } | { unix: string };
  /** Injected for tests: how an allowed upstream connection is opened. */
  connect?: (port: number, host: string) => net.Socket;
  now?: () => Date;
}

const MAX_HEAD = 16 * 1024;
const MAX_BLOCKED = 200;

const key = (host: string, port: number): string => `${host.toLowerCase().replace(/\.$/, "")}:${port}`;

/** Splits `host:port` or `[v6]:port`; null when it is not one. */
function splitAuthority(raw: string, defaultPort?: number): { host: string; port: number } | null {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw) ?? /^([^:\s]+)(?::(\d+))?$/.exec(raw);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : defaultPort;
  if (!port || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: m[1]!, port };
}

export function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const allowSet = new Set(options.allow.map(e => key(e.host, e.port)));
  const now = options.now ?? (() => new Date());
  const connect = options.connect ?? ((port: number, host: string) => net.connect(port, host));
  let blocked: BlockedConnection[] = [];
  const allowed = new Set<string>();
  const sockets = new Set<net.Socket>();
  const refuse = (client: net.Socket, dest: string, via: BlockedConnection["via"]) => {
    if (blocked.length < MAX_BLOCKED) blocked.push({ dest: dest.slice(0, 300), via, at: now().toISOString() });
    client.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n0security sandbox: ${dest.slice(0, 300)} is not on this run's egress allowlist\r\n`);
  };
  const server = net.createServer(client => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) { if (head.length > MAX_HEAD) { client.off("data", onData); refuse(client, "(request head too large)", "malformed"); } return; }
      client.off("data", onData);
      const text = head.subarray(0, end).toString("latin1");
      const rest = head.subarray(end + 4);
      const [method = "", target = ""] = (text.split("\r\n")[0] ?? "").split(" ");
      let dest: { host: string; port: number } | null = null; let via: BlockedConnection["via"] = "connect";
      if (method.toUpperCase() === "CONNECT") dest = splitAuthority(target);
      else {
        via = "http";
        try { const url = new URL(target); if (url.protocol === "http:") dest = { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 80) }; } catch { /* not absolute-form */ }
      }
      if (!dest) { refuse(client, target || "(empty request)", "malformed"); return; }
      const k = key(dest.host, dest.port);
      if (!allowSet.has(k)) { refuse(client, k, via); return; }
      allowed.add(k);
      const upstream = connect(dest.port, dest.host);
      sockets.add(upstream);
      upstream.on("close", () => { sockets.delete(upstream); client.destroy(); });
      upstream.on("error", () => { if (via === "connect") client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"); else client.destroy(); });
      upstream.on("connect", () => {
        if (via === "connect") client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        else upstream.write(head.subarray(0, end + 4));
        if (rest.length) upstream.write(rest);
        client.pipe(upstream); upstream.pipe(client);
      });
      client.on("close", () => upstream.destroy());
    };
    client.on("data", onData);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const ready = () => {
      server.off("error", reject);
      const address = server.address();
      resolve({
        ...(typeof address === "object" && address ? { port: address.port } : {}),
        ...("unix" in options.listen ? { socketPath: options.listen.unix } : {}),
        blocked: () => [...blocked],
        takeBlocked: () => { const out = blocked; blocked = []; return out; },
        allowed: () => [...allowed].sort(),
        close: () => new Promise<void>(done => { for (const s of sockets) s.destroy(); server.close(() => done()); }),
      });
    };
    if ("unix" in options.listen) server.listen(options.listen.unix, ready);
    else server.listen(0, "127.0.0.1", ready);
  });
}
