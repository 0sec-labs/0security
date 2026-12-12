import { sep } from "node:path";
import { describe, expect, it } from "vitest";
import { allRunIds, checkLabels, deleteRun, deleteRuns, formatTags, LabelError, labelRun, listRuns, matchesTags, parseTag, parseTags, readRun, saveRun, HistoryError, type HistoryFs } from "../index.js";

function memFs(): HistoryFs & { files: Map<string, string> } {
  const files = new Map<string, string>(); const dirs = new Set<string>();
  return {
    files,
    mkdirp: dir => { dirs.add(dir); },
    readdir: dir => { if (!dirs.has(dir)) throw new Error("ENOENT"); return [...files.keys()].filter(p => p.startsWith(`${dir}${sep}`) && !p.slice(dir.length + 1).includes(sep)).map(p => p.slice(dir.length + 1)); },
    readText: p => { const t = files.get(p); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { if (files.has(p)) throw new Error("EEXIST"); files.set(p, t); },
    rename: (a, b) => { files.set(b, files.get(a)!); files.delete(a); },
    remove: p => { if (!files.delete(p)) throw new Error("ENOENT"); },
    exists: p => dirs.has(p) || files.has(p),
  };
}

const DIR = `${sep}p${sep}.redteam${sep}runs`;
const REVIEWS = `${sep}p${sep}.redteam${sep}reviews`;
const at = (n: number) => new Date(Date.UTC(2026, 11, 10, 9, 0, n));
const results = { results: [{ id: "a", target: "x", status: "obeyed" }] };

describe("run labels", () => {
  it("parses and checks tags", () => {
    expect(parseTag("env=prod")).toEqual(["env", "prod"]);
    expect(parseTag("team=a=b")).toEqual(["team", "a=b"]);
    expect(parseTag("env", true)).toEqual(["env", undefined]);
    expect(() => parseTag("env")).toThrow(LabelError);
    expect(() => parseTag("bad key=1")).toThrow(LabelError);
    expect(parseTags(["a=1", "a=2", "b=\u0007x\ny"])).toEqual({ a: "2", b: "x y" });
    expect(() => parseTags(Array.from({ length: 40 }, (_, i) => `k${i}=v`))).toThrow(LabelError);
    expect(() => checkLabels({ tags: { ok: 1 } })).toThrow(LabelError);
    expect(() => checkLabels({ description: 5 })).toThrow(LabelError);
    expect(checkLabels({ description: "x".repeat(900) }).description).toHaveLength(500);
  });

  it("matches tag filters and formats tags", () => {
    expect(matchesTags({ env: "prod", team: "a" }, [["env", "prod"]])).toBe(true);
    expect(matchesTags({ env: "prod" }, [["env", "dev"]])).toBe(false);
    expect(matchesTags({ env: "prod" }, [["env", undefined]])).toBe(true);
    expect(matchesTags(undefined, [["env", undefined]])).toBe(false);
    expect(matchesTags(undefined, [])).toBe(true);
    expect(formatTags({ a: "1", b: "2" })).toBe("a=1, b=2");
  });

  it("stores labels with a run, redacted, and lists them", () => {
    const fs = memFs();
    const saved = saveRun("attack", results, { dir: DIR, configFile: "r.yaml", configHash: "h", fs, now: at(1), hex: "00000001", description: "nightly token=sk-abcdefghijklmnop", tags: { env: "prod" } });
    const run = readRun(DIR, saved.id, fs);
    expect(run.description).toBe("nightly token=***");
    expect(run.tags).toEqual({ env: "prod" });
    expect(listRuns(DIR, fs).runs[0]).toMatchObject({ description: "nightly token=***", tags: { env: "prod" } });
    expect(() => saveRun("attack", results, { dir: DIR, configFile: "r.yaml", configHash: "h", fs, tags: { "no spaces": "x" } })).toThrow(HistoryError);
  });

  it("relabels a run in place and keeps the results", () => {
    const fs = memFs();
    const saved = saveRun("attack", results, { dir: DIR, configFile: "r.yaml", configHash: "h", fs, now: at(1), hex: "00000001", tags: { env: "prod", team: "a" } });
    const before = readRun(DIR, saved.id, fs).results;
    expect(labelRun(DIR, "latest", { description: "renamed", tags: { owner: "me" }, removeTags: ["team"] }, { fs })).toEqual({ id: saved.id, description: "renamed", tags: { env: "prod", owner: "me" } });
    const after = readRun(DIR, saved.id, fs);
    expect(after.results).toEqual(before);
    expect(after).toMatchObject({ description: "renamed", tags: { env: "prod", owner: "me" } });
    expect(labelRun(DIR, saved.id, { description: "", tags: {}, replaceTags: true }, { fs })).toEqual({ id: saved.id });
    expect(readRun(DIR, saved.id, fs).description).toBeUndefined();
    expect([...fs.files.keys()].filter(p => p.endsWith(".tmp"))).toEqual([]);
  });

  it("ignores bad labels in a stored file", () => {
    const fs = memFs();
    const saved = saveRun("attack", results, { dir: DIR, configFile: "r.yaml", configHash: "h", fs, now: at(1), hex: "00000001" });
    const record = JSON.parse(fs.files.get(saved.path)!) as Record<string, unknown>;
    fs.files.set(saved.path, JSON.stringify({ ...record, description: 7, tags: { "bad key": "x", ok: "y", n: 3 } }));
    const run = readRun(DIR, saved.id, fs);
    expect(run.description).toBeUndefined();
    expect(run.tags).toEqual({ ok: "y" });
  });

  it("deletes one run with its review file, or all of them", () => {
    const fs = memFs();
    const a = saveRun("attack", results, { dir: DIR, configFile: "r.yaml", configHash: "h", fs, now: at(1), hex: "00000001" });
    saveRun("attack", results, { dir: DIR, configFile: "r.yaml", configHash: "h", fs, now: at(2), hex: "00000002" });
    fs.files.set(`${REVIEWS}${sep}${a.id}.json`, "{}");
    expect(deleteRun(DIR, a.id, { fs })).toBe(a.id);
    expect(fs.files.has(a.path)).toBe(false);
    expect(fs.files.has(`${REVIEWS}${sep}${a.id}.json`)).toBe(false);
    expect(() => deleteRun(DIR, a.id, { fs })).toThrow(HistoryError);
    expect(() => deleteRuns(DIR, ["../x"], { fs })).toThrow(HistoryError);
    expect(deleteRuns(DIR, allRunIds(DIR, fs), { fs })).toHaveLength(1);
    expect(listRuns(DIR, fs).runs).toEqual([]);
  });
});
