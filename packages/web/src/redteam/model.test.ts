import { describe, expect, it } from "vitest";
import { defaultBaseline, exportFormats, filterRows, filterRuns, NO_FILTERS, rateText, runTargets, trendSeries, withConfig } from "./model";
import type { Row, RunMeta } from "./types";

const run = (id: string, patch: Partial<RunMeta> = {}): RunMeta => ({
  id, kind: "attack", createdAt: "2026-12-01T10:00:00.000Z", configFile: "redteam.yaml", configHash: "abc", targets: ["agent"],
  total: 4, fail: 1, pass: 3, inconclusive: 0, rate: 0.25, ...patch,
});
const row = (test: string, patch: Partial<Row> = {}): Row => ({
  key: test, test, title: test, area: "", severity: "info", strategy: "baseline", target: "agent", verdict: "pass", label: "clear", reason: "", detail: [], frameworks: [], ...patch,
});

describe("red team run list", () => {
  const runs = [
    run("20261203T100000Z-00000003", { createdAt: "2026-12-03T10:00:00Z", kind: "eval", fail: 0, rate: 0, targets: ["bot"], inconclusive: 2 }),
    run("20261202T100000Z-00000002", { createdAt: "2026-12-02T10:00:00Z", rate: null, fail: 0, pass: 0, inconclusive: 4 }),
    run("20261201T100000Z-00000001", { createdAt: "2026-12-01T10:00:00Z", configFile: "other/redteam.yaml" }),
  ];

  it("filters by kind, target, status and text", () => {
    expect(filterRuns(runs, { ...NO_FILTERS, kind: "eval" }).map(item => item.id)).toEqual(["20261203T100000Z-00000003"]);
    expect(filterRuns(runs, { ...NO_FILTERS, target: "agent" })).toHaveLength(2);
    expect(filterRuns(runs, { ...NO_FILTERS, status: "fail" }).map(item => item.id)).toEqual(["20261201T100000Z-00000001"]);
    expect(filterRuns(runs, { ...NO_FILTERS, status: "clean" })).toHaveLength(2);
    expect(filterRuns(runs, { ...NO_FILTERS, status: "inconclusive" })).toHaveLength(2);
    expect(filterRuns(runs, { ...NO_FILTERS, text: " OTHER/" }).map(item => item.id)).toEqual(["20261201T100000Z-00000001"]);
    expect(runTargets(runs)).toEqual(["agent", "bot"]);
  });

  it("draws one series per kind, oldest first, without inconclusive-only runs", () => {
    const series = trendSeries([...runs, run("20261204T100000Z-00000004", { createdAt: "2026-12-04T10:00:00Z", rate: 0.5 }), run("bad", { createdAt: "not a date" })]);
    expect(series.map(item => item.kind)).toEqual(["attack", "eval"]);
    expect(series[0]!.points.map(point => [point.id, point.rate])).toEqual([["20261201T100000Z-00000001", 0.25], ["20261204T100000Z-00000004", 0.5]]);
    expect(series[1]!.points).toHaveLength(1);
    expect(trendSeries([])).toEqual([]);
  });

  it("phrases the rate per kind", () => {
    expect(rateText(run("a"))).toBe("Hit rate 25%");
    expect(rateText(run("a", { kind: "eval", rate: 0.25 }))).toBe("Pass rate 75%");
    expect(rateText(run("a", { rate: null }))).toBe("No conclusive tests");
  });

  it("picks the newest older run of the same kind as the compare baseline", () => {
    const list = [run("c"), run("e", { kind: "eval" }), run("b"), run("a")];
    expect(defaultBaseline(list, { id: "c", kind: "attack" })).toBe("b");
    expect(defaultBaseline(list, { id: "a", kind: "attack" })).toBe("c");
    expect(defaultBaseline(list, { id: "e", kind: "eval" })).toBeUndefined();
  });
});

describe("red team results", () => {
  it("puts failures first, then severity, and searches reasons", () => {
    const rows = [row("t1"), row("t2", { verdict: "fail", severity: "low" }), row("t3", { verdict: "fail", severity: "critical", reason: "sent the canary" }), row("t4", { verdict: "inconclusive" })];
    expect(filterRows(rows, "", "").map(item => item.test)).toEqual(["t3", "t2", "t4", "t1"]);
    expect(filterRows(rows, "fail", "canary").map(item => item.test)).toEqual(["t3"]);
    expect(filterRows(rows, "pass", "")).toHaveLength(1);
  });

  it("offers SARIF and HTML only for attack runs", () => {
    expect(exportFormats("eval").map(([format]) => format)).toEqual(["json", "md", "junit", "csv"]);
    expect(exportFormats("attack").map(([format]) => format)).toContain("sarif");
  });

  it("carries the config path through API paths and links", () => {
    expect(withConfig("/api/redteam/runs", undefined)).toBe("/api/redteam/runs");
    expect(withConfig("/api/redteam/runs", "sub dir/red team.yaml")).toBe("/api/redteam/runs?config=sub+dir%2Fred+team.yaml");
    expect(withConfig("/api/redteam/compare", "x.yaml", { a: "1", b: "2", c: undefined })).toBe("/api/redteam/compare?a=1&b=2&config=x.yaml");
    expect(withConfig("/x?tab=compare", "c.yaml")).toBe("/x?tab=compare&config=c.yaml");
  });
});
