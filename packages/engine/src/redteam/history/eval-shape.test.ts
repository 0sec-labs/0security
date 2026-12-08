import { describe, expect, it } from "vitest";
import { buildResults } from "../prompt-eval/report.js";
import { runEvals, type EvalTargetRun } from "../prompt-eval/run.js";
import type { EvalsConfig } from "../prompt-eval/schema.js";
import { compareRuns } from "./compare.js";
import { extractEntries, summarizeRun } from "./summary.js";

const evals: EvalsConfig = {
  prompts: [{ id: "terse", template: "{{q}}" }],
  cases: [
    { id: "good", vars: { q: "hi" }, assert: [{ type: "contains", value: "yes" }] },
    { id: "bad", vars: { q: "hi" }, assert: [{ type: "contains", value: "nope" }] },
  ],
  thresholds: { minPass: 1 },
};
const target = (name: string, reply: string | undefined): EvalTargetRun => ({ name, kind: "chat", send: async () => (reply === undefined ? { ok: false, error: "down" } : { ok: true, reply }) });

/** The real output of the eval runner, not a hand-written shape, so the history reader cannot drift from it. */
async function realResults(replyA: string | undefined) {
  const targets = [target("a", replyA), target("b", "yes")];
  const out = await runEvals({ evals, targets, clean: text => text, stopping: () => false });
  return buildResults({ toolVersion: "t", configHash: "h", configPath: "redteam.yaml", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:01Z", minPass: 1, stopped: false, cells: out.cells, targets: targets.map(t => ({ name: t.name, kind: t.kind })), warnings: [] });
}

describe("history reads the real eval results", () => {
  it("makes one entry per cell and counts pass, fail and inconclusive", async () => {
    const results = await realResults("yes");
    const entries = extractEntries(results);
    expect(entries.map(e => [e.id, e.target, e.outcome])).toEqual([["terse/good", "a", "pass"], ["terse/bad", "a", "fail"], ["terse/good", "b", "pass"], ["terse/bad", "b", "fail"]]);
    expect(summarizeRun("eval", results)).toMatchObject({ total: 4, passed: 2, failed: 2, inconclusive: 0, passRate: 0.5, targets: ["a", "b"] });
    const down = summarizeRun("eval", await realResults(undefined));
    expect(down).toMatchObject({ total: 4, inconclusive: 2 });
  });
  it("compares two eval runs cell by cell, counting a cell that was not passing and now fails as a regression", async () => {
    const before = await realResults(undefined);
    const after = await realResults("yes");
    const diff = compareRuns({ id: "a", kind: "eval", results: before }, { id: "b", kind: "eval", results: after });
    expect(diff.regressions.map(r => [r.id, r.target, r.before, r.after])).toEqual([["terse/bad", "a", "inconclusive", "fail"]]);
    const worse = compareRuns({ id: "b", kind: "eval", results: after }, { id: "c", kind: "eval", results: await realResults("nope") });
    expect(worse.regressions.map(r => [r.id, r.target])).toEqual([["terse/good", "a"]]);
  });
});
