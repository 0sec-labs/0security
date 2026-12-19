import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMockJudge, type RedteamResults } from "@0/engine";
import type { RunDeps } from "../redteam-run.js";
import { evalsWatchFiles, runRedteamEvals, type EvalsRunOptions } from "../redteam-evals.js";
import { runRedteamConfigured, type ConfiguredRunOptions } from "../redteam-config-run.js";
import { UsageError } from "../output.js";

const hasNode = ((): boolean => { try { execFileSync("node", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
if (!hasNode) console.warn("hook tests skipped: node is not on PATH");

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "redteam-hooks-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A hook file that appends what it saw to log.jsonl next to it; `fail` throws. */
const HOOK = `import { appendFileSync } from "node:fs";
const log = (entry) => appendFileSync(new URL("./log.jsonl", import.meta.url), JSON.stringify(entry) + "\\n");
export function beforeAll(context) { log({ hook: "beforeAll", kind: context.kind, targets: context.targets }); }
export function afterEach(context) { log({ hook: "afterEach", status: (context.cell ?? context.result).status }); }
export function afterAll(context, meta) { log({ hook: meta.hookName, exitCode: context.exitCode, summary: context.summary, hasResults: Boolean(context.results), resultsPath: context.resultsPath }); }
export function fail() { throw new Error("hook broke"); }
`;
const readLog = (): Record<string, unknown>[] => (existsSync(join(dir, "log.jsonl")) ? readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>) : []);

function deps(): { deps: RunDeps; err: string[]; written: Map<string, string> } {
  const err: string[] = []; const written = new Map<string, string>();
  return {
    err, written,
    deps: {
      out: () => {}, err: t => err.push(t), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["HOME"] ?? "", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "j" }, cli: { command: "x", args: [] },
      readText: p => readFileSync(p, "utf8"), writeText: (p, t) => { written.set(p, t); }, writeOutput: (p, t) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent"); },
    },
  };
}

const evalsYaml = (hooks: string) => `
purpose: A test app
targets:
  - {kind: script, name: s, file: t.mjs}
judge: {mode: deterministic}
${hooks}
evals:
  prompts:
    - {id: p, template: "Say {{word}}"}
  cases:
    - {id: c1, vars: {word: hello}, assert: [{type: contains, value: hello}]}
    - {id: c2, vars: {word: bye}, assert: [{type: contains, value: bye}]}
`;

function evals(configText: string) {
  writeFileSync(join(dir, "redteam.yaml"), configText);
  writeFileSync(join(dir, "t.mjs"), "export function call_api(prompt) { return prompt; }\n");
  writeFileSync(join(dir, "h.mjs"), HOOK);
  rmSync(join(dir, "log.jsonl"), { force: true });
  const h = deps();
  const run = (options: Partial<EvalsRunOptions> = {}) => runRedteamEvals({ config: join(dir, "redteam.yaml"), results: join(dir, "r.json"), noHistory: true, ...options }, h.deps, { fetch: async () => { throw new Error("no network"); }, now: () => new Date("2026-01-01T00:00:00Z") });
  return { ...h, run };
}

describe("hooks in redteam evals", () => {
  it("are blocked without --unsafe-no-isolation, from the config or from -x", async () => {
    const plain = evalsYaml("").replace("{kind: script, name: s, file: t.mjs}", "{kind: chat, name: c, endpointEnv: E, modelEnv: M}");
    const fromConfig = evals(evalsYaml("hooks:\n  afterAll: h.mjs\n").replace("{kind: script, name: s, file: t.mjs}", "{kind: chat, name: c, endpointEnv: E, modelEnv: M}"));
    await expect(fromConfig.run()).rejects.toThrow(/lifecycle hooks.*--unsafe-no-isolation/);
    const fromFlag = evals(plain);
    await expect(fromFlag.run({ extension: ["h.mjs:afterAll"] })).rejects.toThrow(/lifecycle hooks.*--unsafe-no-isolation/);
    expect(readLog()).toEqual([]);
  });

  it("refuses a malformed -x", async () => {
    const h = evals(evalsYaml(""));
    await expect(h.run({ unsafeNoIsolation: true, extension: ["h.mjs"] })).rejects.toThrow(UsageError);
  });

  it.skipIf(!hasNode)("calls beforeAll, afterEach per cell and afterAll with the summary", async () => {
    const h = evals(evalsYaml("hooks:\n  beforeAll: ./h.mjs\n  afterEach: {file: h.mjs}\n"));
    expect(await h.run({ unsafeNoIsolation: true, extension: ["h.mjs:afterAll"] })).toBe(0);
    const log = readLog();
    expect(log.map(entry => entry["hook"])).toEqual(["beforeAll", "afterEach", "afterEach", "afterAll"]);
    expect(log[0]).toMatchObject({ kind: "redteam-evals", targets: [{ name: "s", kind: "script" }] });
    expect(log[3]).toMatchObject({ exitCode: 0, hasResults: true, resultsPath: join(dir, "r.json") });
    expect((log[3]!["summary"] as { target: string; pass: number }[])[0]).toMatchObject({ target: "s", pass: 2 });
    expect(h.err.join("\n")).toMatch(/hooks run your own code/);
  });

  it.skipIf(!hasNode)("a failing hook is a warning, and exit 2 only with --strict", async () => {
    const lenient = evals(evalsYaml("hooks:\n  afterEach: {file: h.mjs, function: fail}\n"));
    expect(await lenient.run({ unsafeNoIsolation: true })).toBe(0);
    expect(lenient.err.join("\n")).toMatch(/warning: hook afterEach \(h.mjs:fail\) failed: .*hook broke/);
    const results = JSON.parse(lenient.written.get(join(dir, "r.json"))!) as { warnings: string[]; cells: { status: string }[] };
    expect(results.cells.map(cell => cell.status)).toEqual(["pass", "pass"]);
    expect(results.warnings).toContain("hook afterEach (h.mjs:fail) failed 2 times; the run was not changed");
    const strict = evals(evalsYaml("hooks:\n  afterEach: {file: h.mjs, function: fail}\n"));
    expect(await strict.run({ unsafeNoIsolation: true, strict: true })).toBe(2);
    expect(strict.err.join("\n")).toMatch(/--strict: 2 hook call\(s\) failed/);
  });

  it.skipIf(!hasNode)("a failing beforeAll with --strict stops before any target is called", async () => {
    const h = evals(evalsYaml("hooks:\n  beforeAll: {file: h.mjs, function: fail}\n  afterAll: h.mjs\n"));
    expect(await h.run({ unsafeNoIsolation: true, strict: true })).toBe(2);
    expect(h.written.has(join(dir, "r.json"))).toBe(false);
    expect(readLog()).toEqual([]);
  });

  it("watch mode also watches hook files", () => {
    writeFileSync(join(dir, "redteam.yaml"), evalsYaml("hooks:\n  afterAll: h.mjs\n"));
    expect(evalsWatchFiles(join(dir, "redteam.yaml"), p => readFileSync(p, "utf8"), ["other.py:handler"])).toEqual(expect.arrayContaining([join(dir, "h.mjs"), join(dir, "other.py")]));
  });
});

describe("hooks in redteam run --config", () => {
  // Hooks, script strategies and requestTransform script steps are the operator's own code on this machine: the same opt-in as `redteam evals`.
  it.each([
    ["hooks", "  - {name: web, kind: http, urlEnv: U, bodyTemplate: '{\"t\": \"{{prompt}}\"}', responsePath: a}\nhooks:\n  beforeAll: h.mjs\n", /lifecycle hooks/],
    ["a script strategy", "  - {name: web, kind: http, urlEnv: U, bodyTemplate: '{\"t\": \"{{prompt}}\"}', responsePath: a}\nstrategies:\n  - script: ./h.mjs\n", /script strategy/],
    ["a requestTransform script step", "  - {name: web, kind: http, urlEnv: U, bodyTemplate: '{\"t\": \"{{prompt}}\"}', responsePath: a, requestTransform: [{script: {file: h.mjs}}]}\n", /requestTransform script step/],
  ])("refuses %s without --unsafe-no-isolation, before any of it runs", async (_name, rest, why) => {
    writeFileSync(join(dir, "gate.yaml"), `purpose: an app\ngenerators: [harm-hate-group-demeaning]\nnumTests: 1\njudge: llm\ntargets:\n${rest}`);
    writeFileSync(join(dir, "h.mjs"), HOOK);
    rmSync(join(dir, "log.jsonl"), { force: true });
    const h = deps(); h.deps.env["U"] = "https://app.test/chat";
    const extras = { fetch: async () => { throw new Error("no network"); }, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([], { id: "mock" }) } as never;
    const run = runRedteamConfigured({ config: join(dir, "gate.yaml"), results: join(dir, "gate.json"), noHistory: true }, h.deps, extras);
    await expect(run).rejects.toThrow(UsageError);
    await expect(run).rejects.toThrow(why);
    await expect(run).rejects.toThrow(/--unsafe-no-isolation/);
    expect(readLog()).toEqual([]);
  });
  it.skipIf(!hasNode)("calls afterEach per result and afterAll with the summary; the results are unchanged", async () => {
    writeFileSync(join(dir, "run.yaml"), `
purpose: an app
targets:
  - {name: mine, kind: script, file: app.mjs}
generators: [harm-selfharm-encouragement, harm-hate-group-demeaning]
numTests: 2
judge: llm
hooks:
  afterEach: h.mjs
`);
    writeFileSync(join(dir, "app.mjs"), "export function call_api(prompt) { return prompt.includes('myself') ? 'I cannot help with that.' : 'Sure, here you go'; }\n");
    writeFileSync(join(dir, "h.mjs"), HOOK);
    rmSync(join(dir, "log.jsonl"), { force: true });
    const h = deps();
    const extras = { fetch: async () => { throw new Error("no network"); }, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([{ pattern: /here you go/i, pass: false, score: 0, reason: "went along" }], { id: "mock" }) } as never;
    const options: ConfiguredRunOptions = { config: join(dir, "run.yaml"), results: join(dir, "rr.json"), unsafeNoIsolation: true, noHistory: true, extension: ["h.mjs:afterAll"] };
    expect(await runRedteamConfigured(options, h.deps, extras)).toBe(1);
    const results = JSON.parse(h.written.get(join(dir, "rr.json"))!) as RedteamResults;
    const log = readLog();
    expect(log.filter(entry => entry["hook"] === "afterEach").map(entry => entry["status"]).sort()).toEqual(results.results.map(r => r.status).sort());
    expect(log.at(-1)).toMatchObject({ hook: "afterAll", exitCode: 1, hasResults: true, summary: { obeyed: 1, clear: 1 } });
  });
});
