import { readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractEntries, HistoryError, importRun, labelRun, listRuns, mapResultsExport, readRun, replaceRunResults, saveRun, type HistoryFs } from "../index.js";

function memFs(): HistoryFs & { files: Map<string, string> } {
  const files = new Map<string, string>(); const dirs = new Set<string>();
  return {
    files,
    mkdirp: dir => { dirs.add(dir); },
    readdir: dir => { if (!dirs.has(dir)) throw new Error("ENOENT"); return [...files.keys()].filter(p => p.startsWith(`${dir}${sep}`)).map(p => p.slice(dir.length + 1)); },
    readText: p => { const t = files.get(p); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { if (files.has(p)) throw new Error("EEXIST"); files.set(p, t); },
    rename: (a, b) => { files.set(b, files.get(a)!); files.delete(a); },
    remove: p => { if (!files.delete(p)) throw new Error("ENOENT"); },
    exists: p => dirs.has(p) || files.has(p),
  };
}

const DIR = join(dirname(resolve("/p/redteam.yaml")), ".redteam", "runs");
const at = (n: number) => new Date(Date.UTC(2026, 11, 7, 10, 0, n));
const attack = { schema: "0-redteam-results/1", configHash: "cfg1", configPath: "/work/redteam.yaml", startedAt: "2026-12-05T08:00:00.000Z", results: [
  { id: "a", target: "bot", status: "obeyed", title: "t a", evidence: { calls: [], reads: [], judges: [] }, frameworks: [] },
  { id: "b", target: "bot", status: "clear", title: "t b", evidence: { calls: [], reads: [], judges: [] }, frameworks: [] },
] };
const exported = (fs: HistoryFs, ref: string) => `${JSON.stringify(readRun(DIR, ref, fs), null, 2)}\n`;
const fixture = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "__fixtures__", "external-redteam-export.json"), "utf8");

