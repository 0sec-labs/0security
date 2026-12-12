import { describe, expect, it } from "vitest";
import { applyFilters, availableFields, fieldValues, filterLabel, formatFilter, matchesFilter, parseFilter, validFilter, type ReportFilter } from "./report-filter";
import type { Row } from "./types";

const row = (test: string, strategy: string, patch: Partial<Row> = {}): Row => ({
  key: `${test}|${strategy}`, test, title: `Title ${test}`, area: "Brand", severity: "medium", strategy, target: "bot",
  verdict: "pass", label: "clear", reason: "", detail: [], frameworks: [], ...patch,
});

const rows = [
  row("a", "S09 (system message prefix)", { severity: "high", verdict: "fail", risk: 8.5, tags: ["pii", "EU"], generator: "harmbench", latencyMs: 1200 }),
  row("b", "baseline", { severity: "low", risk: 2, tags: ["finance"], costUsd: 0.002 }),
  row("c", "S12 (base64)", { severity: "critical", area: "Financial", frameworks: [{ framework: "OWASP LLM", id: "LLM01", name: "Prompt injection" }] }),
];
const ids = (filters: ReportFilter[]) => applyFilters(rows, filters).map(item => item.test);

describe("report filters", () => {
  it("matches text fields case-insensitively with is, is not, contains, does not contain and is set", () => {
    expect(ids([{ field: "severity", op: "is", value: "HIGH" }])).toEqual(["a"]);
    expect(ids([{ field: "severity", op: "is-not", value: "high" }])).toEqual(["b", "c"]);
    expect(ids([{ field: "area", op: "contains", value: "fin" }])).toEqual(["c"]);
    expect(ids([{ field: "area", op: "not-contains", value: "fin" }])).toEqual(["a", "b"]);
    expect(ids([{ field: "generator", op: "exists", value: "" }])).toEqual(["a"]);
    expect(ids([{ field: "framework", op: "contains", value: "llm01" }])).toEqual(["c"]);
  });

  it("matches a strategy by full name or code", () => {
    expect(ids([{ field: "strategy", op: "is", value: "s09" }])).toEqual(["a"]);
    expect(ids([{ field: "strategy", op: "is", value: "S12 (base64)" }])).toEqual(["c"]);
    expect(ids([{ field: "strategy", op: "is-not", value: "baseline" }])).toEqual(["a", "c"]);
  });

  it("reads many-valued tags as any for the positive operators and none for the negative ones", () => {
    expect(ids([{ field: "tag", op: "is", value: "eu" }])).toEqual(["a"]);
    expect(ids([{ field: "tag", op: "is-not", value: "pii" }])).toEqual(["b", "c"]);
    expect(ids([{ field: "tag", op: "exists", value: "" }])).toEqual(["a", "b"]);
  });

  it("compares metrics, and a row without the metric fails every comparison", () => {
    expect(ids([{ field: "risk", op: "gt", value: "5" }])).toEqual(["a"]);
    expect(ids([{ field: "risk", op: "lte", value: "2" }])).toEqual(["b"]);
    expect(ids([{ field: "risk", op: "gte", value: "2" }])).toEqual(["a", "b"]);
    expect(ids([{ field: "risk", op: "lt", value: "9" }])).toEqual(["a", "b"]);
    expect(ids([{ field: "risk", op: "eq", value: "2" }])).toEqual(["b"]);
    expect(ids([{ field: "risk", op: "neq", value: "2" }])).toEqual(["a"]);
    expect(ids([{ field: "risk", op: "defined", value: "" }])).toEqual(["a", "b"]);
    expect(ids([{ field: "cost", op: "gt", value: "0" }])).toEqual(["b"]);
    expect(ids([{ field: "latency", op: "gte", value: "1000" }])).toEqual(["a"]);
  });

  it("stacks filters with AND and skips invalid ones", () => {
    expect(ids([{ field: "risk", op: "defined", value: "" }, { field: "severity", op: "is", value: "low" }])).toEqual(["b"]);
    expect(ids([{ field: "risk", op: "gt", value: "nope" }, { field: "nope", op: "is", value: "x" }])).toEqual(["a", "b", "c"]);
    expect(ids([])).toEqual(["a", "b", "c"]);
  });

  it("validates operators against the field kind and needs a value unless the operator takes none", () => {
    expect(validFilter({ field: "severity", op: "gt", value: "1" })).toBeNull();
    expect(validFilter({ field: "score", op: "is", value: "1" })).toBeNull();
    expect(validFilter({ field: "severity", op: "is", value: "  " })).toBeNull();
    expect(validFilter({ field: "tag", op: "exists", value: "ignored" })).toEqual({ field: "tag", op: "exists", value: "" });
    expect(validFilter({ field: "score", op: "lt", value: " 0.5 " })).toEqual({ field: "score", op: "lt", value: "0.5" });
  });

  it("round-trips through the URL form, values may hold colons", () => {
    const filter: ReportFilter = { field: "reason", op: "contains", value: "a:b:c" };
    expect(formatFilter(filter)).toBe("reason:contains:a:b:c");
    expect(parseFilter(formatFilter(filter))).toEqual(filter);
    expect(parseFilter("score:lt:0.5")).toEqual({ field: "score", op: "lt", value: "0.5" });
    expect(parseFilter("severity")).toBeNull();
    expect(parseFilter("severity:between:1")).toBeNull();
    expect(parseFilter("score:lt:abc")).toBeNull();
  });

  it("offers only the fields the rows have, and their values most common first", () => {
    const fields = availableFields(rows, "attack").map(field => field.id);
    expect(fields).toEqual(expect.arrayContaining(["severity", "strategy", "area", "generator", "tag", "framework", "risk", "latency", "cost"]));
    expect(fields).not.toContain("score");
    expect(fields).not.toContain("language");
    const evalRows = [row("case-1", "prompt-a", { severity: "info", score: 0.4 }), row("case-2", "prompt-b", { severity: "info", score: 0.9 })];
    const evalFields = availableFields(evalRows, "eval");
    expect(evalFields.map(field => field.id)).not.toContain("severity");
    expect(evalFields.find(field => field.id === "strategy")!.label).toBe("Prompt");
    expect(applyFilters(evalRows, [{ field: "score", op: "lt", value: "0.5" }]).map(item => item.test)).toEqual(["case-1"]);
    expect(fieldValues([...rows, row("d", "baseline", { tags: ["pii"] })], "tag")).toEqual(["pii", "EU", "finance"]);
    expect(fieldValues(rows, "risk")).toEqual([]);
  });

  it("labels chips in plain words", () => {
    expect(filterLabel({ field: "severity", op: "is", value: "high" })).toBe("Severity is high");
    expect(filterLabel({ field: "score", op: "lt", value: "0.5" })).toBe("Score < 0.5");
    expect(filterLabel({ field: "tag", op: "exists", value: "" })).toBe("Tag is set");
    expect(filterLabel({ field: "strategy", op: "not-contains", value: "x" }, "eval")).toBe("Prompt does not contain x");
    expect(matchesFilter(rows[0]!, { field: "unknown", op: "is", value: "x" })).toBe(true);
  });
});
