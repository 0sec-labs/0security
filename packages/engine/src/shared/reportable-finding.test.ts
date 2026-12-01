import { describe, expect, it } from "vitest";
import { findingTotals, totalsLine, withCountsOfReportable } from "./reportable-finding.js";
import { formatSarif } from "../report-formatters/sarif.js";
import type { ScanReport } from "./scan-report.js";

const f = (over: Record<string, unknown>) => ({ id: "x", severity: "medium", status: "discovered", title: "t", ...over }) as never;

describe("findingTotals", () => {
  it("counts what is not dismissed and inside scope; says how many were dismissed, merged and have no location", () => {
    const totals = findingTotals([
      f({ severity: "high", reviewAnnotation: { path: "a.ts" }, mergedFrom: [{ id: "y", title: "t" }, { id: "z", title: "t" }] }),
      f({ severity: "low" }),
      f({ severity: "critical", status: "false-positive", reviewAnnotation: { path: "b.ts" } }),
      f({ severity: "medium", triageStatus: "suppressed", reviewAnnotation: { path: "c.ts" } }),
      f({ severity: "info", scope: "out-of-scope", reviewAnnotation: { path: "d.ts" } }),
    ]);
    expect(totals).toEqual({ total: 2, bySeverity: { critical: 0, high: 1, medium: 0, low: 1, info: 0 }, dismissed: 2, merged: 2, unlocated: 1 });
    expect(totalsLine(totals)).toBe("2 findings (1 high, 1 low); 2 dismissed, 2 merged, 1 without a location");
    expect(totalsLine(findingTotals([f({ reviewAnnotation: { path: "a.ts" } })]))).toBe("1 finding (1 medium)");
  });
  it("sets the report summary and totals from the same function, also when nothing was dismissed", () => {
    const report = { summary: { totalAttacks: 0, totalFindings: 9, critical: 9, high: 0, medium: 0, low: 0, info: 0 }, findings: [f({ severity: "high" })] };
    expect(withCountsOfReportable(report as never)).toMatchObject({ summary: { totalFindings: 1, critical: 0, high: 1 }, totals: { total: 1, unlocated: 1 } });
  });
});

describe("SARIF for a dismissed record", () => {
  it("carries a suppression whether or not the triage status was ever set", () => {
    const base = { id: "a", templateId: "manual", title: "t", description: "d", severity: "high", category: "xss", status: "false-positive", timestamp: 1, evidence: { request: "r", response: "x" }, reviewAnnotation: { path: "a.ts", startLine: 1 } };
    const report = { target: "source:repo", scanDepth: "default", startedAt: "", completedAt: "", durationMs: 0, warnings: [], summary: { totalAttacks: 0, totalFindings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 }, findings: [{ ...base }, { ...base, id: "b", triageStatus: "new" }] } as unknown as ScanReport;
    const results = JSON.parse(formatSarif(report)).runs[0].results as Array<{ suppressions?: unknown[] }>;
    expect(results.map(result => result.suppressions?.length)).toEqual([1, 1]);
  });
});
