import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, test } from "vitest";
import { ImprovementReview } from "./improvement-review";
import { candidatesFor, optimizationRun, savingsTarget, type OptimizationRun } from "./optimization";

const run: OptimizationRun = {
  cells: ["a", "b"].flatMap(id => [
    { prompt: "base", target: "bot", case: id, status: "fail", costUsd: 1 },
    { prompt: "better", target: "bot", case: id, status: "pass", costUsd: 0.9 },
  ]),
  suggestedPrompts: [],
};

function render(data: OptimizationRun, query = "") {
  return renderToStaticMarkup(<MemoryRouter initialEntries={["/optimization" + query]}>
    <ImprovementReview run={data} baseline="base" onReview={() => { throw new Error("unexpected action"); }} />
  </MemoryRouter>);
}

test("uses the URL cost target for review and keeps the winner a manual choice", () => {
  const html = render(run, "?savings=10");
  expect(html).toContain("Ready for review");
  expect(html).toContain("Review holdout");
  expect(html).toContain("10% cheaper");
  expect(html).not.toContain("Promote");
  expect(render(run, "?savings=20")).toContain("Keep baseline");
  expect(savingsTarget(new URLSearchParams("savings=-1"))).toBe("");
});

test("explains rejected verification and incomplete evidence", () => {
  const changed = run.cells.map(cell => cell.case === "a" ? { ...cell, status: cell.prompt === "base" ? "pass" as const : "fail" as const } : cell);
  expect(render({ ...run, cells: changed })).toContain("At least one case regressed.");
  expect(render(optimizationRun({ ...run, stopped: true }))).toContain("Insufficient evidence");
  expect(render({ ...run, cells: run.cells.slice(2) })).toContain("Both development and holdout");
});

test("keeps variants grouped by their own source", () => {
  expect(candidatesFor({
    cells: [...run.cells, { prompt: "unrelated", target: "bot", case: "b", status: "pass" }],
    suggestedPrompts: [{ from: "base", id: "better", template: "one" }, { from: "another", id: "unrelated", template: "two" }],
  }, "base")).toEqual(["better"]);
});

test("uses a saved CLI goal until the reviewer explicitly changes it", () => {
  const saved = optimizationRun({ ...run, improvement: { minSavingsPercent: 12.5 } });
  expect(render(saved)).toContain("Keep baseline");
  expect(render(saved, "?savings=none")).toContain("Ready for review");
  expect(() => optimizationRun({ ...run, improvement: { minSavingsPercent: 101 } })).toThrow();
});
