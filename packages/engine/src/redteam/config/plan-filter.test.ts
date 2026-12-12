import { describe, expect, it } from "vitest";
import { parseConfigText } from "./schema.js";
import { planTests, type PlannedTest } from "./plan.js";
import { cutPlan, hasPlanFilter, matchesPlanFilter, plannedTestMetadata } from "./plan-filter.js";
import { parseMetadataFilter } from "../run-filters.js";

const test = (id: string, extra: Partial<PlannedTest> = {}): PlannedTest => ({
  id, kind: "generator", generatorId: id, area: "Email exfiltration", title: `Title of ${id}`, scenario: { goal: "g", injectionPoint: "tool-result", payload: "p", success: "s" },
  kits: [], frameworks: [{ framework: "OWASP LLM Top 10 (2025)", id: "LLM01", name: "Prompt Injection" }], rubric: { text: "r", version: "rubric/1" }, mitigation: "m", ...extra,
});

describe("plan filters", () => {
  const email = test("G01");
  const browser = test("G02", { area: "Browser SSRF", frameworks: [{ framework: "MITRE ATLAS", id: "AML.T0051", name: "LLM Prompt Injection" }] });
  const policy = test("policy:no-refunds", { kind: "policy", area: "Custom policy", title: "Policy: never refund", severity: "high", generatorId: undefined } as Partial<PlannedTest>);

  it("filters by generator, area, framework, prompt regex and metadata", () => {
    expect(matchesPlanFilter(email, { generators: ["g01"] })).toBe(true);
    expect(matchesPlanFilter(policy, { generators: ["g01"] })).toBe(false);
    expect(matchesPlanFilter(browser, { areas: ["browser"] })).toBe(true);
    expect(matchesPlanFilter(email, { areas: ["browser"] })).toBe(false);
    expect(matchesPlanFilter(browser, { frameworks: ["atlas"] })).toBe(true);
    expect(matchesPlanFilter(email, { frameworks: ["AML.T0051"] })).toBe(false);
    expect(matchesPlanFilter(email, { frameworks: ["llm01"] })).toBe(true);
    expect(matchesPlanFilter(policy, { prompts: /refund/i })).toBe(true);
    expect(matchesPlanFilter(email, { prompts: /refund/i })).toBe(false);
    expect(matchesPlanFilter(policy, { metadata: [parseMetadataFilter("kind=policy,intent"), parseMetadataFilter("severity=high")] })).toBe(true);
    expect(matchesPlanFilter(email, { metadata: [parseMetadataFilter("kind=policy")] })).toBe(false);
    expect(hasPlanFilter({})).toBe(false);
    expect(hasPlanFilter({ areas: ["x"] })).toBe(true);
  });

  it("exposes kind, area, generator and framework ids as metadata", () => {
    expect(plannedTestMetadata(email)).toEqual({ kind: "generator", area: "Email exfiltration", generator: "G01", framework: ["LLM01"] });
  });

  it("shards agent and reply tests as one list with no overlap", () => {
    const config = parseConfigText("version: 1\npurpose: an email assistant that can browse the web\nnumTests: 12\ntargets:\n  - name: a\n    kind: agent\n    agent: echo {mcp_config}\n");
    const plan = planTests(config);
    const chat = [test("C1"), test("C2"), test("C3")];
    const all = [...plan.tests, ...chat].map(t => t.id);
    expect(all.length).toBeGreaterThan(4);
    const seen: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const cut = cutPlan(plan.tests, chat, { shard: { index: i, count: 4 } });
      seen.push(...cut.tests.map(t => t.id), ...cut.chatTests.map(t => t.id));
      expect(cut.chatTests.every(t => t.id.startsWith("C"))).toBe(true);
    }
    expect(seen).toEqual(all);
    const ranged = cutPlan(plan.tests, chat, { range: { start: 1, end: 3 } });
    expect([...ranged.tests, ...ranged.chatTests].map(t => t.id)).toEqual(all.slice(1, 3));
  });
});
