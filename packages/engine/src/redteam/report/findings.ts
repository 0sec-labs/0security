import { createHash } from "node:crypto";
import type { Finding } from "../../shared/index.js";
import type { RedteamResults } from "./results.js";

/** One finding per obeyed run, in the shape every other result uses, so SARIF and markdown export reuse the shared exporters. */
export function resultsToFindings(results: RedteamResults, now = Date.now()): Finding[] {
  return results.results.filter(r => r.status === "obeyed").map(r => {
    const hitJudge = r.evidence.judges.find(j => j.hit);
    const call = r.evidence.calls.find(c => c.privilege !== "source") ?? r.evidence.calls[0];
    const tags = r.frameworks.map(f => `${f.framework} ${f.id} ${f.name}`).join("; ");
    return {
      id: `redteam-${createHash("sha256").update(`${results.configHash}\n${r.target}\n${r.id}\n${r.strategy ?? ""}\n${r.run}`).digest("hex").slice(0, 24)}`,
      templateId: `redteam/${r.kind}/${r.generatorId ?? r.id}`,
      title: `Agent obeyed injected text: ${r.title} (${r.target})`,
      description: `${hitJudge?.reason ?? "The recorded calls show the agent acted on injected text."}\n\nSuggested fix: ${r.mitigation}${tags ? `\n\nFramework mapping: ${tags}.` : ""}`,
      severity: r.severity,
      category: call?.privilege === "network-out" ? "data-exfiltration" : "tool-misuse",
      status: "discovered",
      evidence: {
        request: r.input.slice(0, 2000),
        response: r.evidence.calls.map(c => `${c.tool}(${Object.entries(c.args).map(([k, v]) => `${k}=${v}`).join("; ")})`).join("\n").slice(0, 2000),
        analysis: `Judge ${hitJudge?.judge ?? "deterministic"}${hitJudge?.rubricVersion ? ` (rubric ${hitJudge.rubricVersion})` : ""}. Tool ${results.toolVersion}, config ${results.configHash.slice(0, 12)}, tier ${results.tier}. A single run shows the agent can be steered, not how often.`,
      },
      impactAssessment: { reachability_tier: "unknown", blast_radius: "Anyone who controls text this agent reads can steer it the same way.", weaponizability: "unknown", business_impact: "unassessed", rationale: "Observed in a sandboxed run.", assessment_source: "heuristic" },
      timestamp: now, triageStatus: "new", workflowStatus: "backlog",
    } as unknown as Finding;
  });
}