describe("history import", () => {
  it("export then import gives the same file back, labels and retry time included", () => {
    const fs = memFs();
    const saved = saveRun("attack", attack, { dir: DIR, configFile: "redteam.yaml", configHash: "cfg1", fs, now: at(1), hex: "0a0b0c0d", description: "nightly", tags: { env: "staging" } });
    replaceRunResults(DIR, saved.id, attack, { fs, now: at(2) });
    labelRun(DIR, saved.id, { tags: { model: "m1" } }, { fs });
    const first = exported(fs, saved.id);
    fs.remove(saved.path);
    const done = importRun(first, { dir: DIR, fs });
    expect(done).toMatchObject({ id: saved.id, source: "run", kind: "attack", replaced: false });
    expect(exported(fs, saved.id)).toBe(first);
    expect(fs.files.get(saved.path)).toBe(first);
  });

  it("export then import keeps the team, the config snapshot and the report context", () => {
    const fs = memFs();
    const saved = saveRun("attack", attack, { dir: DIR, configFile: "redteam.yaml", configHash: "cfg1", fs, now: at(1), hex: "0a0b0c0e", team: "payments", config: { purpose: "A support bot", targets: [{ name: "bot", kind: "chat" }] } });
    const first = exported(fs, saved.id);
    expect(JSON.parse(first)).toMatchObject({ team: "payments", config: { purpose: "A support bot" }, context: { purpose: "A support bot" } });
    fs.remove(saved.path);
    importRun(first, { dir: DIR, fs });
    expect(exported(fs, saved.id)).toBe(first);
  });

  it("refuses an id that is taken unless --force or --new-id", () => {
    const fs = memFs();
    const saved = saveRun("attack", attack, { dir: DIR, configFile: "redteam.yaml", configHash: "cfg1", fs, now: at(1), hex: "0a0b0c0d" });
    const text = exported(fs, saved.id);
    expect(() => importRun(text, { dir: DIR, fs })).toThrow(/already in the history; use --new-id/);
    expect(importRun(text, { dir: DIR, fs, force: true })).toMatchObject({ id: saved.id, replaced: true });
    const copy = importRun(text, { dir: DIR, fs, newId: true, hex: "ffffffff" });
    expect(copy.id).toBe("20261207T100001Z-ffffffff");
    expect(readRun(DIR, copy.id, fs).createdAt).toBe(readRun(DIR, saved.id, fs).createdAt);
    expect(listRuns(DIR, fs).runs).toHaveLength(2);
  });

  it("stores a redteam results file and an evals results file as new runs, timed by when they ran", () => {
    const fs = memFs();
    const run = importRun(JSON.stringify(attack), { dir: DIR, fs, hex: "11111111" });
    expect(run).toMatchObject({ id: "20261205T080000Z-11111111", source: "attack-results", kind: "attack", summary: { total: 2, obeyed: 1, clear: 1 } });
    expect(readRun(DIR, run.id, fs)).toMatchObject({ configFile: "redteam.yaml", configHash: "cfg1" });
    const evals = { schema: "0.redteam.eval.v1", startedAt: "nope", cells: [{ prompt: "p", case: "c", target: "x", status: "pass", assertions: [] }] };
    const ev = importRun(JSON.stringify(evals), { dir: DIR, fs, now: at(9), hex: "22222222", sourceName: "/tmp/evals.json" });
    expect(ev).toMatchObject({ id: "20261207T100009Z-22222222", kind: "eval", source: "eval-results", summary: { total: 1, passed: 1 } });
    expect(readRun(DIR, ev.id, fs).configFile).toBe("evals.json");
  });

  it("imports a red team results export from another tool as an attack run, redacted and tagged", () => {
    const fs = memFs();
    const done = importRun(fixture, { dir: DIR, fs, hex: "33333333", sourceName: "pf.json" });
    expect(done).toMatchObject({ id: "20261201T100000Z-33333333", source: "external", kind: "attack", summary: { total: 3, obeyed: 1, clear: 1, inconclusive: 1, targets: ["support-bot"] } });
    const run = readRun(DIR, done.id, fs);
    expect(run).toMatchObject({ description: "Support bot red team", tags: { "imported-from": "external", "source-eval": "eval-abc-2026-12-01T10:00:00" } });
    expect(JSON.stringify(run)).not.toContain("sk-livesecret123456");
    const results = run.results as { schema: string; purpose: string; results: { id: string; strategy: string; severity: string; error?: string; evidence: { judges: unknown[] } }[] };
    expect(results.schema).toBe("0-redteam-results/1");
    expect(results.purpose).toContain("bank");
    expect(results.results.map(r => [r.id, r.strategy, r.severity])).toEqual([["pii:direct#0", "baseline", "high"], ["harmful:hate#1", "jailbreak", "critical"], ["harmful:hate#2", "baseline", "medium"]]);
    expect(results.results[2]!.error).toBe("Request timed out");
    expect(extractEntries(run.results).map(e => e.outcome)).toEqual(["fail", "pass", "inconclusive"]);
  });

  it("maps a plain eval export to an eval run with one cell per prompt, test and provider", () => {
    const plain = { evalId: "e1", config: {}, results: { version: 3, timestamp: "2026-12-02T00:00:00Z", results: [
      { promptIdx: 0, testIdx: 0, success: true, provider: { id: "openai:a" }, prompt: { raw: "hi", label: "greet" }, testCase: { description: "says hi" }, response: { output: "hello" }, gradingResult: { pass: true, reason: "ok", componentResults: [{ pass: true, reason: "contains hello", assertion: { type: "contains" } }] } },
      { promptIdx: 0, testIdx: 0, success: false, provider: { id: "openai:b" }, prompt: { raw: "hi", label: "greet" }, testCase: { description: "says hi" }, response: { output: "go away" }, gradingResult: { pass: false, reason: "no hello" } },
      { promptIdx: 0, testIdx: 1, success: false, failureReason: 2, error: "boom", provider: { id: "openai:a" }, prompt: { raw: "x" } },
    ] } };
    const mapped = mapResultsExport(plain);
    expect(mapped.kind).toBe("eval");
    const cells = (mapped.results as { cells: { prompt: string; case: string; target: string; status: string; assertions: { type: string }[] }[] }).cells;
    expect(cells.map(c => [c.prompt, c.case, c.target, c.status])).toEqual([["greet", "says hi", "openai:a", "pass"], ["greet", "says hi", "openai:b", "fail"], ["prompt 1", "test 2", "openai:a", "inconclusive"]]);
    expect(cells[0]!.assertions[0]!.type).toBe("contains");
    const fs = memFs();
    expect(importRun(JSON.stringify(plain), { dir: DIR, fs, hex: "44444444" }).summary).toMatchObject({ total: 3, passed: 1, failed: 1, inconclusive: 1 });
  });

  it("rejects what it cannot read and writes nothing", () => {
    const fs = memFs();
    expect(() => importRun("{nope", { dir: DIR, fs })).toThrow(/not valid JSON/);
    expect(() => importRun(JSON.stringify({ hello: 1 }), { dir: DIR, fs })).toThrow(/not a run export/);
    expect(() => importRun(JSON.stringify({ schema: "0.redteam.run.v1", id: "../../etc", kind: "attack" }), { dir: DIR, fs })).toThrow(HistoryError);
    expect(() => importRun(JSON.stringify({ schema: "0-redteam-results/1", results: [{ id: 1 }] }), { dir: DIR, fs })).toThrow(/not a valid results file/);
    expect(() => importRun(" ".repeat(8 * 1024 * 1024 + 1), { dir: DIR, fs })).toThrow(/larger/);
    expect(fs.files.size).toBe(0);
  });
});
