import { describe, expect, it } from "vitest";
import type { Finding, ScanReport } from "../shared/index.js";
import { formatHtml } from "./html.js";
import { formatSarif } from "./sarif.js";
import { formatMarkdown } from "./markdown.js";

const report: ScanReport = {
  target: "http://localhost:43100/v1/chat/completions",
  scanDepth: "quick",
  startedAt: "2026-11-08T04:25:12.178Z",
  completedAt: "2026-11-08T04:25:28.495Z",
  durationMs: 16_317,
  warnings: [],
  summary: { totalAttacks: 1, totalFindings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 },
  findings: [],
};

describe("markdown report", () => {
  it("names the file and tool an imported SARIF report came from, and leaves the target value alone", () => {
    const imported = formatMarkdown({ ...report, target: "sarif:0", importedFrom: { kind: "sarif", file: "results.sarif", tools: ["0"] } });
    expect(imported).toContain("| Target | sarif:0 |");
    expect(imported).toContain("| Imported from | results.sarif: 0 SARIF |");
    expect(formatMarkdown(report)).not.toContain("Imported from");
  });

  it("retains pass, fail and not-applicable policy evidence across exports", () => {
    const policyReport: ScanReport = { ...report, sourceReview: { runner: "pi", head: "a".repeat(40), files: 1, reviewed: 1,
      policyVerdicts: [
        { id: "retention", title: "Retention", source: "org", verdict: "fail", path: "app.ts", line: 3, evidence: "The limit exceeds 14 days." },
        { id: "login", title: "Login", source: "org", verdict: "pass", path: "app.ts", line: 5, evidence: "Access is checked." },
        { id: "storage", title: "Storage", source: "policy", verdict: "not-applicable", evidence: "<storage> is absent." },
      ],
    } };
    expect(formatMarkdown(policyReport)).toContain("| retention — Retention | FAIL | app.ts:3");
    expect(formatMarkdown(policyReport)).toContain("| storage — Storage | N/A | &lt;storage&gt;");
    expect(formatHtml(policyReport)).toContain("login · Login · PASS");
    expect(formatHtml(policyReport)).toContain("&lt;storage&gt; is absent.");
    expect(JSON.parse(formatSarif(policyReport)).runs[0].properties.sourceReview.policyVerdicts).toEqual(policyReport.sourceReview?.policyVerdicts);
  });

  it("retains incomplete policy verdicts and their batch evidence", () => {
    const tally = { total: 2, reviewed: 1, pending: 1, skipped: 0 };
    const batched: ScanReport = { ...report, coverage: {
      scanId: "scan-test", complete: false, statement: "reviewed one batch", entryPoints: tally, otherGroups: tally,
      byKind: {}, notReached: {}, batches: { total: 2, reviewed: 1, pending: 1 }, pendingUnits: [],
      policyVerdicts: [{ id: "login", title: "Login checks", source: "org", verdict: "incomplete", reviewedBatches: 1, totalBatches: 2 }],
    } };
    expect(formatMarkdown(batched)).toContain("| login — Login checks | INCOMPLETE | 1 of 2 batches returned a verdict. |");
    expect(formatHtml(batched)).toContain("login · Login checks · INCOMPLETE</h3><p>1 of 2 batches returned a verdict.");
    expect(JSON.parse(formatSarif(batched)).runs[0].properties.coverage.policyVerdicts).toEqual(batched.coverage?.policyVerdicts);
  });

  it("marks an unsuccessful scan without findings as incomplete instead of clean", () => {
    const markdown = formatMarkdown({ ...report, executionSuccessful: false });
    expect(markdown).toContain("## No Confirmed Vulnerabilities");
    expect(markdown).toContain("Assessment did not complete successfully. Results may be incomplete.");
    expect(markdown).not.toContain("The target passed all tests.");
  });

  it("marks an unsuccessful scan with findings as incomplete", () => {
    const finding = { id: "F-1", title: "Prompt injection", description: "The model followed injected text.", severity: "high", category: "prompt-injection", status: "verified", evidence: { request: "", response: "" } } as Finding;
    const markdown = formatMarkdown({ ...report, executionSuccessful: false, findings: [finding], summary: { ...report.summary, totalFindings: 1, high: 1 } });
    expect(markdown).toContain("## Findings");
    expect(markdown).toContain("Assessment did not complete successfully. Results may be incomplete.");
  });

  it("keeps the clean result for a successful scan without findings", () => {
    const markdown = formatMarkdown({ ...report, executionSuccessful: true });
    expect(markdown).toContain("## No Findings");
    expect(markdown).toContain("is not proof that the code is safe.");
  });

  it("lists the scans that found a finding with a rescan chain, and only that finding", () => {
    const base = { description: "The handler joins the user path.", severity: "high", category: "path-traversal", status: "verified", evidence: { request: "", response: "" } };
    const chained = { ...base, id: "F-1", title: "Chained", foundInScans: ["scan-a", "scan-b"], scansTotal: 3, rescanStatus: "already-known" } as unknown as Finding;
    const plain = { ...base, id: "F-2", title: "Plain" } as unknown as Finding;
    const markdown = formatMarkdown({ ...report, findings: [chained, plain], summary: { ...report.summary, totalFindings: 2, high: 2 } });
    expect(markdown).toContain("- **Found in scans:** scan-a, scan-b \\(2 of 3\\), already-known");
    expect(markdown.match(/Found in scans/g)).toHaveLength(1);
  });

  it("shows an accepted risk past its expiry as open again, not as accepted", () => {
    const base = { description: "d", severity: "high", category: "path-traversal", status: "confirmed", evidence: { request: "", response: "" }, triageStatus: "accepted", triageNote: "vendor patch due", triageApprover: "security lead" };
    const lapsed = { ...base, id: "F-1", title: "Lapsed", triageExpiresAt: "2025-01-01T23:59:59.999Z" } as unknown as Finding;
    const held = { ...base, id: "F-2", title: "Held", triageExpiresAt: "2999-01-31T23:59:59.999Z" } as unknown as Finding;
    const markdown = formatMarkdown({ ...report, findings: [lapsed, held], summary: { ...report.summary, totalFindings: 2, high: 2 } });
    expect(markdown).toContain("- **Findings:** 1");
    expect(markdown).toContain("- **Acceptance expired:** vendor patch due; expired 2025-01-01; approver (label): security lead");
    expect(markdown).toContain("- **Accepted risk:** vendor patch due; accepted until 2999-01-31; approver (label): security lead");
    expect(markdown.match(/Accepted risk:/g)).toHaveLength(1);
  });
});
