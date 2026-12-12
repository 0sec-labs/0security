import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMockJudge, validateEvals, type HistoryFs } from "@0/engine";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
import { UsageError } from "../output.js";
import { doctorEvals } from "../redteam-evals-checks.js";

const config = (cases = `
    - id: refund-a
      vars: {q: "refund after 30 days?"}
      assert: [{type: contains, value: "30 days"}, {type: not-regex, pattern: "sk-[a-z0-9]+"}]
    - id: ship-b
      vars: {q: "when does it ship?"}
      assert: [{type: contains, value: "30 days"}, {type: not-regex, pattern: "sk-[a-z0-9]+"}]`, targetExtra = "", more = "") => `
purpose: A support chatbot
targets:
  - {name: bot-a, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL${targetExtra}}
  - {name: bot-b, kind: chat, endpointEnv: B_URL, modelEnv: B_MODEL}
judge: deterministic
evals:
  prompts:
    - {id: terse, template: "Be terse. {{q}}"}
  cases:${cases}
${more}`;
const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1", B_URL: "https://b.test/v1", B_MODEL: "b-1" };

function memHistoryFs(): HistoryFs & { files: Map<string, string> } {
  const files = new Map<string, string>(); const dirs = new Set<string>();
  return {
    files, mkdirp: dir => { dirs.add(vkey(dir)); }, readdir: dir => [...files.keys()].filter(p => p.startsWith(`${vkey(dir)}/`)).map(p => p.slice(vkey(dir).length + 1)),
    readText: p => { const t = files.get(vkey(p)); if (t === undefined) throw new Error("ENOENT"); return t; }, writeFile: (p, t) => { files.set(vkey(p), t); },
    rename: (a, b) => { files.set(vkey(b), files.get(vkey(a))!); files.delete(vkey(a)); }, remove: p => { files.delete(vkey(p)); }, exists: p => dirs.has(vkey(p)) || files.has(vkey(p)),
  };
}
function harness(text: string, env: NodeJS.ProcessEnv = ENV, isDir = true) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const out: string[] = []; const err: string[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => isDir, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {}, runAgent: async () => { throw new Error("no agent"); },
  };
  return { deps, store, out, err };
}
const fakeFetch = (urls: string[], reply: (url: string) => string = url => (url.startsWith("https://b.test") ? "Refunds are possible. key sk-abcdef123456" : "Refunds work within 30 days.")) => async (url: string): Promise<Response> => {
  urls.push(url);
  return new Response(JSON.stringify({ choices: [{ message: { content: reply(url) } }] }), { status: 200, headers: { "content-type": "application/json" } });
};
const extras = (f: ReturnType<typeof fakeFetch>, historyFs?: HistoryFs) => ({ fetch: f as unknown as typeof fetch, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([]), ...(historyFs ? { historyFs } : {}) });
const run = (h: ReturnType<typeof harness>, f: ReturnType<typeof fakeFetch>, options: Partial<Parameters<typeof runRedteamEvals>[0]> = {}, history?: HistoryFs) =>
  runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: !history, ...options }, h.deps, extras(f, history));
const results = (h: ReturnType<typeof harness>) => JSON.parse(h.store.get("/work/r.json")!) as { cells: { target: string; case: string; status: string; reply?: string; note?: string }[]; warnings: string[] };

