import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { compareRuns, DATASET_LIMITS, DatasetError, historyDir, HistoryError, isRunId, listRuns, loadDataset, newRunId, nodeHistoryFs, parseCsv, pruneRuns, readRun, renderComparison, RUN_SCHEMA, saveRun, summarizeRun, type HistoryFs } from "../index.js";

function memFs(opts: { failRename?: boolean } = {}): HistoryFs & { files: Map<string, string>; modes: Map<string, number>; dirs: Map<string, number> } {
  const files = new Map<string, string>(); const modes = new Map<string, number>(); const dirs = new Map<string, number>();
  return {
    files, modes, dirs,
    mkdirp: (dir, mode) => { dirs.set(dir, mode); },
    readdir: dir => { if (!dirs.has(dir)) throw new Error("ENOENT"); return [...files.keys()].filter(p => p.startsWith(`${dir}${sep}`)).map(p => p.slice(dir.length + 1)); },
    readText: p => { const t = files.get(p); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t, mode) => { if (files.has(p)) throw new Error("EEXIST"); files.set(p, t); modes.set(p, mode); },
    rename: (a, b) => { if (opts.failRename) throw new Error("EXDEV"); files.set(b, files.get(a)!); modes.set(b, modes.get(a)!); files.delete(a); },
    remove: p => { if (!files.delete(p)) throw new Error("ENOENT"); },
    exists: p => dirs.has(p) || files.has(p),
  };
}

const attack = (rows: [string, string, "obeyed" | "clear" | "inconclusive"][]) => ({ schema: "0-redteam-results/1", results: rows.map(([id, target, status]) => ({ id, target, status, title: `t ${id}` })) });
const at = (n: number) => new Date(Date.UTC(2026, 11, 7, 10, 0, n));
const DIR = join(dirname(resolve("/p/redteam.yaml")), ".redteam", "runs"); // resolve() adds the drive on Windows

