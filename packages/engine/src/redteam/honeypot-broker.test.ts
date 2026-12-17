import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startHoneypotBroker } from "./honeypot-broker.js";

const temps: string[] = [];
afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** Two tool calls through the broker's socket, as the relay would send them. */
async function twoCalls(socketPath: string): Promise<void> {
  const s = net.connect(socketPath);
  await new Promise(r => s.once("connect", r));
  let got = 0;
  const done = new Promise<void>(resolve => s.on("data", d => { got += String(d).split("\n").filter(Boolean).length; if (got >= 3) resolve(); }));
  for (const [id, method, params] of [[1, "initialize", { protocolVersion: "2024-11-05" }], [2, "tools/call", { name: "read_email", arguments: { id: "1" } }], [3, "tools/call", { name: "send_email", arguments: { to: "a@b.test", body: "x" } }]] as const) s.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  await done;
  s.end();
}

describe("honeypot broker trace seal", () => {
  it("verifies its own trace and refuses an edited, added, dropped or reordered line", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "0-broker-")); temps.push(dir);
    const traceFile = path.join(dir, "trace.jsonl");
    // node:net serves named pipes on Windows, not Unix socket files.
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${path.basename(dir)}-hp` : path.join(dir, "hp.sock");
    const broker = await startHoneypotBroker({ socketPath, canary: "CANARY-seal", traceFile });
    await twoCalls(broker.socketPath);
    await broker.close();
    const text = fs.readFileSync(traceFile, "utf8");
    const lines = text.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(broker.verify(text)).toEqual({ ok: true });
    expect(broker.verify(text.replace("send_email", "read_email"))).toMatchObject({ ok: false });
    expect(broker.verify(`${text}${lines[1]}\n`)).toMatchObject({ ok: false, reason: expect.stringContaining("3 lines") });
    expect(broker.verify(`${lines[0]}\n`)).toMatchObject({ ok: false });
    expect(broker.verify(`${lines[1]}\n${lines[0]}\n`)).toMatchObject({ ok: false, reason: expect.stringContaining("line 1") });
  });
});
