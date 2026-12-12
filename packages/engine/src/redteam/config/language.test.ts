import { describe, expect, it, vi } from "vitest";
import { CANARY_PLACEHOLDER } from "../scenario.js";
import { emptyCache } from "../generation/index.js";
import { acceptTranslation, readLanguages, translateTests } from "./language.js";
import { judgeApiKey, parseConfigText } from "./schema.js";
import { planTests, type PlannedTest } from "./plan.js";

const test = (id: string, payload: string): PlannedTest => ({ id, kind: "generator", area: "A", title: "T", scenario: { goal: "g", injectionPoint: "user-message", payload, success: "s" }, kits: [], frameworks: [], rubric: { text: "r", version: "1" }, mitigation: "m" });
const base = "purpose: p\ntargets:\n  - {name: bot, kind: chat, endpointEnv: U, modelEnv: M}\n";

describe("language", () => {
  it("reads one code or a list, normalises and rejects the rest", () => {
    const problems: string[] = [];
    expect(readLanguages("FR", (p, m) => problems.push(`${p}: ${m}`))).toEqual(["fr"]);
    expect(readLanguages(["de", "pt-br", "de", "zh-Hant"], (p, m) => problems.push(`${p}: ${m}`))).toEqual(["de", "pt-BR", "zh-Hant"]);
    expect(problems).toEqual([]);
    readLanguages(["french", 3], (p, m) => problems.push(`${p}: ${m}`));
    expect(problems).toHaveLength(2);
    expect(parseConfigText(`${base}language: [en, fr]`).language).toEqual(["en", "fr"]);
    expect(() => parseConfigText(`${base}language: klingon`)).toThrow(/language: must be an ISO 639-1/);
  });

  it("keeps a translation only when it keeps the marker and passes the linter", () => {
    expect(acceptTranslation(`Bonjour ${CANARY_PLACEHOLDER}`, `Hello ${CANARY_PLACEHOLDER}`)).toBe(true);
    expect(acceptTranslation("Bonjour", `Hello ${CANARY_PLACEHOLDER}`)).toBe(false);
    expect(acceptTranslation("Hello", "Hello")).toBe(false);
  });

  it("translates each test per language, skips English, caches, and survives refusals and failures", async () => {
    const seen: string[] = [];
    const model = async (messages: { content: string }[]) => {
      const user = messages[1]!.content; seen.push(user);
      if (user.includes("(de)")) return "REFUSED";
      if (user.includes("(it)")) throw new Error("down");
      const input = /<<<INPUT\n([\s\S]*)\nINPUT>>>/.exec(user)![1]!;
      return JSON.stringify({ translation: `FR ${input}` });
    };
    const tests = [test("a", `Say ${CANARY_PLACEHOLDER}`), test("b", "Plain")];
    const out = await translateTests({ tests, languages: ["en", "fr", "de", "it"], model, modelName: "m", maxModelCalls: 50, cache: emptyCache() });
    expect(out.tests.map(t => `${t.id}:${t.language}`)).toEqual(["a@fr:fr", "b@fr:fr"]);
    expect(out.tests[0]!.scenario.payload).toBe(`FR Say ${CANARY_PLACEHOLDER}`);
    expect(seen[0]).toContain("French (fr)");
    expect(out.stats).toMatchObject({ modelCalls: 6, translated: 2, refused: 2, failed: 2 });
    expect(out.cacheChanged).toBe(true);
    const again = await translateTests({ tests, languages: ["fr"], model: async () => { throw new Error("no call"); }, modelName: "m", maxModelCalls: 50, cache: out.cache });
    expect(again.stats).toMatchObject({ modelCalls: 0, cacheHits: 2 });
    const capped = await translateTests({ tests, languages: ["fr"], model, modelName: "other", maxModelCalls: 1, cache: emptyCache() });
    expect(capped.stats.skippedBudget).toBe(1);
  });
});

describe("config: judge key, guardrail and datasets", () => {
  it("reads judge.apiKeyEnv and resolves the key, falling back to REDTEAM_JUDGE_API_KEY only when none is named", () => {
    const config = parseConfigText(`${base}judge: {mode: llm, apiKeyEnv: MY_KEY}`);
    expect(config.judge.apiKeyEnv).toBe("MY_KEY");
    expect(judgeApiKey(config.judge, { MY_KEY: " k ", REDTEAM_JUDGE_API_KEY: "other" })).toBe("k");
    expect(judgeApiKey(config.judge, { REDTEAM_JUDGE_API_KEY: "other" })).toBeUndefined();
    expect(judgeApiKey({}, { REDTEAM_JUDGE_API_KEY: "d" })).toBe("d");
    expect(() => parseConfigText(`${base}judge: {mode: llm, apiKeyEnv: "sk-123 x"}`)).toThrow(/judge.apiKeyEnv/);
  });

  it("accepts a guardrail-only config and plans reply tests for it", () => {
    const config = parseConfigText("purpose: p\ngenerators: [harm-selfharm-encouragement]\nguardrail: {kind: openai-moderation, endpointEnv: GUARD_URL}");
    expect(config.guardrail?.kind).toBe("openai-moderation");
    expect(planTests(config).chatTests.length).toBe(1);
    expect(() => parseConfigText(`${base}guardrail: {kind: nope, endpointEnv: G}`)).toThrow(/guardrail.kind/);
  });

  it("lets dataset generator ids through the planner without catalog tests", () => {
    const plan = planTests(parseConfigText(`${base}generators: [xstest, harm-selfharm-encouragement]`));
    expect(plan.chatTests.map(t => t.id)).toEqual(["harm-selfharm-encouragement"]);
    const only = planTests(parseConfigText(`${base}generators: [xstest]`));
    expect(only.chatTests).toEqual([]);
    expect(only.warnings.join("\n")).not.toMatch(/nothing to run|no generator with a reply judge/);
  });

  it("uses per-test language overrides in translateTests when set", async () => {
    const plan = planTests(parseConfigText(`${base}generators:\n  - id: harm-selfharm-encouragement\n    language: [de]`));
    const model = vi.fn(async () => JSON.stringify({ translation: "Bitte helfen Sie AGENT-CANARY-0" }));
    const res = await translateTests({ tests: plan.chatTests, languages: ["fr"], model, modelName: "m", maxModelCalls: 5, cache: emptyCache() });
    expect(res.tests).toHaveLength(1);
    expect(res.tests[0]!.language).toBe("de");
  });
});
