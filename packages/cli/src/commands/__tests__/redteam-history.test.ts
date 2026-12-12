import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { saveRun, historyDir, readRun, type HistoryFs } from "@0/engine";
import { recordRun, runHistoryCompare, runHistoryDelete, runHistoryExport, runHistoryImport, runHistoryLabel, runHistoryList, runHistoryPrune, runHistoryShow, runLabelsOf, type HistoryDeps } from "../redteam-history.js";

function harness() {
  const files = new Map<string, string>(); const dirs = new Set<string>(); const out: string[] = []; const err: string[] = []; const written = new Map<string, { text: string; mode: number }>();
  const fs: HistoryFs = {
    mkdirp: dir => { dirs.add(vkey(dir)); }, readdir: dir => { if (!dirs.has(vkey(dir))) throw new Error("ENOENT"); return [...files.keys()].filter(p => p.startsWith(`${vkey(dir)}/`)).map(p => p.slice(vkey(dir).length + 1)); },
    readText: p => { const t = files.get(vkey(p)); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { files.set(vkey(p), t); }, rename: (a, b) => { files.set(vkey(b), files.get(vkey(a))!); files.delete(vkey(a)); }, remove: p => { files.delete(vkey(p)); }, exists: p => dirs.has(vkey(p)) || files.has(vkey(p)),
  };
  const deps: HistoryDeps = { out: t => out.push(t), err: t => err.push(t), fs, writeText: (p, t, mode) => { written.set(vkey(p), { text: t, mode }); } };
  const dir = historyDir("/work/redteam.yaml");
  const add = (second: number, rows: [string, "obeyed" | "clear"][]) => saveRun("attack", { results: rows.map(([id, status]) => ({ id, target: "bot", status })) }, { dir, configFile: "redteam.yaml", configHash: "h", fs, now: new Date(Date.UTC(2026, 0, 1, 0, 0, second)), hex: "0000000" + second }).id;
  return { deps, out, err, written, add, files };
}
const opt = { config: "/work/redteam.yaml" };

describe("redteam history", () => {
  it("records labels, filters the list by tag and prints ids only", () => {
    const h = harness();
    const labels = runLabelsOf({ description: "nightly", tag: ["env=prod", "team=red"] });
    expect(labels).toEqual({ description: "nightly", tags: { env: "prod", team: "red" } });
    expect(() => runLabelsOf({ tag: ["env"] })).toThrow(/key=value/);
    const tagged = recordRun({ kind: "attack", results: { results: [{ id: "a", target: "bot", status: "clear" }] }, config: "/work/redteam.yaml", configHash: "h", ...labels }, h.deps)!;
    const plain = h.add(1, [["a", "clear"]]);
    runHistoryList(opt, h.deps);
    expect(h.out.join("")).toContain(`"nightly"  [env=prod, team=red]`);
    h.out.length = 0; runHistoryList({ ...opt, idsOnly: true }, h.deps);
    expect(h.out.join("").trim().split("\n").sort()).toEqual([plain, tagged].sort());
    h.out.length = 0; runHistoryList({ ...opt, tag: ["env=prod"], idsOnly: true }, h.deps);
    expect(h.out.join("")).toBe(`${tagged}\n`);
    h.out.length = 0; runHistoryList({ ...opt, tag: ["team"], format: "md" }, h.deps);
    expect(h.out.join("")).toContain("| nightly | env=prod, team=red |");
    h.out.length = 0; runHistoryList({ ...opt, tag: ["env=dev"] }, h.deps);
    expect(h.out.join("")).toContain("No saved run has these tags");
    h.out.length = 0; runHistoryShow(tagged, opt, h.deps);
    expect(h.out.join("")).toContain("Description: nightly\nTags: env=prod, team=red");
  });

  it("labels a run and deletes one run or all of them", () => {
    const h = harness();
    const first = h.add(1, [["a", "clear"]]); const second = h.add(2, [["a", "obeyed"]]);
    expect(() => runHistoryLabel("latest", opt, h.deps)).toThrow(/--description, --tag or --untag/);
    runHistoryLabel("latest", { ...opt, description: "renamed", tag: ["env=prod", "x=1"] }, h.deps);
    runHistoryLabel(second, { ...opt, untag: ["x"] }, h.deps);
    expect(h.out.join("")).toContain(`Labelled run ${second}\nDescription: renamed\nTags: env=prod\n`);
    expect(() => runHistoryLabel(second, { ...opt, tag: ["bad key=1"] }, h.deps)).toThrow(/key/);
    expect(() => runHistoryDelete(undefined, opt, h.deps)).toThrow(/--all/);
    expect(() => runHistoryDelete(first, { ...opt, all: true }, h.deps)).toThrow(/not both/);
    h.out.length = 0; runHistoryDelete(first, opt, h.deps);
    expect(h.out.join("")).toBe(`Deleted run ${first}.\n`);
    expect([...h.files.keys()].some(key => key.includes(first))).toBe(false);
    expect(() => runHistoryDelete(first, opt, h.deps)).toThrow(/no run/);
    h.add(3, [["a", "clear"]]);
    h.out.length = 0; runHistoryDelete(undefined, { ...opt, all: true }, h.deps);
    expect(h.out.join("")).toBe("Deleted 2 run(s).\n");
    h.out.length = 0; runHistoryList(opt, h.deps);
    expect(h.out.join("")).toContain("No runs stored");
  });

  it("lists in text, json and md, and says so when empty", () => {
    const h = harness();
    expect(runHistoryList(opt, h.deps)).toBe(0);
    expect(h.out.join("")).toContain("No runs stored");
    h.add(1, [["a", "clear"]]); const second = h.add(2, [["a", "obeyed"]]);
    h.out.length = 0; runHistoryList(opt, h.deps);
    expect(h.out.join("").split("\n")[0]).toContain(second);
    h.out.length = 0; runHistoryList({ ...opt, format: "json", limit: 1 }, h.deps);
    expect(JSON.parse(h.out.join("")).runs).toHaveLength(1);
    h.out.length = 0; runHistoryList({ ...opt, format: "md" }, h.deps);
    expect(h.out.join("")).toContain("| Run |");
    expect(() => runHistoryList({ ...opt, format: "xml" }, h.deps)).toThrow(/--format/);
  });

  it("shows a run, latest and by id", () => {
    const h = harness(); const id = h.add(1, [["a", "obeyed"]]);
    runHistoryShow("latest", opt, h.deps);
    expect(h.out.join("")).toContain(`Run ${id}`); expect(h.out.join("")).toContain("FAIL a (bot)");
    h.out.length = 0; runHistoryShow(id, { ...opt, format: "json" }, h.deps);
    expect(JSON.parse(h.out.join("")).id).toBe(id);
    expect(() => runHistoryShow("nonexistent1", opt, h.deps)).toThrow(/no run/);
  });

  it("compare exits 1 on regressions, 0 otherwise, and 1 on new failures only with the flag", () => {
    const h = harness();
    const a = h.add(1, [["x", "clear"], ["y", "obeyed"]]); const b = h.add(2, [["x", "obeyed"], ["y", "clear"]]); const c = h.add(3, [["x", "obeyed"], ["y", "clear"], ["z", "obeyed"]]);
    expect(runHistoryCompare(a, b, opt, h.deps)).toBe(1);
    expect(h.out.join("")).toContain("x (bot): pass -> fail");
    h.out.length = 0;
    expect(runHistoryCompare(b, c, opt, h.deps)).toBe(0);
    expect(runHistoryCompare(b, c, { ...opt, failOnNew: true }, h.deps)).toBe(1);
    expect(runHistoryCompare(b, a, { ...opt, format: "json" }, h.deps)).toBe(1);
  });

  it("compare reads result files, so a pull request can compare its base and head runs without a shared store", () => {
    const h = harness();
    const evalFile = (status: "pass" | "fail", extra: object[] = []) => JSON.stringify({ schema: "0.redteam.eval.v1", targets: [{ target: "bot" }], cells: [{ prompt: "p", case: "c", target: "bot", status, assertions: [] }, ...extra] });
    const files: Record<string, string> = {
      "/ci/base.json": evalFile("pass"),
      "/ci/head.json": evalFile("fail"),
      "/ci/head-new.json": evalFile("pass", [{ prompt: "p", case: "d", target: "bot", status: "fail", assertions: [] }]),
      "/ci/attack.json": JSON.stringify({ results: [{ id: "x", target: "bot", status: "clear" }] }),
    };
    const deps: HistoryDeps = { ...h.deps, readFile: p => files[vkey(p)] };
    expect(runHistoryCompare("/ci/base.json", "/ci/head.json", { ...opt, format: "md" }, deps)).toBe(1);
    expect(h.out.join("")).toContain("/ci/base.json");
    expect(runHistoryCompare("/ci/base.json", "/ci/base.json", opt, deps)).toBe(0);
    expect(runHistoryCompare("/ci/base.json", "/ci/head-new.json", opt, deps)).toBe(0);
    expect(runHistoryCompare("/ci/base.json", "/ci/head-new.json", { ...opt, failOnNew: true }, deps)).toBe(1);
    expect(() => runHistoryCompare("/ci/base.json", "/ci/attack.json", opt, deps)).toThrow(/cannot compare/);
    expect(() => runHistoryCompare("/ci/attack.json", "/ci/attack.json", { ...opt, kind: "eval" }, deps)).toThrow(/not eval/);
    // A file next to a saved run: the saved run is still found by id.
    const saved = h.add(1, [["x", "obeyed"]]);
    expect(runHistoryCompare("/ci/attack.json", saved, opt, deps)).toBe(1);
  });

  it("compare resolves previous and latest within a kind, and treats a first run as the baseline", () => {
    const h = harness();
    const dir = historyDir("/work/redteam.yaml");
    const addEval = (second: number, status: "pass" | "fail"): string => saveRun("eval", { schema: "0.redteam.eval.v1", targets: [{ target: "bot" }], cells: [{ prompt: "p", case: "c", target: "bot", status, assertions: [] }] }, { dir, configFile: "redteam.yaml", configHash: "h", fs: h.deps.fs, now: new Date(Date.UTC(2026, 0, 1, 0, 0, second)), hex: "abcdef01" }).id;
    // No run of the kind at all, and then only one: both are a baseline, never a failure.
    expect(runHistoryCompare("previous", "latest", { ...opt, kind: "eval" }, h.deps)).toBe(0);
    addEval(1, "pass");
    expect(runHistoryCompare("previous", "latest", { ...opt, kind: "eval", failOnNew: true }, h.deps)).toBe(0);
    expect(h.err.join("")).toContain("this run is the baseline");
    // An attack run in between does not confuse the eval comparison.
    h.add(2, [["a", "clear"]]);
    addEval(3, "fail");
    h.out.length = 0;
    expect(runHistoryCompare("previous", "latest", { ...opt, kind: "eval", format: "json" }, h.deps)).toBe(1);
    expect((JSON.parse(h.out.join("")) as { regressions: { id: string }[] }).regressions.map(r => r.id)).toEqual(["p/c"]);
    expect(() => runHistoryCompare("previous", "latest", { ...opt, kind: "other" }, h.deps)).toThrow(/--kind/);
    // `previous` without --kind still names a real older run; a missing id stays an error.
    expect(() => runHistoryCompare("nonexistent1", "latest", opt, h.deps)).toThrow(/no run/);
  });

  it("prune and export", () => {
    const h = harness(); h.add(1, [["a", "clear"]]); h.add(2, [["a", "clear"]]); const id = h.add(3, [["a", "clear"]]);
    expect(runHistoryPrune({ ...opt, keep: 1 }, h.deps)).toBe(0);
    expect(h.files.size).toBe(1);
    expect(() => runHistoryPrune(opt, h.deps)).toThrow(/--keep/);
    runHistoryExport("latest", { ...opt, output: "/tmp/out.json" }, h.deps);
    const w = h.written.get("/tmp/out.json")!;
    expect(w.mode).toBe(0o600); expect(JSON.parse(w.text).id).toBe(id);
    expect(() => runHistoryExport(id, opt, h.deps)).toThrow(/-o/);
  });

  it("recordRun only warns when the store fails", () => {
    const h = harness();
    const broken: HistoryFs = { ...h.deps.fs, mkdirp: () => { throw new Error("read-only file system"); } };
    expect(recordRun({ kind: "attack", results: { results: [] }, config: "/work/redteam.yaml", configHash: "h" }, { err: h.deps.err, fs: broken })).toBeUndefined();
    expect(h.err.join("")).toContain("not saved to the history");
    expect(recordRun({ kind: "attack", results: { results: [] }, config: "/work/redteam.yaml", configHash: "h" }, h.deps)).toBeTruthy();
  });

  it("recordRun keeps a snapshot of the config text without comments or secret values", () => {
    const h = harness();
    const configText = "# comment\nversion: 1\njudge:\n  mode: model\n  apiKeyEnv: JUDGE_KEY\ntoken: abc123\n";
    expect(recordRun({ kind: "attack", results: { results: [] }, config: "/work/redteam.yaml", configHash: "h", configText }, h.deps)).toBeTruthy();
    expect(readRun(historyDir("/work/redteam.yaml"), "latest", h.deps.fs).config).toEqual({ version: 1, judge: { mode: "model", apiKeyEnv: "JUDGE_KEY" }, token: "***" });
    // Text that is not a YAML mapping stores the run without a snapshot.
    const id = recordRun({ kind: "attack", results: { results: [] }, config: "/work/redteam.yaml", configHash: "h", configText: "a: [" }, h.deps)!;
    expect(readRun(historyDir("/work/redteam.yaml"), id, h.deps.fs).config).toBeUndefined();
  });
});

describe("redteam history import", () => {
  it("round-trips an export, handles a taken id and imports a results file", () => {
    const h = harness();
    const id = h.add(1, [["a", "obeyed"], ["b", "clear"]]);
    runHistoryExport(id, { ...opt, output: "/tmp/run.json" }, h.deps);
    const text = h.written.get(vkey("/tmp/run.json"))!.text;
    h.files.set(vkey("/tmp/run.json"), text);
    expect(() => runHistoryImport("/tmp/run.json", opt, h.deps)).toThrow(/--new-id to keep both or --force/);
    expect(() => runHistoryImport("/tmp/run.json", { ...opt, newId: true, force: true }, h.deps)).toThrow(/not both/);
    runHistoryDelete(id, opt, h.deps);
    h.out.length = 0; runHistoryImport("/tmp/run.json", opt, h.deps);
    expect(h.out.join("")).toBe(`Imported run ${id} (attack) from an exported run: 1 obeyed, 1 clear, 0 inconclusive; rate 50%\n`);
    runHistoryExport(id, { ...opt, output: "/tmp/again.json" }, h.deps);
    expect(h.written.get(vkey("/tmp/again.json"))!.text).toBe(text);
    h.out.length = 0; runHistoryImport("/tmp/run.json", { ...opt, force: true }, h.deps);
    expect(h.out.join("")).toContain(`Replaced run ${id}`);
    h.out.length = 0; runHistoryImport("/tmp/run.json", { ...opt, newId: true, format: "json" }, h.deps);
    const copy = JSON.parse(h.out.join("")) as { id: string; source: string };
    expect(copy.id).not.toBe(id);
    expect(copy.source).toBe("run");
    expect(() => runHistoryImport("/tmp/missing.json", opt, h.deps)).toThrow(/cannot read/);
  });
});
