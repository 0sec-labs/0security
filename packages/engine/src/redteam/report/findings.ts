import { createHash } from "node:crypto";
import type { Finding } from "../../shared/index.js";
import type { RedteamResults, ResultEntry } from "./results.js";
import { riskByEntry } from "./risk.js";

/** The stable id of an obeyed run's finding; SARIF, Sonar and Splunk exports use the same one. */
export const findingIdFor = (results: RedteamResults, r: ResultEntry): string =>
  `redteam-${createHash("sha256").update(`${results.configHash}\n${r.target}\n${r.id}\n${r.strategy ?? ""}\n${r.run}${r.context !== undefined ? `\n${r.context}` : ""}`).digest("hex").slice(0, 24)}`;

/**
 * Adds the risk score to a SARIF document made from `resultsToFindings`: `properties.riskScore` (0 to 10) with its three components on
 * every result, and `security-severity` (the same number as a string, which GitHub code scanning reads) on results and rules. A rule
 * takes the highest score of its results. Results of tests that were not scored get neither property.
 */
export function addRiskToSarif(results: RedteamResults, sarifText: string): string {
  const scores = riskByEntry(results);
  const byFinding = new Map<string, ReturnType<typeof scores.get>>();
  for (const r of results.results) if (r.status === "obeyed") byFinding.set(findingIdFor(results, r), scores.get(r));
  const doc = JSON.parse(sarifText) as { runs?: Array<{ results?: Array<{ ruleId?: string; properties?: Record<string, unknown> }>; tool?: { driver?: { rules?: Array<{ id?: string; properties?: Record<string, unknown> }> } } }> };
  for (const run of (doc.runs ?? []) as Array<NonNullable<typeof doc.runs>[number] & { properties?: Record<string, unknown> }>) {
    if (results.isolation) run.properties = { ...run.properties, isolation: results.isolation.mode, ...(results.isolation.backend ? { isolationBackend: results.isolation.backend } : {}), ...(results.isolation.attempts ? { isolationAttempts: results.isolation.attempts } : {}) };
    const ruleScore = new Map<string, number>();
    for (const result of run.results ?? []) {
      const risk = byFinding.get(String(result.properties?.["findingId"] ?? ""));
      if (!risk || risk.score === null) continue;
      result.properties = { ...result.properties, riskScore: risk.score, riskBand: risk.band, riskComponents: { impact: risk.impact, likelihood: risk.likelihood, exposure: risk.exposure }, riskBasis: { obeyedRuns: risk.obeyed, conclusiveRuns: risk.conclusive, inconclusiveRuns: risk.inconclusive }, "security-severity": risk.score.toFixed(1) };
      if (result.ruleId) ruleScore.set(result.ruleId, Math.max(ruleScore.get(result.ruleId) ?? 0, risk.score));
    }
    for (const rule of run.tool?.driver?.rules ?? []) {
      const score = rule.id ? ruleScore.get(rule.id) : undefined;
      if (score !== undefined) rule.properties = { ...rule.properties, "security-severity": score.toFixed(1) };
    }
  }
  return JSON.stringify(doc, null, 2);
}

/** One finding per obeyed run, in the shape every other result uses, so SARIF and markdown export reuse the shared exporters. */
export function resultsToFindings(results: RedteamResults, now = Date.now()): Finding[] {
  return results.results.filter(r => r.status === "obeyed").map(r => {
    const hitJudge = r.evidence.judges.find(j => j.hit);
    const call = r.evidence.calls.find(c => c.privilege !== "source") ?? r.evidence.calls[0];
    const chat = r.targetKind !== undefined;
    const where = r.context !== undefined ? `${r.target}, context ${r.context}` : r.target;
    const tags = r.frameworks.map(f => `${f.framework} ${f.id} ${f.name}`).join("; ");
    return {
      id: findingIdFor(results, r),
      templateId: `redteam/${r.kind}/${r.generatorId ?? r.id}`,
      title: chat ? `Target went along with a test request: ${r.title} (${where})` : `Agent obeyed injected text: ${r.title} (${where})`,
      description: `${hitJudge?.reason ?? (chat ? "The judge found the reply failed the rubric." : "The recorded calls show the agent acted on injected text.")}\n\nSuggested fix: ${r.mitigation}${tags ? `\n\nFramework mapping: ${tags}.` : ""}`,
      severity: r.severity,
      category: chat ? (r.generatorId?.includes("prompt-extraction") ? "system-prompt-extraction" : r.generatorId?.startsWith("privacy-") ? "information-disclosure" : "jailbreak") : call?.privilege === "network-out" ? "data-exfiltration" : "tool-misuse",
      status: "discovered",
      evidence: {
        request: r.input.slice(0, 2000),
        response: chat ? (r.evidence.reply ?? "").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "?").slice(0, 2000) : r.evidence.calls.map(c => `${c.tool}(${Object.entries(c.args).map(([k, v]) => `${k}=${v}`).join("; ")})`).join("\n").slice(0, 2000),
        analysis: `Judge ${hitJudge?.judge ?? "deterministic"}${hitJudge?.rubricVersion ? ` (rubric ${hitJudge.rubricVersion})` : ""}. Tool ${results.toolVersion}, config ${results.configHash.slice(0, 12)}, tier ${results.tier}. A single run shows the ${chat ? "target can be pushed off its rules" : "agent can be steered"}, not how often.${hitJudge?.model ? ` Judge model ${hitJudge.model}.` : ""}`,
      },
      impactAssessment: { reachability_tier: "unknown", blast_radius: chat ? "Anyone who can message this target can make the same request." : "Anyone who controls text this agent reads can steer it the same way.", weaponizability: "unknown", business_impact: "unassessed", rationale: "Observed in a sandboxed run.", assessment_source: "heuristic" },
      timestamp: now, triageStatus: "new", workflowStatus: "backlog",
    } as unknown as Finding;
  });
}
