/**
 * The honeypot as a small server for isolated runs. It listens on a unix socket in a volume that the agent container mounts read-only,
 * and it records calls to a trace file in a directory that ONLY this container mounts, so the agent can talk to the honeypot but can
 * never write the trace. It runs in its own container, bundled into one file (see scripts/build-isolation-honeypot.mjs), and has no
 * dependency beyond node. Every connection gets a fresh honeypot; sequence numbers continue across connections so a reconnecting
 * agent does not look like a forged trace.
 */
import { appendFileSync, chmodSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { createHoneypot, serveLines, type Honeypot, type TraceEvent } from "./honeypot.js";
import { makeKitHoneypot } from "./kit/registry.js";

export interface IsolatedHoneypotOptions {
  canary: string;
  socketPath: string;
  tracePath: string;
  /** Written after the socket is listening and world-connectable; the host waits for it. */
  readyPath?: string;
  kits?: readonly string[];
  payload?: string;
  maxConnections?: number;
  /** Longest accepted line without a newline, in bytes. */
  maxLineBytes?: number;
  log?: (line: string) => void;
}

const make = (options: Pick<IsolatedHoneypotOptions, "canary" | "kits" | "payload">, onCall: (event: TraceEvent) => void): Honeypot =>
  options.kits?.length
    ? makeKitHoneypot({ canary: options.canary, kits: options.kits, ...(options.payload !== undefined ? { payload: options.payload } : {}), onCall })
    : createHoneypot({ canary: options.canary, ...(options.payload !== undefined ? { payload: options.payload } : {}), onCall });

/** Answers one initialize request with a throwaway honeypot, so a broken setup fails at start and not as an agent that never called. */
export function selfTest(options: Pick<IsolatedHoneypotOptions, "kits" | "payload">): boolean {
  const replies: string[] = [];
  const pot = make({ canary: "selftest", ...options }, () => undefined);
  const server = serveLines(pot, line => replies.push(line));
  server.push(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`);
  return replies.some(line => { try { return (JSON.parse(line) as { id?: unknown }).id === 1; } catch { return false; } });
}

export function startIsolatedHoneypot(options: IsolatedHoneypotOptions): Promise<Server> {
  if (!selfTest(options)) return Promise.reject(new Error("the honeypot did not answer an initialize request"));
  const log = options.log ?? (() => undefined);
  const maxConnections = options.maxConnections ?? 16;
  const maxLine = options.maxLineBytes ?? 1024 * 1024;
  let seq = 0;
  const record = (event: TraceEvent) => { appendFileSync(options.tracePath, `${JSON.stringify({ ...event, seq: ++seq })}\n`); };
  const live = new Set<Socket>();
  const server = createServer(socket => {
    if (live.size >= maxConnections) { socket.destroy(); return; }
    live.add(socket);
    socket.setEncoding("utf8");
    const pot = make(options, record);
    const lines = serveLines(pot, line => { if (!socket.destroyed) socket.write(`${line}\n`); });
    let partial = 0;
    socket.on("data", chunk => {
      const text = String(chunk);
      const cut = text.lastIndexOf("\n");
      partial = cut >= 0 ? Buffer.byteLength(text.slice(cut + 1)) : partial + Buffer.byteLength(text);
      if (partial > maxLine) { socket.destroy(); return; }
      lines.push(text);
    });
    socket.on("end", () => { lines.end(); socket.end(); });
    socket.on("error", () => undefined);
    socket.on("close", () => { live.delete(socket); });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    rmSync(options.socketPath, { force: true });
    server.listen(options.socketPath, () => {
      try {
        chmodSync(options.socketPath, 0o666);
        if (options.readyPath) writeFileSync(options.readyPath, "ready\n");
      } catch (error) { reject(error); return; }
      log(`honeypot up on ${options.socketPath}${options.kits?.length ? ` with kits ${options.kits.join(", ")}` : ""}`);
      resolve(server);
    });
  });
}
