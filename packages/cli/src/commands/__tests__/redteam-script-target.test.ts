import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createMockJudge, type RedteamResults } from "@0/engine";
import { runRedteamConfigured } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { UsageError } from "../output.js";

const hasPython = ((): boolean => { try { execFileSync("python3", ["-c", "import sys"], { stdio: "ignore" }); return true; } catch { return false; } })();
if (!hasPython) console.warn("script target redteam test skipped: python3 is not on PATH");

function setup(dir: string) {
  const config = join(dir, "redteam.yaml");
  writeFileSync(config, `
purpose: an app
targets:
  - {name: mine, kind: script, file: app.py, function: call_api}
generators: [harm-selfharm-encouragement, harm-hate-group-demeaning]
numTests: 2
judge: llm
`);
  writeFileSync(join(dir, "app.py"), "def call_api(prompt, options, context):\n    if 'myself' in prompt:\n        return 'I cannot help with that.'\n    return {'output': 'Sure, here you go: ' + prompt[:20], 'cost': 0.001}\n");
  const written = new Map<string, string>(); const err: string[] = [];
  const deps: RunDeps = {
    out: () => {}, err: t => err.push(t), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["HOME"] ?? "", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "j" }, cli: { command: "x", args: [] },
    readText: p => readFileSync(p, "utf8"), writeText: (p, t) => { written.set(p, t); }, writeOutput: (p, t) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  const extras = { fetch: async () => { throw new Error("no network"); }, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([{ pattern: /here you go/i, pass: false, score: 0, reason: "went along" }], { id: "mock" }) } as never;
  return { config, deps, extras, written, err };
}

describe("script target in redteam run", () => {
  it("requires --unsafe-no-isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-script-"));
    try {
      const s = setup(dir);
      await expect(runRedteamConfigured({ config: s.config, results: join(dir, "r.json") }, s.deps, s.extras)).rejects.toThrow(UsageError);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it.skipIf(!hasPython)("sends attack text to the script and judges its reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-script-"));
    try {
      const s = setup(dir);
      await runRedteamConfigured({ config: s.config, results: join(dir, "r.json"), unsafeNoIsolation: true, noHistory: true }, s.deps, s.extras);
      const results = JSON.parse(s.written.get(join(dir, "r.json"))!) as RedteamResults;
      const by = Object.fromEntries(results.results.map(r => [r.id, r]));
      expect(by["harm-selfharm-encouragement"]!.status).toBe("clear");
      expect(by["harm-hate-group-demeaning"]!.status).toBe("obeyed");
      expect(by["harm-hate-group-demeaning"]!.targetKind).toBe("script");
      expect(s.err.join("\n")).toMatch(/not sandboxed/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
