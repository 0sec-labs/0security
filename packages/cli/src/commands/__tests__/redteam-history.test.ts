import { describe, expect, it } from "vitest";
import { saveRun, historyDir, type HistoryFs } from "@0/engine";
import { recordRun, runHistoryCompare, runHistoryExport, runHistoryList, runHistoryPrune, runHistoryShow, type HistoryDeps } from "../redteam-history.js";

function harness() {
  const files = new Map<string, string>(); const dirs = new Set<string>(); const out: string[] = []; const err: string[] = []; const written = new Map<string, { text: string; mode: number }>();
  const fs: HistoryFs = {
    mkdirp: dir => { dirs.add(dir); }, readdir: dir => { if (!dirs.has(dir)) throw new Error("ENOENT"); return [...files.keys()].filter(p => p.startsWith(`${dir}/`)).map(p => p.slice(dir.length + 1)); },
    readText: p => { const t = files.get(p); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { files.set(p, t); }, rename: (a, b) => { files.set(b, files.get(a)!); files.delete(a); }, remove: p => { files.delete(p); }, exists: p => dirs.has(p) || files.has(p),
  };
  const deps: HistoryDeps = { out: t => out.push(t), err: t => err.push(t), fs, writeText: (p, t, mode) => { written.set(p, { text: t, mode }); } };
  const dir = historyDir("/work/redteam.yaml");
  const add = (second: number, rows: [string, "obeyed" | "clear"][]) => saveRun("attack", { results: rows.map(([id, status]) => ({ id, target: "bot", status })) }, { dir, configFile: "redteam.yaml", configHash: "h", fs, now: new Date(Date.UTC(2026, 0, 1, 0, 0, second)), hex: "0000000" + second }).id;
  return { deps, out, err, written, add, files };
}
const opt = { config: "/work/redteam.yaml" };

describe("redteam history", () => {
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
});
