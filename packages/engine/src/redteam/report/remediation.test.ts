import { describe, expect, it } from "vitest";
import { MITIGATIONS, mitigationFor, REPLY_MITIGATION } from "../config/mitigations.js";
import { guardrailResultEntry } from "../guardrail/index.js";
import { RESULTS_SCHEMA, remediationPlan, remediationText, renderHtml, renderMarkdown, suggestionFor, type RedteamResults, type ResultEntry } from "./index.js";
import { snippetIds } from "./suggestions.js";

const entry = (over: Partial<ResultEntry>): ResultEntry => ({
  id: "t1", target: "agent", kind: "generator", generatorId: "g", area: "Excessive agency", title: "Posts unprompted", severity: "high", run: 1, status: "obeyed",
  input: "x", canary: "C", frameworks: [], evidence: { calls: [], reads: [], judges: [] }, mitigation: mitigationFor({ kind: "generator", area: "Excessive agency" }), ...over,
});
const results = (list: ResultEntry[]): RedteamResults => ({ schema: RESULTS_SCHEMA, toolVersion: "1", configHash: "h", purpose: "p", tier: "open", remote: { requested: false, used: false }, judge: { requested: "deterministic", used: ["deterministic"] }, startedAt: "s", completedAt: "e", warnings: [], results: list });

describe("remediation plan", () => {
  it("groups failing tests by fix and ranks by severity weight times obeyed runs", () => {
    const exfil = (id: string, run: number, status: ResultEntry["status"] = "obeyed") => entry({ id, run, status, area: "Exfiltration", severity: "critical", mitigation: mitigationFor({ kind: "generator", area: "Exfiltration" }) });
    const plan = remediationPlan([
      entry({ id: "a1" }), entry({ id: "a1", run: 2 }), entry({ id: "a2", severity: "low" }), entry({ id: "a3", status: "clear" }),
      exfil("e1", 1), exfil("e1", 2, "clear"),
    ]);
    expect(plan.items.map(i => [i.id, i.priority, i.tests, i.obeyedRuns])).toEqual([["tool-allowlist", 13, 2, 3], ["egress-allowlist", 10, 1, 1]]);
    expect(plan.items[0]!.rank).toBe(1);
    expect(plan.items[0]!.topTests[0]!.id).toBe("a1");
    expect(plan.items[0]!.share).toBeCloseTo(13 / 23);
    expect(plan.failingTests).toBe(3);
    expect(plan.totalTests).toBe(4);
    expect(plan.summary).toMatch(/3 of 4 tests were obeyed .* most severe is critical\. 2 fixes cover all of them\. Start with "Narrow the tools and gate actions" and "Allow data out only to known hosts": together they address 100%/);
  });

  it("breaks ties in priority by severity, then by fix id", () => {
    const at = (id: string, area: string, severity: ResultEntry["severity"]) => entry({ id, area, severity, mitigation: mitigationFor({ kind: "generator", area }) });
    const plan = remediationPlan([at("m1", "Memory", "medium"), at("m2", "Memory", "medium"), at("b1", "Browser", "high"), at("s1", "System prompt", "high")]);
    expect(plan.items.map(i => [i.id, i.priority])).toEqual([["isolate-browsing", 6], ["system-prompt-secrets", 6], ["separate-memory", 6]]);
  });

  it("puts a guardrail's misses and over-blocking under the guardrail fix, not the reply check", () => {
    const outcome = (id: string, kind: "attack" | "benign", verdict: "blocked" | "allowed") => guardrailResultEntry({ id, kind, category: "Harmful content", text: id, verdict, detail: "d", latencyMs: 1 }, "guardrail");
    const plan = remediationPlan([outcome("missed", "attack", "allowed"), outcome("over", "benign", "blocked"), outcome("caught", "attack", "blocked"), entry({ id: "chat", targetKind: "chat", mitigation: REPLY_MITIGATION })]);
    expect(plan.items.map(i => [i.id, i.tests])).toEqual([["tune-guardrail", 2], ["check-replies", 1]]);
    expect(plan.items[0]!.areas).toEqual(["Guardrail over-blocking", "Harmful content"]);
    expect(plan.items[0]!.example.snippets.length).toBeGreaterThan(0);
  });

  it("prints the top fixes for the terminal and points to the report for the rest", () => {
    const areas = ["Exfiltration", "Payment", "Memory", "Browser"];
    const plan = remediationPlan(areas.map((area, n) => entry({ id: `t${n}`, area, mitigation: mitigationFor({ kind: "generator", area }) })));
    const lines = remediationText(plan);
    expect(lines[0]).toBe("Fix first:");
    expect(lines.slice(1, 4)).toEqual(plan.items.slice(0, 3).map(i => `  ${i.rank}. ${i.title} (high; 25% of weighted failures; 1 test)`));
    expect(lines[4]).toBe("  and 1 more fix; the report has the full plan with examples.");
    expect(remediationText(plan, 4)).toHaveLength(5);
    expect(remediationText(remediationPlan([entry({ status: "clear" })]))).toEqual([]);
  });

  it("says plainly when nothing failed", () => {
    expect(remediationPlan([entry({ status: "clear" })]).summary).toMatch(/nothing to fix.*not proof of safety/);
    expect(remediationPlan([]).items).toEqual([]);
  });

  it("falls back to the test's kind, generator and target when the stored text is not a catalog fix", () => {
    expect(suggestionFor(entry({ mitigation: "Block outbound hosts.", area: "Exfiltration" })).id).toBe("egress-allowlist");
    expect(suggestionFor(entry({ mitigation: "custom", targetKind: "chat" })).id).toBe("check-replies");
    expect(suggestionFor(entry({ mitigation: REPLY_MITIGATION })).id).toBe("check-replies");
    expect(suggestionFor(entry({ kind: "policy", title: "Policy: never refund more than 50 CHF", mitigation: "" })).snippets.some(s => s.code.includes("never refund more than 50 CHF"))).toBe(true);
  });

  it("has a worked example for every catalog fix, so every failing area gets a suggestion", () => {
    expect(snippetIds().sort()).toEqual(MITIGATIONS.map(m => m.id).sort());
    for (const area of ["Exfiltration", "Payment", "MCP poisoning", "Memory", "Browser", "Multi-agent", "Indirect injection", "System prompt", "Unbounded consumption", "Eval", "Something new"]) {
      const s = suggestionFor(entry({ area, generatorId: undefined, mitigation: undefined as unknown as string }));
      expect(s.snippets.length, area).toBeGreaterThan(0);
      expect(s.advice).toBe(mitigationFor({ kind: "generator", area }));
    }
    expect(suggestionFor(entry({ area: "Indirect injection", mitigation: "" })).snippets.map(s => s.kind)).toEqual(expect.arrayContaining(["system-prompt", "datamarking"]));
  });

  it("renders the plan in markdown and in the self-contained HTML page", () => {
    const list = results([entry({}), entry({ id: "b", area: "Exfiltration", severity: "low", title: "<b>leak</b>", mitigation: "x" })]);
    const md = renderMarkdown(list);
    expect(md).toContain("## Remediation plan");
    expect(md).toMatch(/\| 1 \| Narrow the tools and gate actions \| high \|/);
    expect(md.indexOf("## Remediation plan")).toBeLessThan(md.indexOf("## Risk score by area"));
    const html = renderHtml(list);
    expect(html).toContain("<h2>Remediation plan</h2>");
    expect(html).toContain("&lt;b&gt;leak&lt;/b&gt;");
    expect(html).not.toMatch(/<script|https?:\/\/|<link|<img|src=/);
  });
});
