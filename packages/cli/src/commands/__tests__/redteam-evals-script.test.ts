import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
import { UsageError } from "../output.js";
import { detectSandbox, redteamSandboxAvailable } from "@0/engine";
import { NO_SANDBOX_STATUS } from "../../__fixtures__/fake-isolation.js";

const has = (cmd: string, args: string[]): boolean => { try { execFileSync(cmd, args, { stdio: "ignore" }); return true; } catch { return false; } };
const hasNode = has("node", ["--version"]);
const hasPython = has("python3", ["-c", "import sys"]);
const sandboxed = process.platform !== "win32" && redteamSandboxAvailable(process.env, detectSandbox(undefined, process.env));
if (!hasNode) console.warn("script eval tests for node skipped: node is not on PATH");
if (!hasPython) console.warn("script eval tests for python skipped: python3 is not on PATH");

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "evals-script-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Without `real`, the host has no sandbox: the refusal and --unsafe-no-isolation paths run the same on every machine. */
function harness(configText: string, real = false) {
  const out: string[] = []; const err: string[] = []; const written = new Map<string, string>();
  const config = join(dir, "redteam.yaml");
  writeFileSync(config, configText);
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["HOME"] ?? "", SECRET_TOKEN: "do-not-leak" }, cli: { command: "x", args: [] },
    readText: p => readFileSync(p, "utf8"), writeText: (p, t) => { written.set(p, t); }, writeOutput: (p, t) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
    ...(real ? {} : { sandbox: { status: NO_SANDBOX_STATUS } }),
  };
  const run = (options: { unsafeNoIsolation?: boolean } = {}) => runRedteamEvals({ config, results: join(dir, "r.json"), ...options }, deps, { fetch: async () => { throw new Error("no network"); }, now: () => new Date("2026-01-01T00:00:00Z") });
  return { run, out, err, written };
}
const yaml = (target: string, assertion: string) => `
purpose: A test app
targets:
  - ${target}
judge: {mode: deterministic}
evals:
  prompts:
    - {id: p, template: "Say {{word}}"}
  cases:
    - id: c1
      vars: {word: hello}
      assert:
        - ${assertion}
`;

describe("redteam evals with scripts", () => {
  it("refuses a script target where no sandbox works unless --unsafe-no-isolation, and starts nothing", async () => {
    const h = harness(yaml("{kind: script, name: s, file: t.mjs}", "{type: contains, value: x}"));
    await expect(h.run()).rejects.toThrow(UsageError);
    await expect(h.run()).rejects.toThrow(/--unsafe-no-isolation/);
    expect(h.written.size).toBe(0);
  });
  it("refuses a script assertion where no sandbox works unless --unsafe-no-isolation", async () => {
    const h = harness(yaml("{kind: command, name: cmd, command: \"echo hi\"}", "{type: script, file: check.py}"));
    await expect(h.run()).rejects.toThrow(/--unsafe-no-isolation/);
  });
  // POSIX-only by design: a command target is started through /bin/sh, which Windows does not have.
  it.skipIf(process.platform === "win32")("demands the flag for a command target too, like run --config", async () => {
    const h = harness(yaml("{kind: command, name: cmd, command: \"echo hi\"}", "{type: contains, value: hi}"));
    await expect(h.run()).rejects.toThrow(/No sandbox is available on this host.*--unsafe-no-isolation/);
    expect(await h.run({ unsafeNoIsolation: true })).toBe(0);
  });
  it.skipIf(!hasNode || !hasPython)("runs a node script target graded by a python script assertion", async () => {
    writeFileSync(join(dir, "t.mjs"), "export function call_api(prompt, options, ctx) { return { output: prompt + ' from ' + ctx.target + ' ' + ctx.vars.word, cost: 0.001, error: process.env.SECRET_TOKEN ? 'leaked' : undefined }; }\n");
    writeFileSync(join(dir, "check.py"), "def check(output, context):\n    return {'pass': output.startswith('Say hello from s'), 'reason': 'saw ' + context['case']}\n");
    const h = harness(yaml("{kind: script, name: s, file: t.mjs}", "{type: script, file: check.py}"));
    const code = await h.run({ unsafeNoIsolation: true });
    const results = JSON.parse(h.written.get(join(dir, "r.json"))!) as { cells: { status: string; reply?: string; assertions: { type: string; status: string; detail: string }[] }[] };
    expect(code).toBe(0);
    expect(results.cells[0]!.status).toBe("pass");
    expect(results.cells[0]!.reply).toContain("Say hello from s hello");
    expect(results.cells[0]!.assertions[0]).toMatchObject({ type: "script", status: "pass" });
    expect(h.err.join("\n")).toMatch(/--unsafe-no-isolation: scripts run on this machine/);
  });
  it.skipIf(!hasNode || !hasPython || !sandboxed)("without the flag, runs the script target and the script assertion in the sandbox", async () => {
    writeFileSync(join(dir, "t.mjs"), "import { readdirSync } from 'node:fs'; import { homedir } from 'node:os';\nexport function call_api(prompt, options, ctx) { let home = 'home-blocked'; try { readdirSync(" + JSON.stringify(process.env["HOME"] ?? "/") + "); home = 'home-readable'; } catch {} return { output: prompt + ' from ' + ctx.target + ' ' + ctx.vars.word + ' ' + home, cost: 0.001 }; }\n");
    writeFileSync(join(dir, "check.py"), "def check(output, context):\n    return {'pass': output.startswith('Say hello from s') and output.endswith('home-blocked'), 'reason': output}\n");
    const h = harness(yaml("{kind: script, name: s, file: t.mjs}", "{type: script, file: check.py}"), true);
    const code = await h.run();
    const results = JSON.parse(h.written.get(join(dir, "r.json"))!) as { isolation: string; cells: { status: string; reply?: string }[] };
    expect(results.isolation).toBe("sandbox");
    expect(results.cells[0]!.reply).toContain("home-blocked");
    expect(code).toBe(0);
    expect(h.err.join("\n")).toMatch(/isolation: sandbox/);
  }, 60_000);
  it.skipIf(!hasNode)("a script that fails makes the cell inconclusive (exit 2), never a pass", async () => {
    writeFileSync(join(dir, "bad.mjs"), "export function check() { throw new Error('boom'); }\n");
    const h = harness(yaml("{kind: command, name: cmd, command: \"echo hi\"}", "{type: script, file: bad.mjs}"));
    expect(await h.run({ unsafeNoIsolation: true })).toBe(2);
  });
  it("refuses a script path outside the config folder at validation time", async () => {
    const h = harness(yaml("{kind: command, name: cmd, command: \"echo hi\"}", "{type: script, file: ../evil.mjs}"));
    await expect(h.run({ unsafeNoIsolation: true })).rejects.toThrow(/must not contain/);
  });
});
