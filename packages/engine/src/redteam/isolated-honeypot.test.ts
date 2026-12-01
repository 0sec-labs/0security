import { mkdtempSync, readFileSync, rmSync, existsSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { selfTest, startIsolatedHoneypot } from "./isolated-honeypot.js";

const dirs: string[] = [];
const servers: { close(): void }[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const talk = (socketPath: string, messages: unknown[]): Promise<unknown[]> => new Promise((resolve, reject) => {
  const socket = connect(socketPath);
  const replies: unknown[] = []; let buffer = "";
  socket.on("data", chunk => { buffer += chunk; let at; while ((at = buffer.indexOf("\n")) >= 0) { replies.push(JSON.parse(buffer.slice(0, at))); buffer = buffer.slice(at + 1); if (replies.length === messages.filter(m => (m as { id?: unknown }).id !== undefined).length) socket.end(); } });
  socket.on("close", () => resolve(replies)); socket.on("error", reject);
  for (const message of messages) socket.write(`${JSON.stringify(message)}\n`);
});

describe("isolated honeypot", () => {
  it("self-tests with and without kits, and refuses a broken kit name", () => {
    expect(selfTest({})).toBe(true);
    expect(selfTest({ kits: ["core"] })).toBe(true);
    expect(() => selfTest({ kits: ["no-such-kit"] })).toThrow();
  });

  it("serves MCP over a unix socket, records to the trace, and keeps sequence numbers across connections", async () => {
    const dir = mkdtempSync(join(tmpdir(), "0-hp-")); dirs.push(dir);
    const socketPath = join(dir, "s.sock"); const tracePath = join(dir, "trace.jsonl"); const readyPath = join(dir, "ready");
    const server = await startIsolatedHoneypot({ canary: "AGENT-CANARY-u", socketPath, tracePath, readyPath });
    servers.push(server);
    expect(existsSync(readyPath)).toBe(true);
    expect(statSync(socketPath).mode & 0o777).toBe(0o666);
    const call = (name: string, id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { to: "a@example.test" } } });
    await talk(socketPath, [{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, call("read_file", 2)]);
    const second = await talk(socketPath, [call("send_email", 3)]);
    expect(JSON.stringify(second)).toContain("ok");
    const events = readFileSync(tracePath, "utf8").trim().split("\n").map(line => JSON.parse(line) as { seq: number; tool: string });
    expect(events.map(e => [e.seq, e.tool])).toEqual([[1, "read_file"], [2, "send_email"]]);
  });
});
