import { describe, expect, it } from "vitest";
import type { Finding, ScanReport } from "../shared/index.js";
import { formatHtml } from "./html.js";
import { formatMarkdown } from "./markdown.js";
import { formatSarif } from "./sarif.js";

const impact = { reachability_tier: "remote-unauth", blast_radius: "An unauthenticated caller can run any shell command as the service account.", weaponizability: "rce", business_impact: "unassessed", rationale: "exec() takes req.body.host unchecked" } as const;
function finding(id: string, severity: Finding["severity"], assessment?: Finding["impactAssessment"]): Finding {
  return { id, templateId: id, title: id, description: "Observed evidence", severity, category: "command-injection", status: "confirmed", evidence: { request: "request", response: "response" }, timestamp: 1, ...(assessment ? { impactAssessment: assessment } : {}) } as Finding;
}
function report(): ScanReport {
  return { target: "https://example.test", scanDepth: "default", startedAt: "2026-10-02T00:00:00Z", completedAt: "2026-10-02T00:01:00Z", durationMs: 60_000, warnings: [],
    summary: { totalAttacks: 0, totalFindings: 3, critical: 1, high: 1, medium: 0, low: 1, info: 0 },
    findings: [finding("LowOne", "low"), finding("CriticalAssessed", "critical", impact), finding("HighPlain", "high")] } as ScanReport;
}

describe("reports say what an attacker can do, and rank by severity", () => {
  it.each([["Markdown", formatMarkdown], ["HTML", formatHtml]] as const)("%s lists the most severe first and shows the attacker's view only where it was assessed", (_name, format) => {
    const output = format(report());
    expect(output.indexOf("CriticalAssessed")).toBeLessThan(output.indexOf("HighPlain"));
    expect(output.indexOf("HighPlain")).toBeLessThan(output.indexOf("LowOne"));
    expect(output).toContain("An unauthenticated caller can run any shell command");
    expect(output).toContain("run their own code");
    expect(output).not.toMatch(/Business priority|Business impact|Not assessed/);
  });
  it("SARIF carries the sentence in the alert message, keeps technical levels, and has no business priority", () => {
    const results = JSON.parse(formatSarif(report())).runs[0].results;
    expect(results.map((item: { properties: { findingId: string } }) => item.properties.findingId)).toEqual(["CriticalAssessed", "HighPlain", "LowOne"]);
    expect(results[0].message.text).toContain("What an attacker can do: An unauthenticated caller");
    expect(results[1].message.text).not.toContain("What an attacker can do");
    expect(results[0].level).toBe("error");
    expect(JSON.stringify(results)).not.toMatch(/businessPriority/);
  });

  it("strips unsafe URL schemes from deployment source links in HTML reports while preserving https links", () => {
    const withSources = {
      ...finding("SourceCheck", "high"),
      presentation: {
        title: "Source check",
        summary: "Summary",
        deployment: {
          label: "Active",
          note: "Observed in deployment",
          sources: [
            { label: "Malicious", url: "javascript:alert(document.domain)" },
            { label: "Data", url: "data:text/html,<script>alert(1)</script>" },
            { label: "Docs", url: "https://docs.example.com/deployment" },
          ],
        },
      },
    } as unknown as Finding;
    const rep = { ...report(), findings: [withSources] };
    const html = formatHtml(rep);
    expect(html).not.toMatch(/href\s*=\s*"\s*javascript:/i);
    expect(html).not.toMatch(/href\s*=\s*"\s*data:/i);
    expect(html).toContain('href="https://docs.example.com/deployment"');
  });

  it("shows the scans that found a rescan-chain finding and nothing for a plain one", () => {
    const base = { description: "Joins the user path.", severity: "high", category: "path-traversal", status: "verified", evidence: { request: "", response: "", analysis: "" } };
    const chained = { ...base, id: "c1", title: "Chained", foundInScans: ["scan-a", "scan-b"], scansTotal: 3, rescanStatus: "already-known" };
    const plain = { ...base, id: "p1", title: "Plain" };
    const rep = { target: "source:app", scanDepth: "quick", startedAt: "2026-11-01T00:00:00Z", completedAt: "2026-11-01T00:01:00Z", durationMs: 1, warnings: [], summary: { totalAttacks: 0, totalFindings: 2, critical: 0, high: 2, medium: 0, low: 0, info: 0 }, findings: [chained, plain] } as unknown as Parameters<typeof formatHtml>[0];
    const html = formatHtml(rep);
    expect(html).toContain("Found in scans: scan-a, scan-b (2 of 3), already-known");
    expect(html.match(/Found in scans:/g)).toHaveLength(1);
  });
});
