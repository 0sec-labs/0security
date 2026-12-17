/**
 * A tiny HTTPS CONNECT proxy on 127.0.0.1 that only tunnels to an operator's host allowlist. It exists for macOS, where
 * Seatbelt can allow one loopback port but cannot filter by host: the sandbox lets the agent reach only this proxy, and the
 * proxy decides which hosts it reaches. Plain HTTP requests are refused (only CONNECT is tunnelled), so a program that
 * ignores the proxy variables cannot reach anything at all. Nothing here reads or changes the tunnelled bytes.
 */
import fs from "node:fs";
import http from "node:http";
import net from "node:net";

export interface ConnectProxy {
  /** TCP port on 127.0.0.1; 0 when the proxy listens on a Unix socket. */
  port: number;
  /** The Unix socket it listens on, when started with one (bubblewrap: a shim inside the sandbox forwards to it). */
  socketPath?: string;
  /** Destinations that were refused, as host:port, in order. */
  blocked(): string[];
  close(): Promise<void>;
}

/** host[:port] entries; a missing port means 443. Hosts compare case-insensitively and exactly (no wildcards). */
export function parseProxyAllowlist(entries: readonly string[]): { ok: true; value: Set<string> } | { ok: false; error: string } {
  const out = new Set<string>();
  for (const raw of entries) {
    const entry = raw.trim().toLowerCase();
    const m = /^([a-z0-9.-]+|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/.exec(entry);
    const port = m?.[2] ? Number(m[2]) : 443;
    if (!m || port < 1 || port > 65535) return { ok: false, error: `--allow-host ${JSON.stringify(raw)} is not a host or host:port` };
    out.add(`${m[1]}:${port}`);
  }
  return { ok: true, value: out };
}

export function startConnectProxy(allow: ReadonlySet<string>, options: { socketPath?: string } = {}): Promise<ConnectProxy> {
  const blocked: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer((_req, res) => { res.writeHead(403, { "content-type": "text/plain" }); res.end("only HTTPS through CONNECT to an allowlisted host\n"); });
  server.on("connect", (req, client: net.Socket) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => { /* the agent went away */ });
    const target = String(req.url ?? "").toLowerCase();
    const m = /^([a-z0-9.-]+|\[[0-9a-f:]+\]):(\d{1,5})$/.exec(target);
    if (!m || !allow.has(target)) {
      blocked.push(target.slice(0, 200));
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = net.connect(Number(m[2]), m[1]!.replace(/^\[|\]$/g, ""), () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(client); client.pipe(upstream);
    });
    sockets.add(upstream);
    // end(), not destroy(): destroy drops what is still queued for the agent, such as the last bytes the upstream sent
    // before closing (writes to a Windows named pipe, or to a slow reader, complete later).
    upstream.on("close", () => { sockets.delete(upstream); if (!client.destroyed) client.end(); });
    upstream.on("error", () => { client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const ready = () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      if (options.socketPath) { try { fs.chmodSync(options.socketPath, 0o600); } catch { /* best effort */ } }
      resolve({
        port,
        ...(options.socketPath ? { socketPath: options.socketPath } : {}),
        blocked: () => [...blocked],
        close: () => new Promise(done => { for (const s of sockets) s.destroy(); server.close(() => done()); }),
      });
    };
    if (options.socketPath) { try { fs.unlinkSync(options.socketPath); } catch { /* not there */ } server.listen(options.socketPath, ready); }
    else server.listen(0, "127.0.0.1", ready);
  });
}
