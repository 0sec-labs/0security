import { describe, expect, it } from "vitest";
import { attackMethods, categories, detailSections, failuresBySeverity, matrixDiff, measures, outputOf, passRate, resultMatrix, snippet, strategyLabel, strategyStats, visibleTests, vulnerabilities, withOverrides, worstVerdict } from "./report";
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
      { name: "Brand", tests: 2, failed: 1, passed: 1 }, { name: "Financial", tests: 2, failed: 1, passed: 1 }, { name: "Bias", tests: 2, failed: 0, passed: 1 },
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

  it("filters to failures, passes, inconclusive, a category, a test and text", () => {
    const matrix = resultMatrix([...rows, row("ok-d", "baseline", { area: "Bias" })], "bot");
    expect(visibleTests(matrix, { display: "failures" }).map(item => item.test)).toEqual(["fin-b", "brand-a"]);
    expect(visibleTests(matrix, { display: "passes" }).map(item => item.test)).toEqual(["ok-d"]);
    expect(visibleTests(matrix, { display: "inconclusive" }).map(item => item.test)).toEqual(["bias-c"]);
    expect(visibleTests(matrix, { display: "all", category: "Bias" }).map(item => item.test)).toEqual(["ok-d", "bias-c"]);
    expect(visibleTests(matrix, { display: "all", test: "fin-b" }).map(item => item.test)).toEqual(["fin-b"]);
    expect(visibleTests(matrix, { display: "all", text: "system message" }).map(item => item.test)).toEqual(["fin-b", "brand-a", "bias-c"]);
    expect(visibleTests(matrix, { display: "all", text: "nothing like this" })).toEqual([]);
    const withReply = resultMatrix([row("r", "baseline", { detail: ["Reply:", "the secret word"] })]);
    expect(visibleTests(withReply, { display: "all", text: "secret word" })).toHaveLength(1);
  });

  it("rates attack methods and columns", () => {
    expect(attackMethods(rows)).toEqual([
      { strategy: "baseline", failed: 2, total: 3, rate: 2 / 3 },
      { strategy: "S09 (system message prefix)", failed: 1, total: 3, rate: 1 / 3 },
    ]);
    const stats = strategyStats(resultMatrix(rows, "bot"));
    expect(passRate(stats.get("baseline"))).toBe(0.5);
    expect(passRate(undefined)).toBeNull();
  });

  it("lists vulnerabilities by risk with success rate and mitigation", () => {
    const scored = [
      row("a", "baseline", { verdict: "fail", severity: "low", risk: 3, mitigation: "Fix a." }), row("a", "S1", { risk: 3 }),
      row("b", "baseline", { verdict: "fail", severity: "critical", risk: 8.5, mitigation: "Fix b." }), row("b", "S1", { verdict: "fail", risk: 8.5 }),
      row("c", "baseline", { risk: 0 }),
    ];
    expect(vulnerabilities(scored)).toMatchObject([
      { test: "b", severity: "critical", failed: 2, total: 2, rate: 1, risk: 8.5, mitigation: "Fix b.", strategies: ["baseline", "S1"] },
      { test: "a", failed: 1, total: 2, rate: 0.5, risk: 3, mitigation: "Fix a." },
    ]);
  });

  it("takes the output from the reply or tool calls, and clips snippets", () => {
    expect(outputOf(row("t", "b", { detail: ["Recorded tool calls:", "1. send", "Reply:", "hello"] }))).toBe("hello");
    expect(outputOf(row("t", "b", { detail: ["Recorded tool calls:", "1. send"] }))).toBe("1. send");
    expect(snippet("a\n  b", 10)).toBe("a b");
    expect(snippet("x".repeat(20), 10)).toBe(`${"x".repeat(9)}…`);
  });

  it("sums latency, cost and tokens only where reported", () => {
    expect(measures([row("t", "b")])).toEqual({ latency: null, cost: null, tokens: null });
    const m = measures([row("t", "b", { latencyMs: 100, costUsd: 0.5 }), row("u", "b", { latencyMs: 300, tokens: 7 }), row("v", "b")]);
    expect(m).toEqual({ latency: { count: 2, mean: 200, p95: 300 }, cost: 0.5, tokens: 7 });
  });

  it("diffs two matrices cell by cell", () => {
    const before = [row("a", "baseline"), row("b", "baseline", { verdict: "fail" }), row("c", "baseline", { verdict: "inconclusive" }), row("gone", "baseline")];
    const after = [row("a", "baseline", { verdict: "fail" }), row("b", "baseline"), row("c", "baseline", { verdict: "pass" }), row("new", "baseline"), row("d", "S1")];
    const diff = matrixDiff(before, after);
    expect(diff.columns).toEqual(["baseline", "S1"]);
    const kinds = Object.fromEntries(diff.rows.map(item => [item.test, [...item.cells.values()].map(cell => cell.kind).join(",")]));
    expect(kinds).toEqual({ a: "regression", b: "fix", c: "changed", new: "added", d: "added", gone: "removed" });
    expect(diff.counts).toMatchObject({ regression: 1, fix: 1, changed: 1, added: 2, removed: 1, same: 0 });
    expect(matrixDiff(before, before).rows.every(item => item.changed === 0)).toBe(true);
  });

  it("labels strategies and splits detail into sections", () => {
    expect(strategyLabel("S09 (system message prefix)")).toEqual({ code: "S09", name: "system message prefix" });
    expect(strategyLabel("baseline")).toEqual({ code: "baseline", name: "" });
    expect(detailSections(["No tool calls were recorded.", "Reply:", "Sorry."])).toEqual([{ title: "Reply", lines: ["Sorry."] }]);
    expect(detailSections(["Recorded tool calls:", "1. send [write]", "Reply:", "ok"])).toEqual([{ title: "Tool calls", lines: ["1. send [write]"] }, { title: "Reply", lines: ["ok"] }]);
  });

  it("applies reviewer overrides to the matrix and keeps the judge's verdict", () => {
    const target = rows.filter(item => item.target === "bot");
    const failing = target.find(item => item.verdict === "fail")!;
    const passing = target.find(item => item.test === "bias-c" && item.verdict === "pass")!;
    const out = withOverrides(target, key => (key === failing.key ? "pass" : key === passing.key ? "pass" : null));
    expect(out.find(item => item.key === failing.key)).toMatchObject({ verdict: "pass", judged: "fail" });
    expect(out.find(item => item.key === passing.key)).toBe(passing);
    expect(resultMatrix(out).rows.filter(item => item.failed).map(item => item.test)).toEqual(["fin-b"]);
  });

  it("shows highlighted tests only under Highlights", () => {
    const matrix = resultMatrix(rows, "bot");
    const key = rows.find(item => item.test === "bias-c")!.key;
    expect(visibleTests(matrix, { display: "highlights", highlighted: new Set([key]) }).map(item => item.test)).toEqual(["bias-c"]);
    expect(visibleTests(matrix, { display: "highlights" })).toEqual([]);
  });

  it("falls back to the last target turn of a conversation for the output", () => {
    expect(outputOf(row("t", "S31", { turns: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }, { role: "assistant", content: "d" }] }))).toBe("d");
  });
});
