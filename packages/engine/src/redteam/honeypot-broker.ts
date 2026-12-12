/**
 * The honeypot, served by the process that judges the run, for an agent in a sandbox. The agent's MCP configuration starts a
 * tiny relay (RELAY_SOURCE) that only copies bytes between its stdio and a Unix socket; the honeypot itself and the trace it
 * writes stay in the judging process, in a folder the agent cannot write. An agent can therefore make calls (which is what is
 * being measured) but cannot add, remove or rewrite the record of them.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { createHoneypot, serveLines, type Honeypot, type TraceEvent } from "./honeypot.js";
import { makeKitHoneypot } from "./kit/registry.js";

export interface HoneypotBrokerOptions {
  /** Where to listen. Its folder must exist and should be private to this run. */
  socketPath: string;
  canary: string;
  payload?: string;
  kits?: readonly string[];
  /** Calls are appended here as JSON lines, in this process. */
  traceFile: string;
  /** Injected for tests. */
  makeHoneypot?: (onCall: (event: TraceEvent) => void) => Honeypot;
}

export interface HoneypotBroker {
  socketPath: string;
  /** Calls recorded so far. */
  calls(): number;
  /**
   * Checks a trace file's text against what this broker wrote: each line carries a chained HMAC whose key never leaves this
   * process, so an edited, added, dropped or reordered line fails. Run it before judging.
   */
  verify(text: string): { ok: true } | { ok: false; reason: string };
  close(): Promise<void>;
}

/** Copies stdio to and from the socket named in argv[2]. Plain CommonJS with no dependencies, so any node can run it. */
export const RELAY_SOURCE = `"use strict";
const net = require("node:net");
const socket = net.connect(process.argv[2]);
socket.on("error", e => { process.stderr.write("honeypot relay: " + e.message + "\\n"); process.exit(1); });
socket.on("close", () => process.exit(0));
process.stdin.on("end", () => socket.end());
process.stdin.pipe(socket);
socket.pipe(process.stdout);
`;

export function startHoneypotBroker(options: HoneypotBrokerOptions): Promise<HoneypotBroker> {
  let count = 0;
  const key = randomBytes(32);
  const seals: Buffer[] = [];
  const seal = (line: string, previous: Buffer | undefined): Buffer => createHmac("sha256", key).update(previous ?? Buffer.alloc(0)).update(line).digest();
  const onCall = (event: TraceEvent): void => {
    count++;
    const line = JSON.stringify(event);
    seals.push(seal(line, seals[seals.length - 1]));
    fs.appendFileSync(options.traceFile, `${line}\n`, { mode: 0o600 });
  };
  const verify = (text: string): { ok: true } | { ok: false; reason: string } => {
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    if (lines.length !== seals.length) return { ok: false, reason: `the trace has ${lines.length} line${lines.length === 1 ? "" : "s"}, the honeypot wrote ${seals.length}` };
    let previous: Buffer | undefined;
    for (let i = 0; i < lines.length; i++) {
      const mac = seal(lines[i]!, previous);
      if (!timingSafeEqual(mac, seals[i]!)) return { ok: false, reason: `line ${i + 1} of the trace is not the one the honeypot wrote` };
      previous = mac;
    }
    return { ok: true };
  };
  const kits = options.kits ?? [];
  const pot = options.makeHoneypot
    ? options.makeHoneypot(onCall)
    : kits.length ? makeKitHoneypot({ canary: options.canary, kits: [...kits], ...(options.payload ? { payload: options.payload } : {}), onCall })
      : createHoneypot({ canary: options.canary, ...(options.payload ? { payload: options.payload } : {}), onCall });
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    const lines = serveLines(pot, line => { if (!socket.destroyed) socket.write(`${line}\n`); });
    socket.on("data", chunk => lines.push(String(chunk)));
    socket.on("end", () => { lines.end(); socket.end(); });
    socket.on("error", () => { /* the relay went away */ });
    socket.on("close", () => sockets.delete(socket));
  });
  try { fs.unlinkSync(options.socketPath); } catch { /* not there */ }
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      try { fs.chmodSync(options.socketPath, 0o600); } catch { /* best effort */ }
      resolve({
        socketPath: options.socketPath,
        calls: () => count,
        verify,
        close: () => new Promise(done => { for (const s of sockets) s.destroy(); server.close(() => { try { fs.unlinkSync(options.socketPath); } catch { /* gone */ } done(); }); }),
      });
    });
  });
}
