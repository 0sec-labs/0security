import { describe, expect, it } from "vitest";
import type { ScanReport } from "./shared/index.js";
import { exportReport, isReportExportFormat } from "./report-export.js";

const report: ScanReport = {
  target: "<script>repository</script>", scanDepth: "deep", startedAt: "2026-10-02T10:00:00Z", completedAt: "2026-10-02T10:01:00Z", durationMs: 60000,
  executionSuccessful: false, warnings: [{ stage: "report", message: "Run stopped before completion" }],
  summary: { totalAttacks: 1, totalFindings: 1, critical: 0, high: 1, medium: 0, low: 0, info: 0 },
  findings: [{ id: "finding-1", templateId: "source", title: "Unsafe file access", description: "File access escapes root", severity: "high", category: "path-traversal", status: "confirmed", timestamp: 1800000000000, evidence: { request: "source.ts:4", response: "root:x:0:0", analysis: "Reproduced" } }],
};
const decode = (body: Uint8Array) => new TextDecoder().decode(body);
describe("report export", () => {
  it("preserves complete report evidence and unsuccessful execution in JSON and SARIF", async () => {
    const json = await exportReport(report, "json", "../unsafe\r\nfilename");
    expect(JSON.parse(decode(json.body))).toEqual({ ...report, totals: { total: 1, bySeverity: { critical: 0, high: 1, medium: 0, low: 0, info: 0 }, dismissed: 0, merged: 0, unlocated: 1 } });
    expect(json.filename).not.toMatch(/[\/\r\n]/);
    expect(json.contentType).toBe("application/json");
    const sarif = JSON.parse(decode((await exportReport(report, "sarif")).body));
    expect(sarif.runs[0].invocations[0].executionSuccessful).toBe(false);
    expect(sarif.runs[0].results[0].properties.evidence.response).toBe("root:x:0:0");
  });
  it("writes a DefectDojo generic import file without evidence or unsafe paths", async () => {
    const withLocation: ScanReport = { ...report, findings: [{ ...report.findings[0]!, fingerprint: "loc:a", reviewAnnotation: { path: "src/a.ts", startLine: 4 } }, { ...report.findings[0]!, id: "finding-2", reviewAnnotation: { path: "../../etc/passwd", startLine: 1 }, status: "false-positive" }] };
    const artifact = await exportReport(withLocation, "defectdojo");
    expect(artifact.filename).toBe("0-report.defectdojo.json");
    const [first, second] = JSON.parse(decode(artifact.body)).findings;
    expect(first).toMatchObject({ title: "Unsafe file access", severity: "High", file_path: "src/a.ts", line: 4, unique_id_from_tool: "loc:a", active: true, verified: true, false_p: false });
    expect(second.file_path).toBeUndefined();
    expect(second).toMatchObject({ active: false, false_p: true });
    expect(decode(artifact.body)).not.toContain("root:x:0:0");
    const lapsed = await exportReport({ ...report, findings: [{ ...report.findings[0]!, triageStatus: "accepted", triageExpiresAt: "2020-01-01T00:00:00Z" }, { ...report.findings[0]!, id: "finding-3", triageStatus: "accepted" }] }, "defectdojo");
    const [expired, accepted] = JSON.parse(decode(lapsed.body)).findings;
    expect(expired).toMatchObject({ active: true, risk_accepted: false });
    expect(accepted).toMatchObject({ active: false, risk_accepted: true });
  });
  it("renders readable Markdown and escapes report HTML", async () => {
    expect(decode((await exportReport(report, "markdown")).body)).toContain("Unsafe file access");
    const html = decode((await exportReport(report, "html")).body);
    expect(html).toContain("&lt;script&gt;repository&lt;/script&gt;");
    expect(html).not.toContain("<script>repository</script>");
  });
  it("returns a PDF document using the existing renderer", async () => {
    const contextual = { ...report, findings: report.findings.map(f => ({ ...f, businessContext: { provenance: "operator" as const, repository: "shop", tags: ["payments" as const], notes: [], shift: 1, score: 4, rationale: "ranked higher (+1): payments" } })) };
    const pdf = await exportReport(contextual, "pdf");
    expect(decode(pdf.body.subarray(0, 5))).toBe("%PDF-");
    expect(pdf.contentType).toBe("application/pdf");
  });
  it("keeps advisory outcomes and limitations visible without changing execution status", async () => {
    const reviewed: ScanReport = {
      ...report, findings: [], executionSuccessful: true,
      warnings: [{ stage: "dedupe", message: "Some evidence could not be compared." }],
      reviewChecks: [
        { id: "ownership", name: "Ownership <check>", status: "issue", reason: "Owner is not checked.", fix: "Check ownership before access." },
        { id: "deployment", name: "Deployment", status: "unknown", reason: "Deployment evidence is unavailable.", fix: "" },
        { id: "literal", name: "Literal input", status: "pass", reason: "Input remains literal data.", fix: "" },
      ],
    };
    const html = decode((await exportReport(reviewed, "html")).body);
    for (const check of reviewed.reviewChecks!) {
      expect(html).toContain(check.status.toUpperCase());
      expect(html).toContain(check.reason);
      if (check.fix) expect(html).toContain(check.fix);
    }
    expect(html).toContain("Ownership &lt;check&gt;");
    expect(html).not.toContain("Ownership <check>");
    expect(html).toContain("Some evidence could not be compared.");
    expect(html).not.toContain("Assessment did not complete successfully.");
    expect(JSON.parse(decode((await exportReport(reviewed, "sarif")).body)).runs[0].invocations[0].executionSuccessful).toBe(true);
  });
  it("names the cause in Markdown and HTML when a scan did not finish", async () => {
    const failed: ScanReport = { ...report, executionSuccessful: false, scanFailure: { cause: "provider_timeout", message: "The model provider did not answer in time: <b>x</b>." } };
    const markdown = decode((await exportReport(failed, "markdown")).body);
    expect(markdown).toContain("The scan did not finish: The model provider did not answer in time");
    expect(markdown).not.toContain("Assessment did not complete successfully.");
    const html = decode((await exportReport(failed, "html")).body);
    expect(html).toContain("The scan did not finish: The model provider did not answer in time: &lt;b&gt;x&lt;/b&gt;.");
    const bare = decode((await exportReport({ ...failed, scanFailure: undefined }, "markdown")).body);
    expect(bare).toContain("Assessment did not complete successfully.");
  });
  it("rejects unsupported formats before invoking a renderer", async () => {
    expect(isReportExportFormat("terminal")).toBe(false);
    await expect(exportReport(report, "exe" as never)).rejects.toThrow("Unsupported");
  });
});
