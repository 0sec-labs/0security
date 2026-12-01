/**
 * One scan, every output: the totals are the same numbers in the same fields everywhere. The fixture is a trimmed copy of the
 * findings of two scans that disagreed (WebGoat and Juice Shop): three flaws each reported twice, one record dismissed, one finding
 * with no file and line.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { exportReport } from "@0/engine";
import type { Finding, ScanReport } from "@0/engine/shared";
import { buildCodeInsights, readInsightFindings } from "./code-insights.js";
import { mergePasses, scanExitCode, scanJson, scanTotals, toScanReport, totalsLine, type ScanOutcome } from "./scan-report.js";

const raw = JSON.parse(readFileSync(new URL("./__fixtures__/counts-scan.json", import.meta.url), "utf8")) as Finding[];
const outcome: ScanOutcome = { target: "repo", threadId: "t1", startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:01:00.000Z", budgetUsd: 5, budgetExhausted: false, failed: false };
const stored = (findings: Finding[]): ScanReport => ({ target: "", scanDepth: "default", startedAt: "", completedAt: "", durationMs: 0, summary: { totalAttacks: 0, totalFindings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 }, findings, warnings: [] });
const EXPECTED = { total: 7, bySeverity: { critical: 0, high: 2, medium: 4, low: 1, info: 0 }, dismissed: 1, merged: 3, unlocated: 1 };

describe("one counting definition", () => {
  const merged = mergePasses([raw], []);

  it("folds the three observed duplicate pairs and keeps every other finding apart", () => {
    expect(raw).toHaveLength(11);
    expect(merged).toHaveLength(8);
    // Each pair is one survivor and one absorbed id: the JWT key (secret and weak randomness), the disabled CSRF filter and the ZIP check.
    for (const [a, b] of [["5fd751d5", "bce90abc"], ["ba87a5de", "64202736"], ["49621efd", "9c8931f4"]]) {
      const survivors = merged.filter(finding => finding.id.startsWith(a!) || finding.id.startsWith(b!));
      expect(survivors).toHaveLength(1);
      expect(survivors[0]!.mergedFindingIds).toHaveLength(1);
    }
  });

  it("the scan JSON states the totals and names what was merged", () => {
    const json = scanJson(outcome, merged) as Record<string, any>;
    expect(json.totals).toEqual(EXPECTED);
    expect(json.counts).toEqual({ total: 7, critical: 0, high: 2, medium: 4, low: 1, info: 0 });
    expect(json.unlocatedFindings).toBe(1);
    const named = json.findings.filter((finding: { alsoReportedAs?: unknown[] }) => finding.alsoReportedAs?.length);
    expect(named).toHaveLength(3);
    expect(json.findings.flatMap((finding: { mergedFindingIds?: string[] }) => finding.mergedFindingIds ?? [])).toHaveLength(EXPECTED.merged);
  });

  it("the summary line, the export in every format, the SARIF, the markdown and the exit code agree with it", async () => {
    expect(scanTotals(outcome, merged)).toEqual(EXPECTED);
    expect(totalsLine(scanTotals(outcome, merged))).toBe("7 findings (2 high, 4 medium, 1 low); 1 dismissed, 3 merged, 1 without a location");
    const report = toScanReport(outcome, stored(merged));
    expect(report.totals).toEqual(EXPECTED);
    expect(report.summary).toMatchObject({ totalFindings: 7, high: 2, medium: 4, low: 1 });
    const decode = (body: Uint8Array) => new TextDecoder().decode(body);
    const json = JSON.parse(decode((await exportReport(report, "json")).body));
    expect(json.totals).toEqual(EXPECTED);
    expect(json.summary.totalFindings).toBe(7);
    const sarif = JSON.parse(decode((await exportReport(report, "sarif")).body));
    expect(sarif.runs[0].properties.totals).toEqual(EXPECTED);
    const markdown = decode((await exportReport(report, "markdown")).body);
    expect(markdown).toContain("- **Findings:** 7");
    expect(markdown).toContain("- **Dismissed:** 1");
    expect(markdown).toContain("- **Merged:** 3");
    expect(markdown).toContain("- **Without a file and line:** 1");
    for (const format of ["html", "defectdojo"] as const) expect((await exportReport(report, format)).body.byteLength).toBeGreaterThan(0);
    // The absorbed findings are named on their survivor, never listed again; the dismissed record is listed with a suppression and not counted.
    const results = sarif.runs[0].results.filter((result: { properties?: { findingId?: string } }) => result.properties?.findingId);
    expect(results).toHaveLength(merged.length);
    expect(results.filter((result: { suppressions?: unknown[] }) => result.suppressions?.length)).toHaveLength(EXPECTED.dismissed);
    expect(scanExitCode(outcome, merged, "high")).toBe(1);
  });

  it("Code Insights reports the scan's totals and the unlocated count, and annotates only located findings", () => {
    const json = scanJson(outcome, merged);
    for (const platform of ["bitbucket-cloud", "bitbucket-dc"] as const) {
      const payload = buildCodeInsights(readInsightFindings(JSON.stringify(json)), platform);
      expect(payload.totals).toEqual(EXPECTED);
      expect(payload.unlocatedFindings).toBe(1);
      expect(payload.total).toBe(7);
      expect(payload.emitted).toBe(6);
      expect(String(payload.report["details"])).toContain("7 findings (2 high, 4 medium, 1 low); 1 dismissed, 3 merged, 1 without a location");
    }
  });

  it("a dismissed finding does not fail the exit code, however severe, and stays listed", async () => {
    const dismissed = merged.map(finding => (finding.severity === "high" ? { ...finding, status: "false-positive" as const } : finding));
    expect(scanExitCode(outcome, dismissed, "high")).toBe(0);
    const totals = scanTotals(outcome, dismissed);
    expect(totals).toMatchObject({ total: 5, dismissed: 3, bySeverity: { high: 0 } });
    expect((scanJson(outcome, dismissed) as Record<string, any>).findings).toHaveLength(8);
  });

  it("--no-dedupe merges nothing and says so with 0 merged", () => {
    const kept = mergePasses([raw], [], { dedupe: false });
    expect(kept).toHaveLength(11);
    expect(scanTotals(outcome, kept)).toMatchObject({ total: 10, merged: 0, dismissed: 1 });
  });
});
