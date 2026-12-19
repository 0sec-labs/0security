import { describe, expect, it } from "vitest";
import { compareImprovement, selectImprovement } from "./improvement.js";
import { isHoldoutCase } from "./eval-holdout.js";
import type { EvalResults } from "../redteam/prompt-eval/report.js";

type Cell = Parameters<typeof compareImprovement>[0]["cells"][number];
const pair = { baseline: "old", candidate: "new" };
const cell = (prompt: string, status: Cell["status"], changes: Partial<Cell> = {}): Cell =>
  ({ prompt, case: "ticket", target: "bot", status, ...changes });
const before = cell("old", "fail"), after = cell("new", "pass");

describe("matched prompt decisions", () => {
  it("accepts engine reports and isolates the requested cases", () => {
    const report: Pick<EvalResults, "cells"> = { cells: [
      { prompt: "old", case: "q", target: "bot", input: "", assertions: [], status: "fail" },
      { prompt: "new", case: "q", target: "bot", input: "", assertions: [], status: "pass" },
    ] };
    expect(compareImprovement(report, pair).recommendation).toBe("promote");
    const cells = [before, after, cell("new", "inconclusive", { case: "other" })];
    expect(compareImprovement({ cells }, { ...pair, caseIds: ["ticket"] })).toMatchObject({ recommendation: "promote", wins: 1, matched: 1, savingsPercent: null });
    expect(compareImprovement({ cells }, { ...pair, caseIds: ["ticket", "missing"] }).recommendation).toBe("inconclusive");
  });

  it("rejects a regression on a second target even when other targets improve", () => {
    const cells = [before, after, cell("old", "pass", { target: "other" }), cell("new", "fail", { target: "other" })];
    expect(compareImprovement({ cells }, pair)).toMatchObject({ recommendation: "keep", regressions: 1, wins: 1, candidate: { passRate: 0.5 } });
  });

  it("requires complete, comparable evidence", () => {
    for (const cells of [[], [before], [before, after, after], [before, { ...after, cached: true }], [before, cell("new", "inconclusive")],
      [before, { ...after, target: "other" }], [before, { ...after, repeat: { runs: 2 } }]]) {
      expect(compareImprovement({ cells }, pair).recommendation).toBe("inconclusive");
    }
    expect(compareImprovement({ cells: [before, after], stopped: true }, pair).recommendation).toBe("inconclusive");
  });

  it("requires a quality gain or measurable savings and respects both thresholds", () => {
    const cells = [cell("old", "pass", { costUsd: 1 }), cell("new", "pass", { costUsd: 0.8 })];
    expect(compareImprovement({ cells }, { ...pair, minSavingsPercent: 20 })).toMatchObject({ recommendation: "promote", savingsPercent: 20 });
    expect(compareImprovement({ cells }, { ...pair, minSavingsPercent: 21 }).recommendation).toBe("keep");
    expect(compareImprovement({ cells: [before, after] }, { ...pair, minSavingsPercent: 10 }).recommendation).toBe("inconclusive");
    expect(compareImprovement({ cells: [before, cell("new", "fail")] }, pair).recommendation).toBe("keep");
    const partial = [...cells, cell("old", "fail", { case: "other", costUsd: 0 }), cell("new", "fail", { case: "other", costUsd: 0 })];
    expect(compareImprovement({ cells: partial }, { ...pair, minPassRate: 0.8 }).recommendation).toBe("keep");
  });

  it("checks every attempt for cost, cache hits, uncertainty and regressions", () => {
    const pass = { status: "pass", costUsd: 1 } as const, fail = { status: "fail", costUsd: 1 } as const;
    const old = { ...before, attempts: [pass, fail] };
    const next = { ...after, attempts: [pass, pass] };
    expect(compareImprovement({ cells: [old, next] }, pair)).toMatchObject({ recommendation: "promote", candidate: { costUsd: 2 }, savingsPercent: 0 });
    for (const attempts of [[pass], [pass, { ...pass, cached: true }], [pass, { status: "inconclusive" } as const]]) {
      expect(compareImprovement({ cells: [old, { ...next, attempts }] }, pair).recommendation).toBe("inconclusive");
    }
    expect(compareImprovement({ cells: [old, cell("new", "fail", { attempts: [fail, fail] })] }, pair).regressions).toBe(1);
  });
});

describe("development selection and one holdout check", () => {
  const ids = Array.from({ length: 40 }, (_, i) => "ticket-" + i);
  const dev = ids.find(id => !isHoldoutCase(id))!, hold = ids.find(isHoldoutCase)!;
  const options = { baseline: "old", candidates: ["b", "a"] };
  const split = (id: string) => [cell("old", "fail", { case: id }), cell("a", "pass", { case: id }), cell("b", "pass", { case: id })];

  it("does not switch to a runner-up when the winner fails verification", () => {
    const cells = [...split(dev), ...split(hold)];
    expect(selectImprovement({ cells }, options)).toMatchObject({ winner: "a", recommendation: "promote" });
    cells[4]!.status = "fail";
    expect(selectImprovement({ cells: cells.reverse() }, options)).toMatchObject({ winner: "a", recommendation: "keep", holdout: { candidate: { id: "a" } } });
  });

  it("rejects incomplete splits and unstable row IDs", () => {
    for (const cells of [split(dev), split(hold), [...split(dev), ...split(hold), ...split("row#2")], [...split(dev), ...split(hold).slice(1)]]) {
      expect(selectImprovement({ cells }, options).recommendation).toBe("inconclusive");
    }
  });
});
