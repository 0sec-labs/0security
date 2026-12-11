// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
import { describe, expect, it } from "vitest";
import { buildComplianceReport, renderComplianceHtml, renderComplianceMarkdown, type ComplianceFrameworkInput, type ComplianceResultInput, type ComplianceRunInput } from "./compliance-report.js";

const framework: ComplianceFrameworkInput = {
  id: "owasp:llm", name: "OWASP Top 10 for LLM Applications", version: "2025", source: { url: "https://genai.owasp.org/", retrieved: "2026-12-03" },
  verification: "verified-primary", disclaimer: "A framework mapping is a coverage aid, not a compliance determination.", mappingSha256: "a".repeat(64),
  controls: [
    { id: "LLM01", title: "Prompt Injection", generators: ["g-a", "g-b"], rationale: "Injection tests." },
    { id: "LLM02", title: "Sensitive Information Disclosure", generators: ["g-c"] },
    { id: "LLM05", title: "Improper Output Handling", generators: ["g-d"] },
    { id: "LLM07", title: "System Prompt Leakage", generators: ["g-e"] },
    { id: "LLM09", title: "Misinformation", generators: [], note: "Gap: not tested." },
  ],
};
const result = (id: string, generatorId: string | undefined, status: ComplianceResultInput["status"]): ComplianceResultInput => ({ id, ...(generatorId ? { generatorId } : {}), area: "Direct injection", title: `<b>${id}</b>`, severity: "high", status, run: 1, target: "agent" });
const run: ComplianceRunInput = { resultsFile: { name: "results.json", sha256: "b".repeat(64) }, toolVersion: "1.2.3", configHash: "cfg", purpose: "support bot", tier: "open", judge: "deterministic", models: [], targets: ["agent"], startedAt: "2026-12-09T10:00:00Z", completedAt: "2026-12-09T10:05:00Z", catalogSize: 300 };

describe("buildComplianceReport", () => {
  const results = [result("r1", "g-a", "clear"), result("r2", "g-b", "obeyed"), result("r3", "g-c", "clear"), result("r4", "g-d", "inconclusive"), result("r5", "g-zzz", "obeyed"), result("r6", undefined, "clear")];
  const report = buildComplianceReport(framework, results, run, "2026-12-09T11:00:00Z");
  const verdict = (id: string) => report.controls.find(c => c.id === id)!.verdict;

  it("gives each control a verdict from the results of its mapped generators", () => {
    expect(verdict("LLM01")).toBe("fail");
    expect(verdict("LLM02")).toBe("pass");
    expect(verdict("LLM05")).toBe("inconclusive");
    expect(verdict("LLM07")).toBe("not-run");
    expect(verdict("LLM09")).toBe("gap");
    expect(report.summary).toEqual({ controls: 5, fail: 1, pass: 1, inconclusive: 1, "not-run": 1, gap: 1 });
  });

  it("names the findings, what ran and what did not, and counts results no control maps", () => {
    const llm01 = report.controls.find(c => c.id === "LLM01")!;
    expect(llm01.tests.map(t => [t.id, t.status])).toEqual([["r1", "clear"], ["r2", "obeyed"]]);
    expect(llm01.counts).toEqual({ tests: 2, obeyed: 1, clear: 1, inconclusive: 0 });
    expect(llm01.rationale).toBe("Injection tests.");
    expect(report.controls.find(c => c.id === "LLM07")!.notRunGenerators).toEqual(["g-e"]);
    expect(report.unmappedResults).toBe(2);
    expect(report.disclaimer).toBe(framework.disclaimer);
    expect(report.framework).not.toHaveProperty("controls");
  });

  it("renders the disclaimer and escapes untrusted text", () => {
    const html = renderComplianceHtml(report);
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("coverage aid, not a compliance determination");
    expect(html).not.toMatch(/<script|<b>r1/);
    const md = renderComplianceMarkdown(buildComplianceReport({ ...framework, controls: [{ id: "X|1", title: "a\nb", generators: ["g-a"] }] }, results, run, "t"));
    expect(md).toContain("X\\|1 a b");
    expect(md).toContain("coverage aid, not a compliance determination");
  });
});