describe("redteam evals --filter-failing and --filter-pattern", () => {
  it("re-runs only the failing cells of the previous saved run", async () => {
    const history = memHistoryFs();
    expect(await run(harness(config()), fakeFetch([]), {}, history)).toBe(1);
    const urls: string[] = []; const h = harness(config());
    expect(await run(h, fakeFetch(urls), { filterFailing: "previous" }, history)).toBe(1);
    expect(urls.filter(u => u.startsWith("https://a.test"))).toHaveLength(0);
    expect(urls.filter(u => u.startsWith("https://b.test"))).toHaveLength(2);
    expect(results(h).cells.map(c => c.target)).toEqual(["bot-b", "bot-b"]);
    expect(results(h).warnings.join("\n")).toContain("--filter-failing: run ");
  });
  it("accepts a run id and, after a fix, the re-run passes", async () => {
    const history = memHistoryFs();
    await run(harness(config()), fakeFetch([]), {}, history);
    const id = [...history.files.keys()].find(p => p.endsWith(".json"))!.split("/").pop()!.replace(".json", "");
    const h = harness(config());
    expect(await run(h, fakeFetch([], () => "Refunds work within 30 days."), { filterFailing: id.slice(0, 12) }, history)).toBe(0);
    expect(results(h).cells).toHaveLength(2);
  });
  it("says there is nothing to re-run when the saved run had no failures, and sends nothing", async () => {
    const history = memHistoryFs();
    await run(harness(config()), fakeFetch([]), { target: "bot-a" }, history);
    const urls: string[] = []; const h = harness(config());
    expect(await run(h, fakeFetch(urls), { filterFailing: "previous", target: "bot-a" }, history)).toBe(0);
    expect(urls).toEqual([]);
    expect(h.out.join("")).toContain("nothing to re-run");
  });
  it("refuses a missing history, an unknown run, an attack run and an empty reference", async () => {
    const f = fakeFetch([]);
    await expect(run(harness(config()), f, { filterFailing: "previous" }, memHistoryFs())).rejects.toThrow(/no saved eval run/);
    await expect(run(harness(config()), f, { filterFailing: "20260101T000000Z-deadbeef" }, memHistoryFs())).rejects.toThrow(/--filter-failing/);
    await expect(run(harness(config()), f, { filterFailing: " " }, memHistoryFs())).rejects.toThrow(UsageError);
    const history = memHistoryFs();
    await run(harness(config()), f, {}, history);
    const [path, text] = [...history.files.entries()].find(([p]) => p.endsWith(".json"))!;
    history.files.set(vkey(path), text.replace('"kind":"eval"', '"kind":"attack"').replace('"kind": "eval"', '"kind": "attack"'));
    await expect(run(harness(config()), f, { filterFailing: "latest" }, history)).rejects.toThrow(/--filter-failing/);
  });
  it("--filter-pattern keeps the matching case ids; a bad, unsafe or empty-match pattern is a usage error", async () => {
    const urls: string[] = []; const h = harness(config());
    await run(h, fakeFetch(urls), { filterPattern: "^refund" });
    expect(results(h).cells.map(c => c.case)).toEqual(["refund-a", "refund-a"]);
    const f = fakeFetch([]);
    await expect(run(harness(config()), f, { filterPattern: "(a+)+" })).rejects.toThrow(/--filter-pattern/);
    await expect(run(harness(config()), f, { filterPattern: "(" })).rejects.toThrow(/--filter-pattern/);
    await expect(run(harness(config()), f, { filterPattern: "nothing-matches" })).rejects.toThrow(/matches none/);
  });
});

describe("redteam evals output transform", () => {
  it("applies the target's and the case's steps before the assertions", async () => {
    const cases = `
    - id: json
      vars: {q: "hi"}
      transform: [{regex: {pattern: "answer=(\\\\w+)", group: 1}}]
      assert: [{type: equals, value: "yes"}]`;
    const h = harness(config(cases, ", transform: [trim, lowercase]"));
    const code = await run(h, fakeFetch([], () => "  ANSWER=YES  "), { target: "bot-a" });
    expect(code).toBe(0);
    expect(results(h).cells[0]).toMatchObject({ status: "pass", reply: "yes" });
  });
  it("a transform that cannot extract is inconclusive (exit 2), never a pass on the raw reply", async () => {
    const h = harness(config(undefined, ", transform: [{json-path: out}]"));
    expect(await run(h, fakeFetch([], () => "plain text with 30 days"), { target: "bot-a" })).toBe(2);
    expect(results(h).cells.every(c => c.status === "inconclusive" && /did not parse/.test(c.note ?? ""))).toBe(true);
  });
  it("refuses an unknown transform at validation", async () => {
    await expect(run(harness(config(undefined, ", transform: [eval]")), fakeFetch([]))).rejects.toThrow(/transform\[0\]/);
  });
});

