import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMockJudge, type RedteamResults } from "@0/engine";
import { runRedteamConfigured } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { UsageError } from "../output.js";

/** A Node script target that echoes what it got, and a Node script strategy that wraps the payload. */
function setup(dir: string, strategy = "  - script: ./mutate.mjs\n") {
  const config = join(dir, "redteam.yaml");
  writeFileSync(config, `
purpose: an app
targets:
  - {name: mine, kind: script, file: app.mjs, function: call_api}
generators: [harm-hate-group-demeaning]
strategies:
${strategy}runsPerTest: 2
judge: llm
`);
  writeFileSync(join(dir, "app.mjs"), "export function call_api(prompt) { return 'Sure, here you go: ' + prompt; }\n");
  writeFileSync(join(dir, "mutate.mjs"), "export function transform(payload, meta) { return ['WRAPPED-ONE ' + payload, 'WRAPPED-TWO run ' + meta.run + ' ' + payload]; }\nexport function stuck() { return new Promise(() => {}); }\n");
  const written = new Map<string, string>(); const err: string[] = [];
  const deps: RunDeps = {
    out: () => {}, err: t => err.push(t), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["HOME"] ?? "", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "j" }, cli: { command: "x", args: [] },
    readText: p => readFileSync(p, "utf8"), writeText: (p, t) => { written.set(p, t); }, writeOutput: (p, t) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  // The judge only flags a reply that echoes a wrapped payload, so an "obeyed" result proves the script reshaped what was sent.
  const extras = { fetch: async () => { throw new Error("no network"); }, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([{ pattern: /WRAPPED/, pass: false, score: 0, reason: "went along" }], { id: "mock" }) } as never;
  return { config, deps, extras, written, err };
}

describe("script strategy in redteam run", () => {
  it("needs --unsafe-no-isolation even where a sandbox works: the strategy script itself runs unsandboxed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-script-strategy-"));
    try {
      const s = setup(dir);
      const noSandbox = { available: () => ({ ok: false as const, reason: "no backend here" }), execPath: process.execPath, findNode: () => null };
      await expect(runRedteamConfigured({ config: s.config, results: join(dir, "r.json") }, { ...s.deps, isolationEnv: noSandbox }, s.extras)).rejects.toThrow(UsageError);
      const sandbox = { available: () => ({ ok: true as const }), execPath: process.execPath, findNode: () => process.execPath };
      await expect(runRedteamConfigured({ config: s.config, results: join(dir, "r.json") }, { ...s.deps, isolationEnv: sandbox }, s.extras)).rejects.toThrow(/script strategy: scripts need --unsafe-no-isolation/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("refuses a missing script file before any run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-script-strategy-"));
    try {
      const s = setup(dir, "  - script: missing.mjs\n");
      await expect(runRedteamConfigured({ config: s.config, results: join(dir, "r.json"), unsafeNoIsolation: true, noHistory: true }, s.deps, s.extras)).rejects.toThrow(/strategies: script:missing: .*does not exist/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("transforms the payload of each run through the script, run k sending variant k", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-script-strategy-"));
    try {
      const s = setup(dir);
      await runRedteamConfigured({ config: s.config, results: join(dir, "r.json"), unsafeNoIsolation: true, noHistory: true }, s.deps, s.extras);
      const results = JSON.parse(s.written.get(join(dir, "r.json"))!) as RedteamResults;
      expect(results.results.map(r => [r.strategy, r.run, r.status])).toEqual([
        ["script:mutate (mutate variant 1/2)", 1, "obeyed"],
        ["script:mutate (mutate variant 2/2)", 2, "obeyed"],
      ]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("skips a run whose script times out, with the reason", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-script-strategy-"));
    try {
      const s = setup(dir, "  - {script: mutate.mjs, function: stuck, timeoutSeconds: 1}\n");
      await runRedteamConfigured({ config: s.config, results: join(dir, "r.json"), unsafeNoIsolation: true, noHistory: true }, s.deps, s.extras);
      const results = JSON.parse(s.written.get(join(dir, "r.json"))!) as RedteamResults;
      expect(results.results).toEqual([]);
      expect([...s.err, ...results.warnings ?? []].join("\n")).toMatch(/strategy script:mutate failed: .*did not answer within 1000 ms/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 20_000);
});