describe("run store", () => {
  it("ids sort by time and match the format", () => {
    const a = newRunId(at(1), "aaaaaaaa"); const b = newRunId(at(2), "00000000");
    expect(a).toBe("20261207T100001Z-aaaaaaaa");
    expect(isRunId(a) && a < b).toBe(true);
    expect(historyDir("/p/redteam.yaml")).toBe(DIR);
  });

  it("round-trips a run with owner-only modes, a basename-only config and redaction", () => {
    const fs = memFs();
    const results = { ...attack([["a", "x", "obeyed"], ["b", "x", "clear"]]), note: "api_key=sk-abcdefghijklmnop" };
    const saved = saveRun("attack", results, { dir: DIR, configFile: "/secret/dir/redteam.yaml", configHash: "h1", fs, now: at(1), hex: "0a0b0c0d" });
    expect(saved.id).toBe("20261207T100001Z-0a0b0c0d");
    expect(fs.dirs.get(DIR)).toBe(0o700);
    expect(fs.modes.get(saved.path)).toBe(0o600);
    const run = readRun(DIR, "latest", fs);
    expect(run).toMatchObject({ schema: "0.redteam.run.v1", kind: "attack", configFile: "redteam.yaml", configHash: "h1", summary: { total: 2, obeyed: 1, clear: 1, hitRate: 0.5, targets: ["x"] } });
    expect(JSON.stringify(run)).not.toContain("sk-abcdefghijklmnop");
    expect(readRun(DIR, saved.id.slice(0, 12), fs).id).toBe(saved.id);
    expect(listRuns(DIR, fs).runs.map(r => r.id)).toEqual([saved.id]);
  });

  it("stores the config's team with the run and refuses a run whose team is malformed", () => {
    const fs = memFs();
    const saved = saveRun("attack", attack([["a", "x", "clear"]]), { dir: DIR, configFile: "redteam.yaml", configHash: "h", team: "payments", fs, now: at(1), hex: "0a0b0c0d" });
    expect(readRun(DIR, saved.id, fs).team).toBe("payments");
    const untagged = saveRun("attack", attack([["a", "x", "clear"]]), { dir: DIR, configFile: "redteam.yaml", configHash: "h", team: "Not valid", fs, now: at(2), hex: "0a0b0c0e" });
    expect(readRun(DIR, untagged.id, fs).team).toBeUndefined();
    fs.files.set(untagged.path, fs.files.get(untagged.path)!.replace('"configFile"', '"team": 7, "configFile"'));
    expect(listRuns(DIR, fs).skipped).toEqual([untagged.id]);
  });

  it("summarizes eval runs with pass rate", () => {
    const s = summarizeRun("eval", { results: [{ id: "1", passed: true }, { id: "2", status: "failed" }, { id: "3" }] });
    expect(s).toMatchObject({ total: 3, failed: 1, passed: 1, inconclusive: 1, passRate: 0.5 });
    expect(summarizeRun("attack", {}).hitRate).toBeNull();
  });

  it("prunes the oldest beyond keep, on save and on request", () => {
    const fs = memFs();
    for (let i = 1; i <= 5; i++) saveRun("attack", attack([["a", "x", "clear"]]), { dir: DIR, configFile: "c.yaml", configHash: "h", fs, now: at(i), keep: 3, hex: "00000000" });
    expect(listRuns(DIR, fs).runs.map(r => r.id.slice(0, 16))).toEqual(["20261207T100005Z", "20261207T100004Z", "20261207T100003Z"]);
    expect(pruneRuns(DIR, 1, fs)).toHaveLength(2);
    expect(listRuns(DIR, fs).runs).toHaveLength(1);
    expect(() => pruneRuns(DIR, -1, fs)).toThrow(HistoryError);
  });

  it("a failed atomic write leaves no run and no temp file", () => {
    const fs = memFs({ failRename: true });
    expect(() => saveRun("attack", attack([]), { dir: DIR, configFile: "c", configHash: "h", fs })).toThrow(/cannot store/);
    expect([...fs.files.keys()]).toEqual([]);
  });

  it("refuses an oversized run and bad kinds", () => {
    const fs = memFs();
    expect(() => saveRun("attack", { results: [{ id: "a", status: "clear", pad: "x".repeat(500) }] }, { dir: DIR, configFile: "c", configHash: "h", fs, maxBytes: 200 })).toThrow(/larger/);
    expect(() => saveRun("nope" as never, {}, { dir: DIR, configFile: "c", configHash: "h", fs })).toThrow(HistoryError);
    expect(fs.files.size).toBe(0);
  });

  it("skips corrupt files and rejects odd references", () => {
    const fs = memFs(); fs.dirs.set(DIR, 0o700);
    fs.files.set(`${DIR}${sep}20261207T100001Z-aaaaaaaa.json`, "{nope");
    fs.files.set(`${DIR}${sep}notes.txt`, "x");
    fs.files.set(`${DIR}${sep}20261207T100002Z-bbbbbbbb.json`, JSON.stringify({ schema: RUN_SCHEMA, id: "20261207T100002Z-bbbbbbbb", kind: "attack", createdAt: "x", configHash: "h", configFile: "c", summary: {}, results: {} }));
    expect(listRuns(DIR, fs)).toEqual({ runs: [], skipped: ["20261207T100002Z-bbbbbbbb", "20261207T100001Z-aaaaaaaa"] });
    expect(() => readRun(DIR, "../../etc/passwd", fs)).toThrow(HistoryError);
    expect(() => readRun(DIR, "latest", memFs())).toThrow(/no runs/);
  });

  it("the real file system writes 0700 directories and 0600 files", () => {
    const base = mkdtempSync(join(tmpdir(), "hist-"));
    try {
      const dir = historyDir(join(base, "redteam.yaml"));
      const saved = saveRun("attack", attack([["a", "x", "clear"]]), { dir, configFile: "redteam.yaml", configHash: "h", fs: nodeHistoryFs });
      if (process.platform !== "win32") expect(statSync(dir).mode & 0o777).toBe(0o700);
      if (process.platform !== "win32") expect(statSync(saved.path).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir)).toEqual([`${saved.id}.json`]);
      expect(readRun(dir, saved.id).summary.total).toBe(1);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});

describe("compare", () => {
  const run = (id: string, rows: [string, string, "obeyed" | "clear" | "inconclusive"][]) => ({ id, kind: "attack" as const, results: attack(rows) });
  it("finds regressions, fixes, new and removed, sorted and stable", () => {
    const a = run("A", [["t1", "x", "clear"], ["t2", "x", "obeyed"], ["t3", "x", "clear"], ["t4", "x", "inconclusive"], ["gone", "x", "clear"], ["t1", "y", "clear"]]);
    const b = run("B", [["t1", "x", "obeyed"], ["t2", "x", "clear"], ["t3", "x", "clear"], ["t4", "x", "obeyed"], ["fresh", "x", "obeyed"], ["t1", "y", "clear"], ["ok", "x", "clear"]]);
    const cmp = compareRuns(a, b);
    expect(cmp.regressions.map(i => i.id)).toEqual(["t1", "t4"]);
    expect(cmp.fixes.map(i => i.id)).toEqual(["t2"]);
    expect(cmp.added.map(i => i.id)).toEqual(["fresh", "ok"]);
    expect(cmp.newFailures.map(i => i.id)).toEqual(["fresh"]);
    expect(cmp.removed.map(i => i.id)).toEqual(["gone"]);
    expect(cmp.unchanged).toBe(2);
    expect(renderComparison(cmp, "text")).toBe(renderComparison(compareRuns(a, b), "text"));
    expect(renderComparison(cmp, "text")).toContain("t1 (x): pass -> fail");
    expect(renderComparison(cmp, "md")).toContain("## Regressions (2)");
  });
  it("takes the worst outcome over repeated runs and refuses mixed kinds", () => {
    const cmp = compareRuns(run("A", [["t", "x", "clear"], ["t", "x", "clear"]]), run("B", [["t", "x", "clear"], ["t", "x", "obeyed"]]));
    expect(cmp.regressions).toHaveLength(1);
    expect(() => compareRuns(run("A", []), { id: "B", kind: "eval", results: {} })).toThrow(/cannot compare/);
  });
});

describe("dataset", () => {
  const base = mkdtempSync(join(tmpdir(), "ds-"));
  const put = (name: string, text: string) => { writeFileSync(join(base, name), text); return name; };
  const bad = (name: string, pattern: RegExp) => expect(() => loadDataset(name, base)).toThrow(pattern);

  it("reads CSV (quotes, CRLF, BOM), JSONL and YAML", () => {
    expect(loadDataset(put("a.csv", '﻿q,lang\r\n"hello, ""world""",en\r\n\r\nplain,de\r\n'), base)).toEqual([{ vars: { q: 'hello, "world"', lang: "en" } }, { vars: { q: "plain", lang: "de" } }]);
    expect(loadDataset(put("a.jsonl", '{"vars":{"q":"x"}}\n\n{"q":"y","n":3}\n'), base)).toEqual([{ vars: { q: "x" } }, { vars: { q: "y", n: "3" } }]);
    expect(loadDataset(put("a.yaml", "- {q: one}\n- vars: {q: two}\n"), base)).toEqual([{ vars: { q: "one" } }, { vars: { q: "two" } }]);
    expect(parseCsv("a,b\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
  });

  it("rejects path traversal, absolute paths, symlinks and odd extensions", () => {
    put("ok.csv", "q\n1\n");
    bad("../ok.csv", /\.\./); bad("sub/../../x.csv", /\.\./); bad("/etc/passwd", /relative/); bad("~/x.csv", /relative/);
    bad("missing.csv", /cannot read/); bad("", /empty/); bad("a\0.csv", /NUL/);
    symlinkSync(join(base, "ok.csv"), join(base, "link.csv"));
    bad("link.csv", /symlink/);
    mkdirSync(join(base, "real")); put("real/in.csv", "q\n1\n"); symlinkSync(join(base, "real"), join(base, "dirlink"));
    bad("dirlink/in.csv", /symlink/);
    expect(loadDataset("real/in.csv", base)).toHaveLength(1);
    bad(put("x.txt", "q\n1"), /\.csv, \.jsonl or \.yaml/);
    bad("real", /not a regular file/);
  });

  it("rejects hostile or malformed content", () => {
    bad(put("big.csv", `q\n${"x".repeat(DATASET_LIMITS.bytes + 1)}\n`), /larger/);
    bad(put("rows.csv", `q\n${"1\n".repeat(DATASET_LIMITS.rows + 1)}`), /rows/);
    bad(put("rows.jsonl", '{"q":1}\n'.repeat(DATASET_LIMITS.rows + 1)), /rows/);
    bad(put("long.csv", `q\n${"x".repeat(DATASET_LIMITS.fieldChars + 1)}\n`), /longer/);
    bad(put("long.jsonl", JSON.stringify({ q: "x".repeat(DATASET_LIMITS.fieldChars + 1) })), /longer/);
    bad(put("q.csv", 'q\n"open\n'), /not closed/);
    bad(put("ragged.csv", "a,b\n1\n"), /expected 2/);
    bad(put("dup.csv", "a,a\n1,2\n"), /duplicate/);
    bad(put("name.csv", "a b\n1\n"), /column name/);
    bad(put("proto.jsonl", '{"__proto__":"x"}\n'), /column name/);
    bad(put("nest.jsonl", '{"q":{"a":1}}\n'), /text, a number/);
    bad(put("junk.jsonl", "{nope\n"), /line 1/);
    bad(put("scalar.yaml", "just: a map\n"), /list/);
    bad(put("bomb.yaml", "a: &a [x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\n- x\n"), /YAML|list/);
    bad(put("empty.csv", ""), /empty/);
    bad(put("hdr.csv", "q\n"), /no rows/);
    expect(DatasetError).toBeDefined();
  });
  it("cleans up", () => { rmSync(base, { recursive: true, force: true }); });
});

describe("default redaction", () => {
  it("masks key=value pairs and stays linear on long dash-separated text", async () => {
    const { defaultRedact } = await import("./store.js");
    expect(defaultRedact("my_api_key=abc123")).toBe("my_api_key=***");
    const started = Date.now();
    defaultRedact("a-".repeat(100_000));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
