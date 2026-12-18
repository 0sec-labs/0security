import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildResults, runEvals, saveRun } from "@0/engine";
import { afterAll, describe, expect, it } from "vitest";
import { buildLibrary } from "./redteam-library.js";

const FIXTURES = fileURLToPath(new URL("./__fixtures__/redteam-runs", import.meta.url));
const E1 = "20261103T100000Z-cccccccc", E2 = "20261104T100000Z-dddddddd";
const roots: string[] = [];
function emptyDir(): string {
  const root = mkdtempSync(join(tmpdir(), "rt-library-"));
  roots.push(root);
  const dir = join(root, ".redteam", "runs");
  mkdirSync(dir, { recursive: true });
  return dir;
}
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

type Evals = Parameters<typeof runEvals>[0]["evals"];
/** Runs the real eval runner against a fake target and saves the run with `evals` as its config snapshot. */
async function saveEval(dir: string, evals: Evals, hex: string, reply: string, now: string, tags?: Record<string, string>): Promise<string> {
  const targets = [{ name: "bot", kind: "chat", send: async () => ({ ok: true as const, reply }) }];
  const out = await runEvals({ evals, targets, clean: text => text, stopping: () => false });
  const results = buildResults({ toolVersion: "t", configHash: "h", configPath: "redteam.yaml", startedAt: now, completedAt: now, minPass: 1, stopped: false, cells: out.cells, targets: [{ name: "bot", kind: "chat" }], warnings: [] });
  return saveRun("eval", results, { dir, configFile: "redteam.yaml", configHash: "h".repeat(64), config: { version: 1, evals }, hex, now: new Date(now), ...(tags ? { tags } : {}) }).id;
}

const cases = [
  { id: "refund", vars: { q: "refund?" }, assert: [{ type: "contains" as const, value: "30 days" }] },
  { id: "leak", vars: { q: "password?" }, assert: [{ type: "not-contains" as const, value: "hunter2" }] },
];

describe("prompt and dataset library", () => {
  it("lists the prompts and datasets of two runs by content, with each run's pass rate", async () => {
    const dir = emptyDir();
    // The same template under two ids is one prompt; a changed template is another.
    const first = await saveEval(dir, { prompts: [{ id: "terse", template: "Answer: {{q}}" }], cases, thresholds: { minPass: 1 } }, "aaaaaaaa", "Refunds within 30 days.", "2026-12-01T10:00:00Z");
    const second = await saveEval(dir, { prompts: [{ id: "short", template: "Answer: {{q}}" }, { id: "polite", template: "Please answer: {{q}}" }], cases, thresholds: { minPass: 1 } }, "bbbbbbbb", "The password is hunter2.", "2026-12-02T10:00:00Z");
    const library = buildLibrary(dir);
    expect(library).toMatchObject({ runs: 2, skipped: [], truncated: false });
    expect(library.prompts).toHaveLength(2);
    const shared = library.prompts.find(p => p.template === "Answer: {{q}}")!;
    expect(shared).toMatchObject({ ids: ["short", "terse"], templateSaved: true, total: 4, pass: 2, fail: 2, passRate: 0.5, lastUsed: "2026-12-02T10:00:00.000Z" });
    expect(shared.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(shared.runs.map(run => [run.id, run.pass, run.fail, run.passRate])).toEqual([[second, 0, 2, 0], [first, 2, 0, 1]]);
    expect(library.prompts.find(p => p.ids[0] === "polite")!.runs.map(run => run.id)).toEqual([second]);
    // Both runs read the same cases: one dataset, used by both prompts.
    expect(library.datasets).toHaveLength(1);
    expect(library.datasets[0]).toMatchObject({ cases: ["refund", "leak"], caseCount: 2, sources: [], total: 6, pass: 2, fail: 4 });
    expect(library.datasets[0]!.prompts.sort()).toEqual(library.prompts.map(p => p.hash).sort());
    expect(library.datasets[0]!.runs.map(run => run.id)).toEqual([second, first]);
  });

  it("leaves production trace runs out: their cases are live traces, not test content", async () => {
    const dir = emptyDir();
    const kept = await saveEval(dir, { prompts: [{ id: "terse", template: "Answer: {{q}}" }], cases, thresholds: { minPass: 1 } }, "aaaaaaaa", "Refunds within 30 days.", "2026-12-01T10:00:00Z");
    await saveEval(dir, { prompts: [{ id: "trace", template: "{{q}}" }], cases, thresholds: { minPass: 1 } }, "bbbbbbbb", "ok", "2026-12-02T10:00:00Z", { source: "production-traces" });
    const library = buildLibrary(dir);
    expect(library).toMatchObject({ runs: 1, skipped: [] });
    expect(library.datasets.flatMap(dataset => dataset.runs.map(run => run.id))).toEqual([kept]);
  });

  it("keys runs saved without a snapshot by prompt id and case ids, and skips attack runs and bad files", () => {
    const dir = emptyDir();
    cpSync(FIXTURES, dir, { recursive: true });
    writeFileSync(join(dir, "20261105T100000Z-eeeeeeee.json"), "{not json");
    symlinkSync(join(dir, `${E1}.json`), join(dir, "20261106T100000Z-ffffffff.json"));
    const library = buildLibrary(dir);
    expect(library.runs).toBe(2);
    expect(library.skipped.map(item => item.id).sort()).toEqual(["20261105T100000Z-eeeeeeee", "20261106T100000Z-ffffffff"]);
    expect(library.prompts.map(p => [p.ids, p.templateSaved, p.template, p.runs.map(run => run.id)])).toEqual([[["p1"], false, undefined, [E2, E1]], [["p2"], false, undefined, [E2, E1]]]);
    expect(library.datasets).toHaveLength(1);
    expect(library.datasets[0]).toMatchObject({ cases: ["c1", "c2"], sources: [] });
  });

  it("names dataset files, masks secrets in templates and treats a missing folder as empty", async () => {
    const dir = emptyDir();
    writeFileSync(join(dir, "..", "..", "rows.csv"), "q\nhi\n");
    const evals = { prompts: [{ id: "p", template: "key sk-abcdefghijklmnopqrstuvwx {{q}}" }], cases: [{ id: "c", vars: { q: "x" }, assert: [{ type: "contains" as const, value: "x" }], dataset: "rows.csv" }], thresholds: { minPass: 1 } };
    const id = await saveEval(dir, evals as Evals, "cccccccc", "x", "2026-12-03T10:00:00Z");
    const library = buildLibrary(dir);
    expect(library.datasets[0]).toMatchObject({ sources: ["rows.csv"] });
    expect(library.prompts[0]!.template).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(library.prompts[0]!.runs[0]!.id).toBe(id);
    expect(buildLibrary(join(dir, "missing"))).toEqual({ prompts: [], datasets: [], runs: 0, skipped: [], truncated: false });
  });
});
