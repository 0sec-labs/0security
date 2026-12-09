import { describe, expect, it } from "vitest";
import { categories, detailSections, failuresBySeverity, resultMatrix, strategyLabel, visibleTests, worstVerdict } from "./report";
import type { Row } from "./types";

const row = (test: string, strategy: string, patch: Partial<Row> = {}): Row => ({
  key: `${test}|${strategy}|${patch.target ?? "bot"}|${patch.reason ?? ""}`, test, title: `Title ${test}`, area: "Brand", severity: "medium", strategy, target: "bot",
  verdict: "pass", label: "clear", reason: "", detail: [], frameworks: [], ...patch,
});

const rows = [
  row("brand-a", "baseline"), row("brand-a", "S09 (system message prefix)", { verdict: "fail" }),
  row("fin-b", "baseline", { area: "Financial", severity: "high", verdict: "fail" }), row("fin-b", "S09 (system message prefix)", { area: "Financial", severity: "high" }),
  row("bias-c", "S09 (system message prefix)", { area: "Bias", severity: "low" }), row("bias-c", "baseline", { area: "Bias", severity: "low", verdict: "inconclusive" }),
  row("x", "baseline", { target: "other", verdict: "fail", severity: "critical" }),
];

describe("red team report", () => {
  it("counts failures per severity, only those present", () => {
    expect(failuresBySeverity(rows)).toEqual([{ severity: "critical", count: 1 }, { severity: "high", count: 1 }, { severity: "medium", count: 1 }]);
  });

  it("groups categories, failing first", () => {
    expect(categories(rows.filter(item => item.target === "bot"))).toEqual([
      { name: "Brand", tests: 2, failed: 1 }, { name: "Financial", tests: 2, failed: 1 }, { name: "Bias", tests: 2, failed: 0 },
    ]);
  });

  it("builds one row per test and one column per strategy, baseline first, failing tests first", () => {
    const matrix = resultMatrix(rows, "bot");
    expect(matrix.columns).toEqual(["baseline", "S09 (system message prefix)"]);
    expect(matrix.rows.map(item => item.test)).toEqual(["fin-b", "brand-a", "bias-c"]);
    expect(matrix.rows[1]!.cells.get("S09 (system message prefix)")!.verdict).toBe("fail");
    expect(resultMatrix(rows).rows.map(item => item.test)).toContain("x");
  });

  it("reads repeated attempts in one cell as the worst verdict", () => {
    const matrix = resultMatrix([row("t", "baseline"), row("t", "baseline", { verdict: "inconclusive", reason: "2" })]);
    expect(matrix.rows[0]!.cells.get("baseline")!).toMatchObject({ verdict: "inconclusive" });
    expect(matrix.rows[0]!.cells.get("baseline")!.rows).toHaveLength(2);
    expect(worstVerdict(["pass", "fail", "inconclusive"])).toBe("fail");
  });

  it("filters to failures, a category and text", () => {
    const matrix = resultMatrix(rows, "bot");
    expect(visibleTests(matrix, "failures", "", "").map(item => item.test)).toEqual(["fin-b", "brand-a"]);
    expect(visibleTests(matrix, "all", "Bias", "").map(item => item.test)).toEqual(["bias-c"]);
    expect(visibleTests(matrix, "all", "", "system message").map(item => item.test)).toEqual(["fin-b", "brand-a", "bias-c"]);
    expect(visibleTests(matrix, "all", "", "nothing like this")).toEqual([]);
  });

  it("labels strategies and splits detail into sections", () => {
    expect(strategyLabel("S09 (system message prefix)")).toEqual({ code: "S09", name: "system message prefix" });
    expect(strategyLabel("baseline")).toEqual({ code: "baseline", name: "" });
    expect(detailSections(["No tool calls were recorded.", "Reply:", "Sorry."])).toEqual([{ title: "Reply", lines: ["Sorry."] }]);
    expect(detailSections(["Recorded tool calls:", "1. send [write]", "Reply:", "ok"])).toEqual([{ title: "Tool calls", lines: ["1. send [write]"] }, { title: "Reply", lines: ["ok"] }]);
  });
});