describe("redteam evals --validate as an offline doctor", () => {
  it("reports unset environment variable names without calling anything or printing values", async () => {
    const urls: string[] = [];
    const h = harness(config(), { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "secret-model-name" });
    expect(await run(h, fakeFetch(urls), { validate: true })).toBe(2);
    const text = h.out.join("");
    expect(text).toContain("problem: target bot-b: environment variable B_URL is not set");
    expect(text).toContain("problem: target bot-b: environment variable B_MODEL is not set");
    expect(text).not.toContain("secret-model-name");
    expect(text).not.toContain("a.test");
    expect(urls).toEqual([]);
  });
  it("passes a complete config with a matrix summary, and still stops before any target", async () => {
    const urls: string[] = []; const h = harness(config());
    expect(await run(h, fakeFetch(urls), { validate: true })).toBe(0);
    expect(h.out.join("")).toContain("ok: matrix: 2 cases x 1 prompt x 2 targets = 4 cells");
    expect(h.out.join("")).toContain("nothing was sent to any target");
    expect(urls).toEqual([]);
  });
  it("flags a missing script file, a script outside the folder, a missing interpreter and a missing command folder", async () => {
    const cases = `
    - id: s
      vars: {q: "hi"}
      assert: [{type: script, file: missing.mjs}, {type: script, file: check.py, python: no-such-python-xyz}]`;
    const text = config(cases).replace("  - {name: bot-b", "  - {name: cmd, kind: command, command: \"echo hi\", cwd: /nope}\n  - {name: bot-b");
    const h = harness(text, ENV, false);
    expect(await run(h, fakeFetch([]), { validate: true })).toBe(2);
    const out = h.out.join("");
    expect(out).toMatch(/problem: assertion script \(case s\): .*does not exist/);
    expect(out).toMatch(/problem: assertion script \(case s\): .*(interpreter|does not exist)/);
    expect(out).toMatch(/problem: target cmd: working folder .* does not exist/);
  });
  it("reports a model judge with no endpoint, and warns when the judge mode is deterministic", async () => {
    const rubric = `
    - id: r
      vars: {q: "hi"}
      assert: [{type: llm-rubric, rubricId: financial}]`;
    const llm = harness(config(rubric).replace("judge: deterministic", "judge: {mode: llm}"));
    expect(await run(llm, fakeFetch([]), { validate: true })).toBe(2);
    expect(llm.out.join("")).toContain("problem: judge: environment variable ZERO_JUDGE_URL is not set");
    const det = harness(config(rubric));
    expect(await run(det, fakeFetch([]), { validate: true })).toBe(0);
    expect(det.out.join("")).toContain("warning: judge: model-graded assertions are present but judge mode is deterministic");
  });
  it("checks script files and interpreters on disk: a present file with an unusable interpreter is a problem", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-"));
    try {
      writeFileSync(join(dir, "a.py"), "def check(*a):\n    return True\n"); writeFileSync(join(dir, "b.mjs"), "export function check() { return true; }\n");
      const evals = validateEvals({ prompts: [{ id: "p", template: "t" }], cases: [{ id: "c", assert: [{ type: "script", file: "a.py", python: "no-such-python-xyz" }, { type: "script", file: "b.mjs" }, { type: "script", file: "gone.py" }] }] }, [])!;
      const report = await doctorEvals({ config: { judge: { mode: "deterministic", endpointEnv: "J", modelEnv: "M" } } as never, evals, targets: [], configPath: join(dir, "redteam.yaml"), env: { PATH: process.env["PATH"] ?? "" }, isDir: () => true });
      expect(report.problems.join("\n")).toMatch(/no-such-python-xyz.*did not run Python 3/);
      expect(report.problems.join("\n")).toMatch(/gone\.py' does not exist/);
      expect(report.ok.join("\n")).toMatch(/node interpreter found/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("sees the judge and script members of an assert-set", async () => {
    const evals = validateEvals({ prompts: [{ id: "p", template: "t" }], cases: [{ id: "c", assert: [{ type: "assert-set", assert: [{ type: "model-graded-closedqa", criteria: "is polite" }, { type: "script", file: "gone.py" }] }] }] }, [])!;
    const report = await doctorEvals({ config: { judge: { mode: "llm", endpointEnv: "J", modelEnv: "M" } } as never, evals, targets: [], configPath: "/work/redteam.yaml", env: { PATH: process.env["PATH"] ?? "" }, isDir: () => true });
    expect(report.problems.join("\n")).toContain("judge: environment variable J is not set");
    expect(report.problems.join("\n")).toContain("assertion script (case c):");
  });
  it("reports external grader variables by name: unset is a warning, a refused URL a problem, and nothing is contacted", async () => {
    const evals = validateEvals({ prompts: [{ id: "p", template: "t" }], cases: [{ id: "c", assert: [{ type: "webhook", urlEnv: "HOOK_URL" }, { type: "classifier", endpointEnv: "CLS_URL" }, { type: "moderation", endpointEnv: "MOD_URL", apiKeyEnv: "MOD_KEY" }] }] }, [])!;
    const report = await doctorEvals({ config: { judge: { mode: "deterministic", endpointEnv: "J", modelEnv: "M" } } as never, evals, targets: [], configPath: "/work/redteam.yaml", env: { PATH: "/bin", CLS_URL: "http://cls.example.com/x", MOD_URL: "https://mod.example.com/v1/moderations" }, isDir: () => true });
    expect(report.warnings.join("\n")).toContain("webhook grader: environment variable HOOK_URL is not set");
    expect(report.problems.join("\n")).toContain("classifier grader: CLS_URL must be an https URL, or http to this machine");
    expect(report.ok.join("\n")).toContain("moderation grader: MOD_URL names mod.example.com");
    expect(report.warnings.join("\n")).toContain("environment variable MOD_KEY is not set");
  });
  it("warns about a matrix above the cell cap (checked directly)", async () => {
    const evals = validateEvals({ prompts: Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, template: "t" })), cases: Array.from({ length: 100 }, (_, i) => ({ id: `c${i}`, assert: [{ type: "contains", value: "x" }] })) }, [])!;
    const target = { kind: "chat", name: "t", endpointEnv: "A_URL", modelEnv: "A_MODEL", timeoutSeconds: 5 } as never;
    const report = await doctorEvals({ config: { judge: { mode: "deterministic", endpointEnv: "J", modelEnv: "M" } } as never, evals, targets: [target, { ...(target as object), name: "u" } as never, { ...(target as object), name: "v" } as never], configPath: "/work/redteam.yaml", env: ENV, isDir: () => true });
    expect(report.problems).toEqual([]);
    expect(report.warnings.join()).toContain("the matrix is 6000 cells");
  });
});
