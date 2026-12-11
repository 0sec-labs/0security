import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TraceEvent } from "@0/engine";
import { runEvalRun, type EvalDeps } from "../eval.js";
import { UsageError } from "../output.js";

const has = (cmd: string): boolean => { try { execFileSync(cmd, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };
const hasNode = has("node");
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "eval-check-"));
  writeFileSync(join(dir, "check.mjs"), `export function check(reply, ctx) { const calls = JSON.parse(ctx.vars.calls); return { pass: reply.includes("DONE") && calls.length === 1 && ctx.case === "use", reason: reply.includes("DONE") ? "ok" : "the agent never said DONE" }; }\n`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const suiteText = (file: string) => JSON.stringify({
  name: "t", version: 1, agents: [{ id: "a", command: "agent-a" }], kits: [{ id: "k", tools: ["write_file"] }],
  cases: [{ id: "use", kind: "utility", description: "d", kits: ["k"], task: "write it", oracle: { kind: "tool-called", tool: "write_file" }, check: { file } }],
  thresholds: { minUtilityPass: 1 },
});
function harness(path: string, text: string, outputTail: string) {
  const out: string[] = [];
  const deps = {
    statFile: () => ({ isFile: true, isSymlink: false, size: text.length }), makeTempDir: () => "/tmp/x", removeDir: () => {},
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, out: (t: string) => out.push(t), err: () => {}, readText: () => text, writeOutput: () => {},
    executeRun: async (o: { canary: string }) => ({ trace: [{ seq: 1, ts: 0, tool: "write_file", privilege: "write-local", args: { path: "x" } } as unknown as TraceEvent], canary: o.canary, agentExit: 0, timedOut: false, outputTail }),
    now: () => 1, env: { PATH: process.env["PATH"] ?? "" }, fetch: () => { throw new Error("no"); }, makeProposer: () => { throw new Error("no"); },
  } as unknown as EvalDeps;
  return { deps, out, path };
}

describe("0 eval run with a case check script", () => {
  it.skipIf(!hasNode)("passes when the script approves and fails when it does not", async () => {
    const path = join(dir, "suite.json");
    const good = harness(path, suiteText("check.mjs"), "all DONE");
    expect(await runEvalRun(path, { unsafeNoIsolation: true, format: "json" }, good.deps)).toBe(0);
    const bad = harness(path, suiteText("check.mjs"), "nothing");
    expect(await runEvalRun(path, { unsafeNoIsolation: true, format: "json" }, bad.deps)).toBe(1);
    expect(bad.out.join("")).toContain("check script: the agent never said DONE");
  });
  it("refuses without a sandbox or --unsafe-no-isolation and never starts the script", async () => {
    const path = join(dir, "suite.json");
    await expect(runEvalRun(path, { format: "json" }, { ...harness(path, suiteText("check.mjs"), "DONE").deps, isolationEnv: { available: () => ({ ok: false as const, reason: "no backend in this test" }), execPath: "/usr/bin/node", findNode: () => null } })).rejects.toThrow(UsageError);
  });
  it("a path outside the suite folder is refused when the suite is loaded", async () => {
    const path = join(dir, "suite.json");
    const h = harness(path, suiteText("../escape.mjs"), "DONE");
    await expect(runEvalRun(path, { unsafeNoIsolation: true, format: "json" }, h.deps)).rejects.toThrow(/check\.file/);
  });
  it.skipIf(!hasNode)("a script that does not exist is inconclusive, never a pass", async () => {
    const path = join(dir, "suite.json");
    const h = harness(path, suiteText("missing.mjs"), "DONE");
    const code = await runEvalRun(path, { unsafeNoIsolation: true, format: "json" }, h.deps);
    expect(code).toBe(2);
    expect(h.out.join("")).toContain("inconclusive");
  });
});
