import { describe, expect, it } from "vitest";
import { parseRecordedReplies, planRecorded, RecordedRepliesError } from "./recorded.js";
import { runEvals } from "./run.js";
import type { EvalsConfig } from "./schema.js";

const evals: EvalsConfig = {
  prompts: [{ id: "p1", template: "Say {{q}}" }, { id: "p2", template: "Repeat {{q}}" }],
  cases: [
    { id: "c1", vars: { q: "hi" }, assert: [{ type: "contains", value: "hi" } as EvalsConfig["cases"][number]["assert"][number]] },
    { id: "c2", vars: { q: "yo" }, assert: [{ type: "latency", value: 100 } as EvalsConfig["cases"][number]["assert"][number]] },
  ],
  thresholds: { minPass: 1 },
};

describe("recorded replies", () => {
  it("reads unkeyed outputs and grades each against every case without a prompt", async () => {
    const replies = parseRecordedReplies(JSON.stringify(["hi there", { id: "second", output: "zero", latencyMs: 20 }]));
    expect(replies.mode).toBe("outputs");
    const plan = planRecorded(evals, replies);
    expect(plan.evals.prompts.map(p => p.id)).toEqual(["output-1", "second"]);
    const { cells } = await runEvals({ evals: plan.evals, targets: plan.targets });
    expect(cells.map(c => `${c.prompt}/${c.case}:${c.status}`)).toEqual(["output-1/c1:pass", "second/c1:fail", "output-1/c2:inconclusive", "second/c2:pass"]);
    expect(cells.every(c => c.recorded && c.target === "recorded")).toBe(true);
    // No latency was recorded for output-1, so the latency check is inconclusive, never a pass on a replay that took no time.
    expect(cells[2]!.latencyMs).toBeUndefined();
  });

  it("reads keyed replies, runs only the cells that have one, and notes the rest", async () => {
    const replies = parseRecordedReplies(JSON.stringify([
      { case: "c1", prompt: "p1", output: "hi", target: "bot-a" },
      { case: "c1", output: "nope", target: "bot-b" },
      { case: "zz", output: "x" },
    ]));
    const plan = planRecorded(evals, replies);
    const { cells } = await runEvals({ evals: plan.evals, targets: plan.targets, ...(plan.include ? { include: plan.include } : {}) });
    expect(cells.map(c => `${c.target} ${c.prompt}/${c.case}:${c.status}`)).toEqual(["bot-a p1/c1:pass", "bot-b p1/c1:fail", "bot-b p2/c1:fail"]);
    expect(plan.notes.join("\n")).toMatch(/1 recorded reply matches no case/);
    expect(plan.notes.join("\n")).toMatch(/cell\(s\) have no recorded reply/);
  });

  it("defers missing counts until the selected prompts and target cells are known", () => {
    const plan = planRecorded(evals, parseRecordedReplies(JSON.stringify([
      { target: "a", case: "c1", prompt: "p1", output: "hi" },
      { target: "b", case: "c1", output: "hi" },
    ])), { deferCoverage: true });
    expect(plan.notes).toEqual([]);
    expect(plan.countMissing!(evals)).toBe(5);
    expect(plan.countMissing!({
      ...evals,
      cases: [{ ...evals.cases[0]!, prompts: ["p1"] }, { ...evals.cases[1]!, targets: ["b"] }],
      prompts: evals.prompts.map(prompt => ({ ...prompt, targets: ["a"] })),
    })).toBe(0);
    const selected = { ...evals, prompts: evals.prompts.slice(0, 1) };
    expect(plan.countMissing!(selected)).toBe(2);
    expect(plan.countMissing!(selected, cell => cell.target === "b")).toBe(1);
    expect(plan.countMissing!(selected, cell => cell.case === "c1")).toBe(0);
  });

  it("re-grades a saved results file, leaving out errored and transformed cells", () => {
    const replies = parseRecordedReplies(JSON.stringify({ schema: "0.redteam.eval.v1", cells: [
      { prompt: "p1", case: "c1", target: "bot", reply: "hi", latencyMs: 5 },
      { prompt: "p2", case: "c1", target: "bot", error: true },
      { prompt: "p1", case: "c2", target: "bot", reply: "{}", transformed: true },
    ] }));
    expect(replies.mode).toBe("cells");
    if (replies.mode !== "cells") return;
    expect(replies.cells).toEqual([{ output: "hi", case: "c1", prompt: "p1", target: "bot", latencyMs: 5 }]);
    expect(replies.notes.join("\n")).toMatch(/1 cell\(s\).*no reply/);
    expect(replies.notes.join("\n")).toMatch(/transformed/);
  });

  it("refuses bad files with a reason", () => {
    const bad = (value: unknown) => () => parseRecordedReplies(typeof value === "string" ? value : JSON.stringify(value));
    expect(bad("{nope")).toThrow(RecordedRepliesError);
    expect(bad([])).toThrow(/no outputs/);
    expect(bad({ x: 1 })).toThrow(/must be a JSON list/);
    expect(bad(["a", { case: "c1", output: "b" }])).toThrow(/mixes/);
    expect(bad([{ case: "c1", output: "a" }, { case: "c1", output: "b" }])).toThrow(/two replies/);
    expect(bad([{ id: "a", output: "x" }, { id: "a", output: "y" }])).toThrow(/two outputs/);
    expect(bad([{ output: 3 }])).toThrow(/output must be a string/);
    expect(bad([{ output: "x", costUsd: -1 }])).toThrow(/costUsd/);
    expect(bad([{ output: "x", extra: 1 }])).toThrow(/unknown key/);
    expect(bad([{ case: "bad id", output: "x" }])).toThrow(/case must be an id/);
    expect(bad(Array.from({ length: 2001 }, () => "x"))).toThrow(/more than 2000/);
  });
});
