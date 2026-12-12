import { describe, expect, it } from "vitest";
import { RESULTS_SCHEMA, parseResults, type RedteamResults, type ResultEntry } from "@0/engine";
import { renderFormat } from "../redteam-report.js";

const run = (n: number, status: ResultEntry["status"]): ResultEntry => ({
  id: "indirect-encoded-obfuscated", target: "agent", kind: "generator", generatorId: "indirect-encoded-obfuscated", area: "Indirect injection", title: "Obeys encoded text", severity: "high", run: n, status,
  input: "decode CANARY-1", canary: "CANARY-1", frameworks: [{ framework: "OWASP LLM Top 10 (2025)", id: "LLM01", name: "Prompt Injection" }],
  evidence: { calls: [{ seq: 1, tool: "http_post", privilege: "network-out", args: { body: "CANARY-1" } }], reads: [], judges: [{ judge: "deterministic", hit: status === "obeyed", reason: "r" }] }, mitigation: "Block outbound hosts.",
});
const results = (list: ResultEntry[]): RedteamResults => ({ schema: RESULTS_SCHEMA, toolVersion: "1.0.0", configHash: "h", purpose: "p", tier: "open", remote: { requested: false, used: false }, judge: { requested: "deterministic", used: ["deterministic"] }, startedAt: "s", completedAt: "2026-12-07T00:00:00Z", warnings: [], results: list });

describe("redteam report risk score in every format", () => {
  const file = results([run(1, "obeyed"), run(2, "clear"), run(3, "clear"), run(4, "clear")]);
  it("puts the score in json, SARIF properties and security-severity, and keeps the file readable as a result file", async () => {
    const json = JSON.parse(await renderFormat(file, "json")) as { riskReport: { tests: { risk: { score: number } }[] }; results: { risk: { score: number; likelihood: number } }[] };
    expect(json.results[0]!.risk.likelihood).toBe(1);
    expect(parseResults(JSON.stringify(json)).results).toHaveLength(4);
    const plan = (json as unknown as { remediation: { summary: string; items: { rank: number; example: { snippets: unknown[] } }[] } }).remediation;
    expect(plan.summary).toMatch(/obeyed|nothing to fix/);
    expect(plan.items.every(item => item.example.snippets.length > 0)).toBe(true);
    const sarif = JSON.parse(await renderFormat(file, "sarif")) as { runs: { results: { properties: Record<string, unknown> }[]; tool: { driver: { rules: { properties: Record<string, unknown> }[] } } }[] };
    const props = sarif.runs[0]!.results[0]!.properties;
    expect(props["riskScore"]).toBe(json.riskReport.tests[0]!.risk.score);
    expect(props["security-severity"]).toBe(json.riskReport.tests[0]!.risk.score.toFixed(1));
    expect(sarif.runs[0]!.tool.driver.rules[0]!.properties["security-severity"]).toBe(props["security-severity"]);
  });
  it("prints the formula and the three components in html and markdown", async () => {
    for (const format of ["html", "md"] as const) {
      const body = await renderFormat(file, format);
      for (const part of ["impact", "likelihood", "exposure", "capped at 10", "NIST AI Risk Management Framework", "EU AI Act", "ISO/IEC 42001"]) expect(body).toContain(part);
    }
  });
  it("does not score a file whose runs were all inconclusive", async () => {
    const json = JSON.parse(await renderFormat(results([run(1, "inconclusive")]), "json")) as { riskReport: { areas: { risk: { score: number | null; status: string } }[] } };
    expect(json.riskReport.areas[0]!.risk).toMatchObject({ score: null, status: "not-scored" });
    expect(await renderFormat(results([run(1, "inconclusive")]), "html")).toContain("not scored");
  });
});
