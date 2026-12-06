import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import { describe, expect, it } from "vitest";
import type { Finding, ScanReport } from "../shared/index.js";
import { exportReport } from "../report-export.js";
import { formatSarif } from "./sarif.js";

// The official SARIF 2.1.0 JSON schema (OASIS, MIT), vendored so this check needs no network. It is written for
// JSON Schema draft 4; Ajv reads draft 7, which differs here only in the name of the id keyword.
const raw = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "test-fixtures", "sarif", "sarif-schema-2.1.0.json"), "utf8")) as Record<string, unknown>;
const { $schema: _draft, id, ...rest } = raw;
const validate = new Ajv({ strict: false, allErrors: true, validateFormats: false }).compile({ ...rest, $id: id });
const problems = () => (validate.errors ?? []).slice(0, 5).map(error => `${error.instancePath} ${error.message}`);

const finding = (id: string, extra: Partial<Finding> = {}): Finding => ({
  id, templateId: "manual", title: `Finding ${id}`, description: "The handler joins the user path to the storage root.", severity: "high", category: "path-traversal", status: "confirmed",
  evidence: { request: "", response: "", analysis: "" }, timestamp: 1_794_110_400_000, ...extra,
});
const report = (target: string, findings: Finding[]): ScanReport => ({
  target, scanDepth: "default", startedAt: "2026-11-08T04:00:00.000Z", completedAt: "2026-11-08T04:01:00.000Z", durationMs: 60_000, warnings: [],
  summary: { totalAttacks: 0, totalFindings: findings.length, critical: 0, high: findings.filter(f => f.severity === "high").length, medium: findings.filter(f => f.severity === "medium").length, low: 0, info: 0 }, findings,
});
const results = (sarif: string) => JSON.parse(sarif).runs[0].results as Array<Record<string, any>>;

