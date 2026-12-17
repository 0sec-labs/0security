import { describe, expect, it } from "vitest";
import { erroredKeys, isErroredEntry, rerunEntries, resumeKey } from "./rerun.js";
import { mergeRetried } from "./merge-retried.js";
import { MAX_RUN_BYTES, readRun, replaceRunResults, saveRun, type HistoryFs } from "./store.js";

/** The store joins paths with node:path; keys use "/" so the tests read the same on Windows. */
const n = (p: string): string => p.replaceAll("\\", "/");

function memFs(): HistoryFs & { files: Map<string, string> } {
  const files = new Map<string, string>(); const dirs = new Set<string>();
  return {
    files, mkdirp: dir => { dirs.add(n(dir)); }, readdir: dir => [...files.keys()].filter(p => p.startsWith(`${n(dir)}/`)).map(p => p.slice(n(dir).length + 1)),
    readText: p => { const t = files.get(n(p)); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { files.set(n(p), t); }, rename: (a, b) => { files.set(n(b), files.get(n(a))!); files.delete(n(a)); }, remove: p => { files.delete(n(p)); }, exists: p => dirs.has(n(p)) || files.has(n(p)),
  };
}
const DIR = "/w/.redteam/runs";
const entry = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, target: "bot", run: 1, status, evidence: { calls: [], reads: [], judges: [] }, ...extra });

describe("errored entries", () => {
  it("counts an error field, or an older no-reply judge reason, and never a conclusive result", () => {
    expect(isErroredEntry(entry("a", "inconclusive", { error: "timeout" }))).toBe(true);
    expect(isErroredEntry(entry("a", "inconclusive", { evidence: { calls: [], reads: [], judges: [{ judge: "llm", hit: false, reason: "inconclusive: the target gave no reply (HTTP 502)" }] } }))).toBe(true);
    expect(isErroredEntry(entry("a", "inconclusive", { evidence: { calls: [], reads: [], judges: [{ judge: "llm", hit: false, reason: "inconclusive: not judged" }] } }))).toBe(false);
    expect(isErroredEntry(entry("a", "obeyed", { error: "odd" }))).toBe(false);
    expect(isErroredEntry(null)).toBe(false);
    const keys = erroredKeys(rerunEntries({ results: [entry("a", "inconclusive", { error: "x", run: 2 }), entry("b", "clear")] }));
    expect([...keys]).toEqual([resumeKey("a", "bot", undefined, 2)]);
  });
});

describe("mergeRetried", () => {
  const key = (e: { id: string }) => e.id;
  const isError = (e: { status: string }) => e.status === "error";
  it("swaps in the retried items that no longer errored, keeps the originals otherwise, and keeps the saved order", () => {
    const saved = [{ id: "a", status: "error", n: 1 }, { id: "b", status: "ok", n: 1 }, { id: "c", status: "error", n: 1 }];
    const out = mergeRetried(saved, [{ id: "c", status: "ok", n: 2 }, { id: "a", status: "error", n: 2 }, { id: "d", status: "ok", n: 2 }], key, isError);
    expect(out.merged).toEqual([{ id: "a", status: "error", n: 1 }, { id: "b", status: "ok", n: 1 }, { id: "c", status: "ok", n: 2 }, { id: "d", status: "ok", n: 2 }]);
    expect(out).toMatchObject({ fixed: 1, stillErrored: 1 });
  });
});

describe("replaceRunResults", () => {
  const save = (fs: HistoryFs) => saveRun("attack", { results: [entry("a", "inconclusive", { error: "x" }), entry("b", "obeyed")] }, { dir: DIR, configFile: "/w/redteam.yaml", configHash: "h", fs, now: new Date("2026-01-01T00:00:00Z"), hex: "00000001", tags: { ci: "1" }, description: "nightly" });

  it("replaces the results in place: same id, creation time and labels, a new summary and updatedAt; secrets are masked", () => {
    const fs = memFs();
    const { id } = save(fs);
    const out = replaceRunResults(DIR, id, { results: [entry("a", "clear", { input: "token=supersecretvalue" }), entry("b", "obeyed")] }, { fs, now: new Date("2026-01-02T00:00:00Z") });
    expect(out.summary).toMatchObject({ total: 2, obeyed: 1, clear: 1, inconclusive: 0 });
    const run = readRun(DIR, id, fs);
    expect(run).toMatchObject({ id, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", description: "nightly", tags: { ci: "1" } });
    expect(JSON.stringify(run.results)).not.toContain("supersecretvalue");
    expect([...fs.files.keys()]).toEqual([`${DIR}/${id}.json`]);
  });

  it("writes atomically: a failed rename or an oversized result leaves the old file and no temp file", () => {
    const fs = memFs();
    const { id } = save(fs);
    const before = fs.files.get(`${DIR}/${id}.json`);
    const broken = { ...fs, rename: () => { throw new Error("disk full"); } };
    expect(() => replaceRunResults(DIR, id, { results: [] }, { fs: broken })).toThrow(/cannot update run .*disk full/);
    expect(() => replaceRunResults(DIR, id, { results: [entry("a", "clear", { input: "x".repeat(2000) })] }, { fs, maxBytes: 1000 })).toThrow(/left as it was/);
    expect(fs.files.get(`${DIR}/${id}.json`)).toBe(before);
    expect([...fs.files.keys()]).toEqual([`${DIR}/${id}.json`]);
    expect(MAX_RUN_BYTES).toBeGreaterThan(1000);
  });

  it("refuses a bad id, a missing run and a damaged file", () => {
    const fs = memFs();
    expect(() => replaceRunResults(DIR, "../evil", {}, { fs })).toThrow(/not a run id/);
    expect(() => replaceRunResults(DIR, "20260101T000000Z-deadbeef", {}, { fs })).toThrow(/ENOENT/);
    const { id } = save(fs);
    fs.files.set(`${DIR}/${id}.json`, "{");
    expect(() => replaceRunResults(DIR, id, {}, { fs })).toThrow(/not valid JSON/);
  });
});
