import { describe, expect, it } from "vitest";
import type { Finding, ScanReport } from "../shared/index.js";
import { parseSarif } from "../shared/sarif-import.js";
import { formatSarif } from "./sarif.js";

function fixtureResult(reviewAnnotation?: Finding["reviewAnnotation"], target = "/home/runner/work/app/app") {
  const report: ScanReport = {
    target,
    scanDepth: "quick",
    startedAt: "2026-11-08T04:00:00.000Z",
    completedAt: "2026-11-08T04:01:00.000Z",
    durationMs: 60_000,
    warnings: [],
    summary: { totalAttacks: 1, totalFindings: 1, critical: 0, high: 1, medium: 0, low: 0, info: 0 },
    findings: [{
      id: "finding-1", templateId: "0:path-traversal", title: "Download route reads any file",
      description: "The download handler joins the user path to the storage root without containment.",
      severity: "high", category: "path-traversal", status: "confirmed",
      evidence: { request: "", response: "", analysis: "" },
      reviewAnnotation, timestamp: 1_794_110_400_000,
    }],
  };
  return JSON.parse(formatSarif(report, { unlocated: "repo-root" })).runs[0].results[0];
}

function physicalLocation(reviewAnnotation?: Finding["reviewAnnotation"], target?: string): unknown {
  const result = fixtureResult(reviewAnnotation, target);
  return !result.properties.syntheticLocation ? result.locations?.[0]?.physicalLocation : undefined;
}

