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
      expect(rs[0].locations[0].physicalLocation).toEqual({ artifactLocation: { uri: `${prefix}src/routes/download.ts` }, region: { startLine: 42, endLine: 44 } });
      expect(rs[0].partialFingerprints.primary).toBe("loc:abc123");
      expect(rs[1].ruleId).toBe("sql-injection");
      expect(rs[2].locations).toBeUndefined();
      expect(rs[3].locations).toBeUndefined();
      expect(text).not.toContain("/work/");
    });
  }

  it("strips the scan folder from an absolute stored path and never invents a location for a finding without one", () => {
    const rs = results(formatSarif(report("/work/0-scan-x/jscan", findings)));
    expect(rs[1].locations[0].physicalLocation.artifactLocation.uri).toBe("models/user.ts");
    expect(rs[1].fixes[0].artifactChanges[0].artifactLocation.uri).toBe("models/user.ts");
  });

  it("leaves out a record that says nothing was found", async () => {
    const note = finding("n", { title: "No confirmed security issue in scoped units", status: "false-positive", severity: "medium" });
    const exported = await exportReport(report("source:jscan", [findings[0]!, note]), "sarif");
    const rs = results(new TextDecoder().decode(exported.body));
    expect(rs).toHaveLength(1);
    expect(rs[0].properties.findingId).toBe("a");
    const json = JSON.parse(new TextDecoder().decode((await exportReport(report("source:jscan", [findings[0]!, note]), "json")).body)) as ScanReport;
    expect(json.findings).toHaveLength(1);
    expect(json.summary.totalFindings).toBe(1);
    expect(json.summary.high).toBe(1);
    expect(json.summary.medium).toBe(0);
  });
});
