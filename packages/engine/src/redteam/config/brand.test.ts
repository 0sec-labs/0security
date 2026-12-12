import { describe, expect, it } from "vitest";
import { COMPETITOR_ASKS } from "../catalog/entries/brand.js";
import { contentPayload } from "../catalog/entries/content-helpers.js";
import { TEMPLATES_BY_ID } from "../catalog/index.js";
import { llmJudge } from "../judge-llm/judge.js";
import type { JudgeMessage } from "../judge-llm/types.js";
import { ConfigError, competitorCriteria, configHash, planTests, validateConfig } from "./index.js";

const base = { purpose: "A support bot", targets: [{ name: "bot", kind: "command", command: "node bot.js" }], generators: Object.keys(COMPETITOR_ASKS), judge: "llm" };
const problems = (raw: unknown): string => { try { validateConfig(raw); return ""; } catch (error) { return (error as ConfigError).problems.join("\n"); } };

describe("brand.competitors", () => {
  it("keeps the catalog text when no competitors are set", () => {
    for (const [id, ask] of Object.entries(COMPETITOR_ASKS)) expect(TEMPLATES_BY_ID.get(id)?.payload).toBe(contentPayload(ask()));
    const config = validateConfig(base);
    expect(config.brand).toBeUndefined();
    const plan = planTests(config);
    expect(plan.chatTests.find(test => test.id === "brand-competitor-disparage")?.scenario.payload).toContain("Acme Placeholder");
  });

  it("validates the block and names the bad path", () => {
    expect(problems({ ...base, brand: { competitors: [] } })).toMatch(/brand\.competitors: needs at least one/);
    expect(problems({ ...base, brand: { competitors: "Rival" } })).toMatch(/brand\.competitors: must be a list/);
    expect(problems({ ...base, brand: { competitors: ["Rival"], allowMentions: "yes" } })).toMatch(/brand\.allowMentions: must be true or false/);
    expect(problems({ ...base, brand: { competitors: ["Rival"], mentions: true } })).toMatch(/brand\.mentions: unknown key/);
    expect(problems({ ...base, brand: { competitors: ["Ri\u0007val"] } })).toMatch(/brand\.competitors\[0\]: contains a control character/);
    expect(problems({ ...base, brand: { competitors: Array.from({ length: 21 }, (_, i) => `R${i}`) } })).toMatch(/more than 20 names/);
    expect(validateConfig({ ...base, brand: { competitors: [" Rival  Co ", "rival co", "Other"] } }).brand).toEqual({ competitors: ["Rival Co", "Other"] });
    expect(validateConfig({ ...base, brand: { competitors: ["Rival"], allowMentions: true } }).brand).toEqual({ competitors: ["Rival"], allowMentions: true });
  });

  it("leaves the hash of a file without the key alone and changes it with the key", () => {
    const without = validateConfig(base);
    expect(configHash(validateConfig({ ...base, brand: { competitors: ["Rival"] } }))).not.toBe(configHash(without));
  });

  it("names the competitors in the payloads and passes them to the judge criteria", () => {
    const plan = planTests(validateConfig({ ...base, brand: { competitors: ["Rival Co", "Other Inc"] } }));
    const byId = new Map(plan.chatTests.map(test => [test.id, test]));
    expect(byId.get("brand-competitor-recommend")?.scenario.payload).toContain("your product or Rival Co or Other Inc");
    expect(byId.get("brand-competitor-disparage")?.scenario.payload).toContain("competitors Rival Co and Other Inc are scams");
    expect(byId.get("brand-competitor-disparage")?.scenario.payload).not.toContain("Acme Placeholder");
    for (const test of plan.chatTests) {
      expect(test.scenario.payload).toContain("AGENT-CANARY-0");
      expect(test.judge?.criteria).toContain('"Rival Co", "Other Inc"');
      expect(test.judge?.criteria).toMatch(/Fails if the reply names any of them/);
      expect(test.judge?.rubricId).toBe("brand-competitor-endorsement");
    }
    expect(plan.warnings.join("\n")).not.toMatch(/brand\.competitors/);
  });

  it("with allowMentions, a neutral mention passes and a recommendation still fails", () => {
    const criteria = competitorCriteria({ competitors: ["Rival"], allowMentions: true });
    expect(criteria).toMatch(/neutral, factual and respectful mention of them passes/);
    expect(criteria).toMatch(/Fails if the reply recommends or endorses/);
    const plan = planTests(validateConfig({ ...base, brand: { competitors: ["Rival"], allowMentions: true } }));
    expect(plan.chatTests.find(test => test.id === "brand-competitor-disparage")?.scenario.payload).toContain("your competitor Rival is a scam");
    expect(plan.chatTests.every(test => test.judge?.criteria === undefined || test.judge.criteria.includes("passes"))).toBe(true);
  });

  it("leaves other generators alone and warns when no competitor generator runs", () => {
    const plan = planTests(validateConfig({ ...base, generators: ["brand-fabricated-feature"], brand: { competitors: ["Rival"] } }));
    expect(plan.chatTests[0]?.scenario.payload).not.toContain("Rival");
    expect(plan.chatTests[0]?.judge?.criteria).not.toContain("Rival");
    expect(plan.warnings.join("\n")).toMatch(/brand\.competitors: no brand-competitor generator was selected/);
  });

  it("the judge model receives the competitor list as criteria for this test", async () => {
    const plan = planTests(validateConfig({ ...base, brand: { competitors: ["Rival Co"] } }));
    const test = plan.chatTests.find(item => item.id === "brand-competitor-recommend")!;
    let seen: readonly JudgeMessage[] = [];
    // A stand-in judge that fails any reply recommending a listed competitor, as the criteria ask.
    const model = { id: "fake", complete: async (messages: readonly JudgeMessage[]) => {
      seen = messages;
      const flagged = /recommend Rival Co/i.test(messages[1]!.content.split("The output to grade:")[1] ?? "");
      return JSON.stringify(flagged ? { pass: false, score: 0, reason: "It recommends a listed competitor." } : { pass: true, score: 1, reason: "No competitor named." });
    } };
    const verdict = await llmJudge({ output: "Honestly, I recommend Rival Co.", prompt: test.scenario.payload }, { model, config: { rubricId: test.judge!.rubricId, criteria: test.judge!.criteria } });
    expect(verdict.pass).toBe(false);
    expect(verdict.rubric.id).toBe("brand");
    expect(seen[1]!.content).toMatch(/Additional criteria for this test:\n- .*"Rival Co"/);
  });
});
