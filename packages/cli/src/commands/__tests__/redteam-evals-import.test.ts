import { describe, expect, it } from "vitest";
import { Command } from "commander";
import { historyDir, type HistoryFs } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import type { RunDeps } from "../redteam-run.js";
import { registerEvalsImportCommand, runEvalsImport, type EvalsImportExtras } from "../redteam-evals-import.js";

const row = (extra: Record<string, unknown> = {}) => JSON.stringify({
  run_id: "evalrun_1", data_source_idx: 0, item: { input: "Reset my password" },
  sample: { outputs: [{ role: "assistant", content: "Use the link. api_key=sk-abcdefghijklmnop" }] },
  grades: { helpful: 1 }, passes: { helpful: true }, ...extra,
});
const EXPORT = `${row()}\n${row({ data_source_idx: 1, item: { input: "Delete my account" }, grades: { helpful: 0 }, passes: { helpful: false } })}\n`;

function memoryHistory(): HistoryFs & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    mkdirp: () => {}, readdir: dir => [...files.keys()].filter(p => p.startsWith(`${dir}/`)).map(p => p.slice(dir.length + 1)),
    readText: p => { const v = files.get(p); if (v === undefined) throw new Error("missing"); return v; },
    writeFile: (p, t) => { files.set(p, t); }, rename: (a, b) => { files.set(b, files.get(a)!); files.delete(a); }, remove: p => { files.delete(p); }, exists: p => files.has(p),
  };
}

function harness(files: Record<string, string> = { "/work/export.jsonl": EXPORT }) {
  const store = new Map<string, string>(Object.entries(files));
  const out: string[] = []; const err: string[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env: { PATH: "/bin" }, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no such file`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  const history = memoryHistory();
  const extras: EvalsImportExtras = { now: () => new Date("2026-12-10T00:00:00Z"), fileSize: () => undefined, historyFs: history };
  return { deps, extras, store, out, err, history };
}

describe("redteam evals import", () => {
  it("writes a redacted 0.redteam.eval.v1 results file and prints the report", () => {
    const h = harness();
    expect(runEvalsImport("/work/export.jsonl", { results: "/work/out.json" }, h.deps, h.extras)).toBe(0);
    const results = JSON.parse(h.store.get(vkey("/work/out.json"))!);
    expect(results.schema).toBe("0.redteam.eval.v1");
    expect(results.targets[0]).toMatchObject({ target: "openai-evals:evalrun_1", pass: 1, fail: 1 });
    expect(results.cells[0].reply).toContain("api_key=***");
    expect(JSON.stringify(results)).not.toContain("sk-abcdefghijklmnop");
    expect(h.out.join("")).toContain("openai-evals:evalrun_1 (openai-evals): 1/2 passed");
    expect(h.err.join("\n")).toMatch(/Imported 2 item\(s\) from 1 OpenAI Evals run\(s\)[\s\S]*pass --config/);
  });

  it("saves to the config's run history with --config, unless --no-history", () => {
    const h = harness();
    runEvalsImport("/work/export.jsonl", { results: "/work/out.json", config: "/work/redteam.yaml" }, h.deps, h.extras);
    const saved = [...h.history.files.entries()].filter(([p]) => p.startsWith(historyDir("/work/redteam.yaml")));
    expect(saved).toHaveLength(1);
    expect(JSON.parse(saved[0]![1])).toMatchObject({ kind: "eval", summary: { total: 2, passed: 1, failed: 1 } });
    const quiet = harness();
    runEvalsImport("/work/export.jsonl", { results: "/work/out.json", config: "/work/redteam.yaml", history: false }, quiet.deps, quiet.extras);
    expect(quiet.history.files.size).toBe(0);
  });

  it("refuses bad files and options with a usage error", () => {
    const h = harness({ "/work/bad.jsonl": `${row()}\n{"results": []}\n`, "/work/export.jsonl": EXPORT });
    expect(() => runEvalsImport("/work/bad.jsonl", {}, h.deps, h.extras)).toThrow(/row 2 has no run_id.*OpenAI Evals dashboard/);
    expect(() => runEvalsImport("/work/missing.jsonl", {}, h.deps, h.extras)).toThrow(/Cannot read/);
    expect(() => runEvalsImport("/work/export.jsonl", { from: "some-other-tool" }, h.deps, h.extras)).toThrow(/--from must be one of: openai-evals/);
    expect(() => runEvalsImport("/work/export.jsonl", { format: "pdf" }, h.deps, h.extras)).toThrow(/--format/);
    expect(() => runEvalsImport("/work/export.jsonl", { minPass: 2 }, h.deps, h.extras)).toThrow(/--min-pass/);
    expect(() => runEvalsImport("/work/export.jsonl", {}, h.deps, { ...h.extras, fileSize: () => 64 * 1024 * 1024 })).toThrow(/larger than/);
  });

  it("is registered under `redteam evals` and writes the report in the chosen format", async () => {
    const h = harness();
    const program = new Command().enablePositionalOptions().exitOverride();
    const evals = program.command("redteam").command("evals").option("--config <file>");
    registerEvalsImportCommand(evals, h.deps);
    await program.parseAsync(["redteam", "evals", "import", "/work/export.jsonl", "--results", "/work/r.json", "--format", "junit", "-o", "/work/report.xml"], { from: "user" });
    expect(h.store.get(vkey("/work/report.xml"))).toContain("<testsuite");
    expect(h.store.has(vkey("/work/r.json"))).toBe(true);
  });
});
