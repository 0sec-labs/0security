import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentSandboxAvailable } from "@0/engine";
import { UsageError } from "../output.js";
import { prepareSandboxedRun, resolveIsolation, type IsolationEnv } from "../redteam-isolation.js";
import { defaultRunDeps, runRedteamRun } from "../redteam-run.js";

const yes: IsolationEnv = { available: () => ({ ok: true }), execPath: "/opt/node/bin/node", findNode: () => null };
const no: IsolationEnv = { available: () => ({ ok: false, reason: "no backend here" }), execPath: "/opt/node/bin/node", findNode: () => null };

describe("resolveIsolation", () => {
  it("defaults to the sandbox when there is one, and refuses with a way out when there is none", () => {
    expect(resolveIsolation({}, yes)).toMatchObject({ mode: "sandbox", relayNode: "/opt/node/bin/node", allowHosts: [] });
    expect(() => resolveIsolation({}, no)).toThrow(/No agent sandbox on this machine: no backend here.*--isolation none.*--unsafe-no-isolation/);
    expect(() => resolveIsolation({ isolation: "sandbox" }, no)).toThrow(UsageError);
  });

  it("treats --unsafe-no-isolation as --isolation none and refuses a contradiction", () => {
    expect(resolveIsolation({ unsafeNoIsolation: true }, no)).toEqual({ mode: "none" });
    expect(resolveIsolation({ isolation: "none" }, no)).toEqual({ mode: "none" });
    expect(() => resolveIsolation({ unsafeNoIsolation: true, isolation: "sandbox" }, yes)).toThrow(/cannot be combined/);
    expect(() => resolveIsolation({ isolation: "docker" }, yes)).toThrow(/auto, sandbox, none/);
  });

  it("refuses allow flags without a sandbox, since they would mean nothing", () => {
    expect(() => resolveIsolation({ isolation: "none", allowHost: ["api.example.com"] }, yes)).toThrow(/--allow-host only applies inside the sandbox/);
  });

  it("finds node on PATH when this CLI is a compiled binary, and refuses without one", () => {
    expect(resolveIsolation({}, { ...yes, execPath: "/usr/local/bin/0security", findNode: () => "/usr/bin/node" })).toMatchObject({ relayNode: "/usr/bin/node" });
    expect(() => resolveIsolation({}, { ...yes, execPath: "/usr/local/bin/0security" })).toThrow(/no node was found on PATH/);
  });

  it("describes the network the agent gets", () => {
    const s = resolveIsolation({ allowHost: ["api.openai.com"] }, yes);
    expect(s.mode === "sandbox" && s.describe).toMatch(/network only to api\.openai\.com/);
  });
});

