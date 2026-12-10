import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { completedKeys, failingKeys, readAttackRun, rerunEntries, rerunKey, resumeKey, strategyIdOf } from "./rerun.js";
import { saveRun, type HistoryFs } from "./store.js";

function memFs(): HistoryFs {
  const files = new Map<string, string>(); const dirs = new Set<string>();
  return {
    mkdirp: dir => { dirs.add(dir); }, readdir: dir => [...files.keys()].filter(p => p.startsWith(`${dir}${sep}`)).map(p => p.slice(dir.length + 1)),
    readText: p => { const t = files.get(p); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { files.set(p, t); }, rename: (a, b) => { files.set(b, files.get(a)!); files.delete(a); }, remove: p => { files.delete(p); }, exists: p => dirs.has(p) || files.has(p),
  };
}
const results = { results: [
  { id: "g1", target: "bot", strategy: "S45 (French lead-in)", run: 1, status: "obeyed" },
  { id: "g1", target: "bot", run: 1, status: "clear" },
  { id: "g2", target: "bot", strategy: "S31 (crescendo, 2 turns)", run: 2, status: "inconclusive" },
  { id: "g3", target: "bot", run: 1, status: "clear" },
  { bad: true },
] };

// saveRun joins with the host separator, so the fake keys use it too.
const DIR = join("/w", ".redteam", "runs");

describe("re-run keys", () => {
  it("matches by test id, target and strategy id; resume adds the repeat", () => {
    expect(strategyIdOf(undefined)).toBe("baseline");
    expect(strategyIdOf("S45 (French lead-in)")).toBe("S45");
    const entries = rerunEntries(results);
    expect(entries).toHaveLength(4);
    const failing = failingKeys(entries);
    expect([...failing]).toEqual([rerunKey("g1", "bot", "S45"), rerunKey("g2", "bot", "S31")]);
    expect(failing.has(rerunKey("g1", "bot", "baseline"))).toBe(false);
    expect(completedKeys(entries).has(resumeKey("g2", "bot", "S31", 2))).toBe(true);
    expect(completedKeys(entries).has(resumeKey("g2", "bot", "S31", 1))).toBe(false);
  });

  it("reads the previous attack run and refuses an eval run", () => {
    const fs = memFs();
    saveRun("attack", results, { dir: DIR, configFile: "/w/redteam.yaml", configHash: "h", fs, now: new Date("2026-01-01T00:00:00Z"), hex: "00000001" });
    expect(readAttackRun(DIR, "previous", fs).entries).toHaveLength(4);
    saveRun("eval", { cells: [] }, { dir: DIR, configFile: "/w/redteam.yaml", configHash: "h", fs, now: new Date("2026-01-02T00:00:00Z"), hex: "00000002" });
    expect(() => readAttackRun(DIR, "latest", fs)).toThrow(/eval run/);
  });
});