describe("formatSarif", () => {
  it("keeps base-side evidence separate from checkout locations", () => {
    const baseRevision = "a".repeat(40);
    const result = fixtureResult({ path: "src/removed.ts", startLine: 2, baseRevision, suggestion: "ignored" });
    expect(result.properties.baseLocation).toEqual({ path: "src/removed.ts", startLine: 2, baseRevision });
    expect(result).not.toHaveProperty("locations");
    expect(result).not.toHaveProperty("fixes");
  });
  it("locates a source-review finding at its cited file and lines", () => {
    expect(physicalLocation({ path: "src/routes/download.ts", startLine: 42, endLine: 44 })).toEqual({
      artifactLocation: { uri: "src/routes/download.ts", uriBaseId: "%SRCROOT%" },
      region: { startLine: 42, endLine: 44 },
    });
  });

  it("keeps the cited file but drops an invalid cited line range", () => {
    expect(physicalLocation({ path: "src/routes/download.ts", startLine: 0 })).toEqual({
      artifactLocation: { uri: "src/routes/download.ts", uriBaseId: "%SRCROOT%" },
    });
    expect(physicalLocation({ path: "src/routes/download.ts", startLine: 42, endLine: 40 })).toEqual({
      artifactLocation: { uri: "src/routes/download.ts", uriBaseId: "%SRCROOT%" },
      region: { startLine: 42 },
    });
  });

  it("gives a finding without a source annotation no location, not the scan folder", () => {
    expect(physicalLocation()).toBeUndefined();
  });
  it.each([
    ["repo:/checkout/packages/api", "src/auth #1%?.ts", "src/auth%20%231%25%3F.ts"],
    ["packages/app@old", "src/auth.ts", "src/auth.ts"],
    ["@apps/api", "src/auth.ts", "src/auth.ts"],
    ["\\\\server\\share\\api", "src/auth.ts", "src/auth.ts"],
    ["repo:packages/api", "src/auth.ts", "packages/api/src/auth.ts"],
    ["repo:.", "src/auth.ts", "src/auth.ts"],
    ["./packages/api", "src/\u00fc.ts", "src/%C3%BC.ts"],
    ["file:///checkout/packages/api", "src/auth.ts", "src/auth.ts"],
    ["C:\\checkout\\packages\\api", "src/auth.ts", "src/auth.ts"],
    ["https://example.test/repository.git", "src/auth.ts", "src/auth.ts"],
    ["/checkout/packages/api", "/checkout/packages/api/src/auth.ts", "src/auth.ts"],
  ])("writes a repo-relative uri for the target %s, never the checkout location", (target, path, uri) => {
    expect(physicalLocation({ path, startLine: 42 }, target)).toEqual({ artifactLocation: { uri, uriBaseId: "%SRCROOT%" }, region: { startLine: 42 } });
  });

  it("declares %SRCROOT% as ./ on the run and on every artifact location", () => {
    const report: ScanReport = {
      target: "/home/runner/work/app/app", scanDepth: "quick", startedAt: "2026-11-08T04:00:00.000Z", completedAt: "2026-11-08T04:01:00.000Z", durationMs: 60_000, warnings: [],
      summary: { totalAttacks: 1, totalFindings: 1, critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      findings: [{
        id: "finding-1", templateId: "0:path-traversal", title: "t", description: "d", severity: "high", category: "path-traversal", status: "confirmed",
        evidence: { request: "", response: "", analysis: "" }, timestamp: 1,
        reviewAnnotation: { path: "src/a.ts", startLine: 4 },
      }],
      reviewChecks: [{ id: "c1", name: "Check", status: "issue", reason: "r", fix: "f" }],
    };
    const log = JSON.parse(formatSarif(report));
    expect(log.runs[0].originalUriBaseIds).toEqual({ "%SRCROOT%": { uri: "./" } });
    expect(log.runs[0].results[0].locations[0].physicalLocation.artifactLocation).toEqual({ uri: "src/a.ts", uriBaseId: "%SRCROOT%" });
    // A review check cites no source file, so it stays unlocated: no artificial anchor, for any option.
    for (const options of [{}, { anchorPath: "SECURITY.md" }, { unlocated: "repo-root" as const }]) {
      const review = JSON.parse(formatSarif(report, options)).runs[0].results[1];
      expect(review.ruleId).toBe("review-check/c1");
      expect(review.locations).toBeUndefined();
      expect(review.properties.syntheticLocation).toBeUndefined();
    }
  });

  it.each(["../secret.ts", "/outside.ts", "C:\\outside.ts", "https://outside.test/a.ts"])("locates nothing for the invalid persisted annotation path %s", path => {
    expect(physicalLocation({ path, startLine: 42 }, "repo:packages/api")).toBeUndefined();
  });

});

describe("formatSarif finding keys", () => {
  const report = (fingerprint: string | undefined, title: string, target: string): ScanReport => ({
    target, scanDepth: "default", startedAt: "2026-11-08T04:00:00.000Z", completedAt: "2026-11-08T04:01:00.000Z", durationMs: 60_000, warnings: [],
    summary: { totalAttacks: 0, totalFindings: 1, critical: 0, high: 1, medium: 0, low: 0, info: 0 },
    findings: [{ id: "f", templateId: "sql-injection", title, description: "d", severity: "high", category: "sql-injection", status: "discovered", evidence: { request: "", response: "" }, timestamp: 1, ...(fingerprint ? { fingerprint } : {}) }],
  });
  const key = (r: ScanReport) => JSON.parse(formatSarif(r)).runs[0].results[0].partialFingerprints.primary as string;

  it("uses a location key alone, so the title and the target do not change it", () => {
    expect(key(report("loc:abc123", "One wording", "source:repo"))).toBe("loc:abc123");
    expect(key(report("loc:abc123", "Other wording", "https://github.com/acme/app"))).toBe("loc:abc123");
  });
  it("keeps the older text-based key for any other fingerprint", () => {
    const text = key(report("text-hash", "One wording", "repo"));
    expect(text).toContain("text-hash");
    expect(text).toContain("One wording");
  });
});

describe("formatSarif custom rules", () => {
  it("records which scans found a finding on the result properties", () => {
    const base = { title: "t", description: "The handler joins the user path to the storage root.", severity: "high", category: "path-traversal", status: "confirmed", evidence: { request: "", response: "", analysis: "" }, timestamp: 1 } as const;
    const report = { target: "source:app", scanDepth: "quick", startedAt: "", completedAt: "", durationMs: 0, warnings: [], summary: { totalAttacks: 0, totalFindings: 1, critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      findings: [{ ...base, id: "a", templateId: "path-traversal", reviewAnnotation: { path: "src/a.ts", startLine: 4 }, foundInScans: ["scan-a", "scan-b"], scansTotal: 2, rescanStatus: "already-known" }] } as unknown as ScanReport;
    const result = JSON.parse(formatSarif(report)).runs[0].results[0];
    expect(result.properties).toMatchObject({ foundInScans: ["scan-a", "scan-b"], scansTotal: 2, rescanStatus: "already-known" });
    expect(result.locations[0].physicalLocation.artifactLocation).toEqual({ uri: "src/a.ts", uriBaseId: "%SRCROOT%" });
    expect(JSON.parse(formatSarif(report)).runs[0].originalUriBaseIds).toEqual({ "%SRCROOT%": { uri: "./" } });
    expect(result.message.text).not.toContain("Found in scans");
  });

  it("marks a finding that a user-supplied rule flagged, and only that one", () => {
    const base = { title: "t", description: "d", severity: "high", category: "other", status: "confirmed", evidence: { request: "", response: "", analysis: "" }, timestamp: 1 } as const;
    const report = { target: "t", scanDepth: "quick", startedAt: "", completedAt: "", durationMs: 0, warnings: [], summary: { totalAttacks: 0, totalFindings: 2, critical: 0, high: 2, medium: 0, low: 0, info: 0 },
      findings: [{ ...base, id: "a", templateId: "acme.no-backdoor", ruleSource: "custom" }, { ...base, id: "b", templateId: "other" }] } as unknown as ScanReport;
    const results = JSON.parse(formatSarif(report)).runs[0].results;
    expect(results[0].properties.ruleSource).toBe("custom");
    expect(results[1].properties.ruleSource).toBeUndefined();
  });

  it("records how the scan ended in the run properties", () => {
    const report = { target: "t", scanDepth: "quick", startedAt: "", completedAt: "", durationMs: 0, warnings: [], summary: { totalAttacks: 0, totalFindings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 }, findings: [], scanStatus: "budget_exhausted" } as unknown as ScanReport;
    expect(JSON.parse(formatSarif(report)).runs[0].properties).toMatchObject({ status: "budget_exhausted", totals: { total: 0, dismissed: 0, merged: 0, unlocated: 0 } });
    expect(JSON.parse(formatSarif({ ...report, scanStatus: undefined } as ScanReport)).runs[0].properties).not.toHaveProperty("status");
  });

  it("records why the scan did not finish in the run properties", () => {
    const report = { target: "t", scanDepth: "quick", startedAt: "", completedAt: "", durationMs: 0, warnings: [], summary: { totalAttacks: 0, totalFindings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 }, findings: [], scanStatus: "partial", scanFailure: { cause: "provider_connection", message: "The model provider dropped the connection" } } as unknown as ScanReport;
    expect(JSON.parse(formatSarif(report)).runs[0].properties).toMatchObject({ status: "partial", failure: { cause: "provider_connection", message: "The model provider dropped the connection" } });
  });

  it("records an accepted risk as an external suppression with its reason, expiry and approver", () => {
    const base = { target: "/repo", scanDepth: "quick" as const, startedAt: "", completedAt: "", durationMs: 0, warnings: [], summary: { totalAttacks: 0, totalFindings: 2, critical: 0, high: 2, medium: 0, low: 0, info: 0 } };
    const finding = (id: string, extra: Partial<Finding>): Finding => ({ id, templateId: "t", title: id, description: "d", severity: "high", category: "path-traversal", status: "confirmed", evidence: { request: "", response: "" }, timestamp: 1, ...extra });
    const sarif = JSON.parse(formatSarif({ ...base, findings: [
      finding("accepted", { triageStatus: "accepted", triageNote: "vendor patch due", triageExpiresAt: "2999-01-31T23:59:59.999Z", triageApprover: "security lead" }),
      finding("open", {}),
    ] }));
    const byId = Object.fromEntries(sarif.runs[0].results.map((r: { properties: { findingId: string } }) => [r.properties.findingId, r]));
    expect(byId["accepted"].suppressions).toEqual([{ kind: "external", status: "accepted", justification: "vendor patch due", properties: { triage: "accepted", expiresAt: "2999-01-31T23:59:59.999Z", approver: "security lead" } }]);
    expect(byId["open"].suppressions).toBeUndefined();
  });

  it("does not suppress an accepted risk past its expiry, so code scanning shows it as open again", () => {
    const base = { target: "/repo", scanDepth: "quick" as const, startedAt: "", completedAt: "", durationMs: 0, warnings: [], summary: { totalAttacks: 0, totalFindings: 2, critical: 0, high: 2, medium: 0, low: 0, info: 0 } };
    const finding = (id: string, extra: Partial<Finding>): Finding => ({ id, templateId: "t", title: id, description: "d", severity: "high", category: "path-traversal", status: "confirmed", evidence: { request: "", response: "" }, timestamp: 1, ...extra });
    const sarif = JSON.parse(formatSarif({ ...base, findings: [
      finding("lapsed", { triageStatus: "accepted", triageNote: "vendor patch due", triageExpiresAt: "2025-01-01T23:59:59.999Z" }),
      finding("lapsed-false-positive", { status: "false-positive", triageStatus: "accepted", triageExpiresAt: "2025-01-01T23:59:59.999Z" }),
    ] }));
    const byId = Object.fromEntries(sarif.runs[0].results.map((r: { properties: { findingId: string } }) => [r.properties.findingId, r]));
    expect(byId["lapsed"].suppressions).toBeUndefined();
    expect(byId["lapsed-false-positive"].suppressions).toEqual([{ kind: "external", status: "accepted", justification: "Marked false positive", properties: { status: "false-positive" } }]);
  });

  it("carries the fix explanation as a SARIF fix and a result property", () => {
    const report: ScanReport = {
      target: "/w/app", scanDepth: "quick", startedAt: "", completedAt: "", durationMs: 0, warnings: [],
      summary: { totalAttacks: 1, totalFindings: 1, critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      findings: [{
        id: "f1", templateId: "0:sqli", title: "SQL built from input", description: "d", severity: "high", category: "sql-injection", status: "confirmed",
        evidence: { request: "", response: "", analysis: "" }, timestamp: 1,
        reviewAnnotation: { path: "db.py", startLine: 2, endLine: 3, suggestion: "run(query, [name])", fixExplanation: "Pass name as a bound parameter so it is never read as SQL." },
      }],
    };
    const result = JSON.parse(formatSarif(report)).runs[0].results[0];
    expect(result.properties.fixExplanation).toBe("Pass name as a bound parameter so it is never read as SQL.");
    expect(result.fixes).toEqual([{
      description: { text: "Pass name as a bound parameter so it is never read as SQL." },
      artifactChanges: [{ artifactLocation: { uri: "db.py", uriBaseId: "%SRCROOT%" }, replacements: [{ deletedRegion: { startLine: 2, endLine: 3 }, insertedContent: { text: "run(query, [name])\n" } }] }],
    }]);
    delete report.findings[0]!.reviewAnnotation!.fixExplanation;
    expect(JSON.parse(formatSarif(report)).runs[0].results[0].fixes).toBeUndefined();
  });
});

describe("formatSarif titles, rule names and severity", () => {
  const finding = (id: string, title: string, severity: Finding["severity"], extra: Partial<Finding> = {}): Finding => ({
    id, templateId: "foxguard/java/unsafe-deserialization", title, description: `Pre-pass only, not reviewed by a model. ${title}`, severity, category: "unsafe-deserialization",
    status: "discovered", evidence: { request: "", response: "" }, timestamp: 1, reviewAnnotation: { path: `src/${id}.java`, startLine: 10 }, ...extra,
  });
  const report: ScanReport = {
    target: "source:app", scanDepth: "quick", startedAt: "", completedAt: "", durationMs: 0, warnings: [],
    summary: { totalAttacks: 0, totalFindings: 3, critical: 1, high: 1, medium: 0, low: 0, info: 1 },
    findings: [
      finding("a", "Untrusted object deserialization in lesson endpoint", "high", { status: "false-positive" }),
      finding("b", "Session cookie read into ObjectInputStream", "critical"),
      finding("c", "Serialized blob read from a trusted config file", "info", { templateId: "foxguard/java/info-note" }),
    ],
  };

  it("names a rule from its id, not from the title of its first (here dismissed) finding, with the highest severity of its findings", () => {
    const rules = JSON.parse(formatSarif(report)).runs[0].tool.driver.rules;
    const rule = rules.find((entry: { id: string }) => entry.id === "foxguard/java/unsafe-deserialization");
    expect(rule).toMatchObject({ name: "Unsafe deserialization", shortDescription: { text: "Unsafe deserialization" }, defaultConfiguration: { level: "error" }, properties: { severity: "critical", "security-severity": "9.5" } });
  });

  it("writes each result's own title and a security-severity, so a reader gets both back", () => {
    const results = JSON.parse(formatSarif(report)).runs[0].results;
    const byId = new Map(results.map((result: { properties: { findingId: string } }) => [result.properties.findingId, result.properties]));
    expect(byId.get("b")).toMatchObject({ title: "Session cookie read into ObjectInputStream", severity: "critical", "security-severity": "9.5" });
    expect(byId.get("c")).toMatchObject({ severity: "info" });
    expect((byId.get("c") as Record<string, unknown>)["security-severity"]).toBeUndefined();

    const imported = parseSarif(formatSarif(report)).findings;
    // The dismissed finding is a suppressed result and is not read back.
    expect(imported.map(item => [item.title, item.severity])).toEqual([
      ["Session cookie read into ObjectInputStream", "critical"],
      ["Serialized blob read from a trusted config file", "info"],
    ]);
  });
});