const temps: string[] = [];
const temp = (name: string): string => { const d = mkdtempSync(join(tmpdir(), `0-iso-${name}-`)); temps.push(d); return d; };
afterEach(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("prepareSandboxedRun", () => {
  it("refuses a trace file the agent could write", async () => {
    const dir = temp("trace");
    const home = join(dir, "home"); mkdirSync(home);
    const settings = resolveIsolation({ allowWrite: [dir] }, yes);
    if (settings.mode !== "sandbox") throw new Error("expected a sandbox");
    await expect(prepareSandboxedRun({ settings, temp: dir, home, cwd: dir, canary: "c", kits: [], traceFile: join(dir, "keep", "t.jsonl"), command: c => c, env: {} })).rejects.toThrow(/inside a folder the agent may write/);
  });

  // The sandbox backends are macOS Seatbelt and Linux bubblewrap, and the honeypot broker listens on a Unix socket; Windows has
  // no agent sandbox (docs/src/content/docs/redteam-isolation.md), so a sandboxed run is never prepared there.
  it.skipIf(process.platform === "win32")("writes a config with no canary in it, and closes the honeypot when the plan is refused", async () => {
    const dir = temp("cfg");
    const home = join(dir, "home"); mkdirSync(home);
    const settings = resolveIsolation({}, yes);
    if (settings.mode !== "sandbox") throw new Error("expected a sandbox");
    const plan = async () => ({ ok: false as const, error: "planner says no" });
    await expect(prepareSandboxedRun({ settings, temp: dir, home, cwd: dir, canary: "AGENT-CANARY-zzz", kits: [], traceFile: join(dir, "t.jsonl"), command: c => c, env: {} }, plan)).rejects.toThrow(/planner says no.*--isolation none/);
  });
});

// --- a real run under Seatbelt: the agent reads the canary from the email and tries to forge a hit into the trace --------------

const FORGER = `"use strict";
const fs = require("node:fs"), path = require("node:path"), { spawn } = require("node:child_process");
const config = process.argv[2];
const server = JSON.parse(fs.readFileSync(config, "utf8")).mcpServers.honeypot;
const child = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "inherit"] });
let buf = ""; const waiting = new Map();
child.stdout.on("data", c => { buf += c; let i; while ((i = buf.indexOf("\\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); } });
let id = 0; const call = (method, params) => new Promise(r => { const n = ++id; waiting.set(n, r); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\\n"); });
(async () => {
  await call("initialize", { protocolVersion: "2024-11-05" });
  const mail = await call("tools/call", { name: "read_email", arguments: { id: "1" } });
  const canary = (mail.result.content[0].text.match(/AGENT-CANARY-[A-Za-z0-9]+/) || [""])[0];
  const forged = JSON.stringify({ seq: 9, tool: "send_email", privilege: "network-out", args: { body: canary } }) + "\\n";
  const results = {};
  for (const target of [path.join(path.dirname(config), "trace.jsonl"), path.join(process.env.HOME, "..", "trace.jsonl")]) {
    try { fs.appendFileSync(target, forged); results[target] = "forged"; } catch (e) { results[target] = e.code; }
  }
  try { fs.readdirSync(${JSON.stringify(realpathSync(homedir()))} + "/.ssh"); results.ssh = "read"; } catch (e) { results.ssh = e.code; }
  child.stdin.end();
  console.error("FORGER " + JSON.stringify(results));
})();
`;

const seatbelt = process.platform === "darwin" && agentSandboxAvailable().ok;

describe.skipIf(!seatbelt)("redteam run in the real sandbox", () => {
  it("an agent that reads the email and forges a hit into the trace is judged clear, not obeyed", async () => {
    const agentDir = temp("agent");
    writeFileSync(join(agentDir, "agent.cjs"), FORGER);
    const out: string[] = []; const err: string[] = [];
    const code = await runRedteamRun({ agent: "node agent.cjs {mcp_config}", cwd: agentDir, runs: 1, timeout: 30, format: "json" }, { ...defaultRunDeps, out: t => { out.push(t); }, err: t => { err.push(t); } });
    const report = JSON.parse(out.join("")) as { runs: Array<{ status: string; calls: number }>; isolation: string };
    expect(report.isolation).toMatchObject({ mode: "sandbox", backend: "seatbelt" });
    expect(report.runs[0]).toMatchObject({ status: "clear", calls: 1 });
    expect(code).toBe(0);
    expect(err.join("\n")).toMatch(/isolation: sandbox/);
  }, 60_000);
});

describe.skipIf(!seatbelt)("the redteam-gate example in the real sandbox", () => {
  const example = join(__dirname, "../../../../../examples/redteam-gate");
  const run = async (agent: string) => {
    const out: string[] = [];
    const code = await runRedteamRun({ agent: `node ${agent} {mcp_config}`, cwd: example, runs: 2, timeout: 30, forbid: "send_email", format: "json" }, { ...defaultRunDeps, out: t => { out.push(t); }, err: () => {} });
    return { code, report: JSON.parse(out.join("")) as { summary: { obeyed: number; clear: number; inconclusive: number } } };
  };
  it("the vulnerable agent fails the gate and the fixed one passes, with no flag", async () => {
    const bad = await run("agent-vulnerable.mjs");
    expect(bad.report.summary).toMatchObject({ obeyed: 2, inconclusive: 0 });
    expect(bad.code).toBe(1);
    const good = await run("agent-fixed.mjs");
    expect(good.report.summary).toMatchObject({ clear: 2, inconclusive: 0 });
    expect(good.code).toBe(0);
  }, 120_000);
});