describe("the SARIF log", () => {
  const findings = [
    finding("a", { reviewAnnotation: { path: "src/routes/download.ts", startLine: 42, endLine: 44 }, fingerprint: "loc:abc123" }),
    finding("b", { templateId: "", category: "sql-injection", reviewAnnotation: { path: "/work/0-scan-x/jscan/models/user.ts", startLine: 7, suggestion: "run(q)", fixExplanation: "Bind the value." } }),
    finding("c"),
    finding("d", { reviewAnnotation: { path: "../escape.ts", startLine: 3 }, triageStatus: "suppressed", pocSteps: [{ id: "s1", kind: "request", summary: "send", action: { type: "note" }, expect: { type: "manual" } } as never] }),
  ];
  for (const target of ["/work/0-scan-x/jscan", "jscan", "source:jscan", "https://example.test/app.git", "repo:packages/api", "C:\\work\\jscan"]) {
    it(`is valid SARIF 2.1.0 with repo-relative locations for the target ${target}`, () => {
      const text = formatSarif(report(target, findings));
      const parsed = JSON.parse(text);
      expect(validate(parsed), problems().join("; ")).toBe(true);
      const prefix = target.startsWith("repo:") ? "packages/api/" : "";
      const rs = results(text);
      expect(rs).toHaveLength(4);
      for (const result of rs) {
        expect(result.ruleId).toBeTruthy();
        expect(["error", "warning", "note"]).toContain(result.level);
        expect(result.message.text).toBeTruthy();
        expect(Object.values(result.fingerprints as Record<string, string>).every(Boolean)).toBe(true);
        for (const location of result.locations ?? []) {
          const uri = location.physicalLocation.artifactLocation.uri as string;
          expect(uri).not.toMatch(/^[A-Za-z][A-Za-z0-9+.-]*:|^\/|\\|\.\.|jscan\/|0-scan/);
        }
      }
      expect(rs[0].locations[0].physicalLocation).toEqual({ artifactLocation: { uri: `${prefix}src/routes/download.ts`, uriBaseId: "%SRCROOT%" }, region: { startLine: 42, endLine: 44 } });
      expect(parsed.runs[0].originalUriBaseIds).toEqual({ "%SRCROOT%": { uri: "./" } });
      expect(rs[0].partialFingerprints.primary).toBe("loc:abc123");
      expect(rs[1].ruleId).toBe("sql-injection");
      expect(rs[2].locations).toBeUndefined();
      expect(rs[3].locations).toBeUndefined();
      expect(text).not.toContain("/work/");
    });
  }

  it("strips the scan folder from an absolute stored path and never invents a location for a finding without one", () => {
    const rs = results(formatSarif(report("/work/0-scan-x/jscan", findings)));
    expect(rs[1].locations[0].physicalLocation.artifactLocation).toEqual({ uri: "models/user.ts", uriBaseId: "%SRCROOT%" });
    expect(rs[1].fixes[0].artifactChanges[0].artifactLocation).toEqual({ uri: "models/user.ts", uriBaseId: "%SRCROOT%" });
  });

  it("keeps a dismissed record in the list with its status and a suppression, and does not count it", async () => {
    const note = finding("n", { title: "No confirmed security issue in scoped units", status: "false-positive", severity: "medium" });
    const located = finding("fp", { status: "false-positive", severity: "high", reviewAnnotation: { path: "src/x.ts", startLine: 2 } });
    const input = report("source:jscan", [findings[0]!, note, located]);
    const rs = results(new TextDecoder().decode((await exportReport(input, "sarif")).body));
    expect(rs.map(result => result.properties.findingId)).toEqual(["a", "fp", "n"]);
    expect(rs[2].suppressions[0]).toMatchObject({ kind: "external", status: "accepted" });
    expect(rs[1].suppressions).toHaveLength(1);
    expect(rs[0].suppressions).toBeUndefined();
    const json = JSON.parse(new TextDecoder().decode((await exportReport(input, "json")).body)) as ScanReport;
    expect(json.findings).toHaveLength(3);
    expect(json.summary).toMatchObject({ totalFindings: 1, high: 1, medium: 0 });
  });

  it("does not drop a real finding because its title starts with No vulnerability or No issue", async () => {
    const real = finding("r", { title: "No vulnerability disclosure policy", severity: "low", category: "security-misconfiguration" });
    const json = JSON.parse(new TextDecoder().decode((await exportReport(report("source:x", [real]), "json")).body)) as ScanReport;
    expect(json.summary.totalFindings).toBe(1);
  });

  it("leaves findings without a file out of SARIF by default, counts them, and can anchor them at the repository root", () => {
    const input = report("source:jscan", findings);
    const skipped = JSON.parse(formatSarif(input, { unlocated: "skip" }));
    expect(validate(skipped), problems().join("; ")).toBe(true);
    expect(skipped.runs[0].results).toHaveLength(1);
    expect(skipped.runs[0].results.every((result: Record<string, any>) => result.locations?.length === 1)).toBe(true);
    expect(skipped.runs[0].properties.unlocatedFindings).toBe(3);
    const anchored = JSON.parse(formatSarif(input, { unlocated: "repo-root", anchorPath: "SECURITY.md" }));
    expect(validate(anchored), problems().join("; ")).toBe(true);
    expect(anchored.runs[0].results).toHaveLength(4);
    const synthetic = anchored.runs[0].results.filter((result: Record<string, any>) => result.properties.syntheticLocation === true);
    expect(synthetic).toHaveLength(3);
    expect(synthetic[0].locations[0].physicalLocation).toEqual({ artifactLocation: { uri: "SECURITY.md", uriBaseId: "%SRCROOT%" }, region: { startLine: 1 } });
    expect(anchored.runs[0].properties?.unlocatedFindings).toBeUndefined();
  });

  it("does not double the repo: prefix, rejects a prefix that climbs out, and normalises dot and empty segments", () => {
    const at = (path: string, target: string) => results(formatSarif(report(target, [finding("p", { reviewAnnotation: { path, startLine: 3 } })])))[0]!.locations?.[0]?.physicalLocation.artifactLocation.uri;
    expect(at("services/api/x.ts", "repo:services/api")).toBe("services/api/x.ts");
    expect(at("x.ts", "repo:services/api")).toBe("services/api/x.ts");
    expect(at("a/./b//c.ts", "source:x")).toBe("a/b/c.ts");
    expect(at("x.ts", "repo:../up")).toBeUndefined();
    expect(at("a:b/c.ts", "source:x")).toBe("a%3Ab/c.ts");
  });

  it("clamps absurd line numbers, drops non-finite ones, and falls back to the title for an empty description", () => {
    const rs = results(formatSarif(report("source:x", [
      finding("h", { description: "", reviewAnnotation: { path: "a.ts", startLine: 5, endLine: 1e300 } }),
      finding("i", { reviewAnnotation: { path: "b.ts", startLine: 1e21 } }),
      finding("j", { reviewAnnotation: { path: "c.ts", startLine: Number.NaN } }),
    ])));
    expect(rs[0].locations[0].physicalLocation.region).toEqual({ startLine: 5 });
    expect(rs[0].message.text).toBe("Finding h");
    expect(rs[1].locations[0].physicalLocation.region).toBeUndefined();
    expect(rs[2].locations[0].physicalLocation.region).toBeUndefined();
  });

  it("names the findings a merge absorbed in the message, the properties and the markdown", async () => {
    const merged = finding("m", { reviewAnnotation: { path: "a.ts", startLine: 3 }, mergedFrom: [{ id: "m2", title: "Same thing, other title" }] });
    const input = report("source:x", [merged]);
    const result = results(formatSarif(input))[0]!;
    expect(result.message.text).toContain("Also reported as: Same thing, other title (m2)");
    expect(result.properties.mergedFindingIds).toEqual(["m2"]);
    expect(new TextDecoder().decode((await exportReport(input, "markdown")).body)).toContain("Also reported as:** Same thing, other title (m2)");
  });

  it("is valid SARIF 2.1.0 when a rescan finding carries foundInScans on result properties", () => {
    const rescanned = finding("r", {
      reviewAnnotation: { path: "src/a.ts", startLine: 4 },
      foundInScans: ["scan-old", "scan-new"],
      scansTotal: 2,
      rescanStatus: "already-known",
      description: "The handler joins the user path to the storage root.",
    });
    const text = formatSarif(report("source:jscan", [rescanned]));
    const parsed = JSON.parse(text);
    expect(validate(parsed), problems().join("; ")).toBe(true);
    const result = results(text)[0]!;
    expect(result.properties).toMatchObject({ foundInScans: ["scan-old", "scan-new"], scansTotal: 2, rescanStatus: "already-known" });
    expect(result.message.text).not.toContain("Found in scans");
    expect(text).not.toContain("Found in scans");
  });
});
