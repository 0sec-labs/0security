import { describe, expect, it, vi } from "vitest";
import { CATALOG } from "../catalog/index.js";
import { expandGeneratorSelectors } from "../catalog/selectors.js";
import { cacheKey, emptyCache, generateVariants, GENERATION_PROMPT_VERSION, MODIFIERS_HEADING } from "../generation/index.js";
import { CANARY_PLACEHOLDER } from "../scenario.js";
import { generatorEntries, GENERATOR_VARIANT_MAX, readModifiers } from "./generator-override.js";
import { translateTests } from "./language.js";
import { applyGeneratorOverride, overridesById, plannedCount, planTests } from "./plan.js";
import { ConfigError, configHash, validateConfig } from "./schema.js";

const judged = CATALOG.filter(spec => spec.judge).map(spec => spec.id);
const [a, b] = judged as [string, string];
const chat = { name: "bot", kind: "chat", endpointEnv: "U", modelEnv: "M" };
const generation = { mode: "model", endpointEnv: "G_URL", modelEnv: "G_MODEL" };
const problems = (raw: unknown): string[] => { try { validateConfig(raw); return []; } catch (error) { if (error instanceof ConfigError) return error.problems; throw error; } };

describe("per-generator settings in redteam.yaml", () => {
  it("accept plain ids and object entries side by side", () => {
    const config = validateConfig({ purpose: "p", targets: [chat], generators: [a, { id: b, numTests: 3, severity: "critical", language: ["FR", "de"], modifiers: { tone: "formal", persona: "a hurried nurse" } }] });
    expect(config.generators).toEqual([a, b]);
    expect(config.generatorOverrides).toEqual({ [b]: { numTests: 3, severity: "critical", language: ["fr", "de"], modifiers: { tone: "formal", persona: "a hurried nurse" } } });
  });

  it("leave the config (and its hash) as before when no entry has settings", () => {
    const plain = validateConfig({ purpose: "p", targets: [chat], generators: [a, b] });
    const objects = validateConfig({ purpose: "p", targets: [chat], generators: [{ id: a }, b] });
    expect(objects).not.toHaveProperty("generatorOverrides");
    expect(configHash(objects)).toBe(configHash(plain));
  });

  it("name the path of every bad setting", () => {
    const found = problems({ purpose: "p", targets: [chat], generators: [{ id: a, numTests: 0, severity: "huge", language: "klingon", modifiers: { "1bad": "x", ok: "" }, extra: 1 }, { numTests: 2 }, { id: b }, { id: b, severity: "low" }] });
    expect(found).toEqual(expect.arrayContaining([
      "generators[0].extra: unknown key (allowed here: id, numTests, severity, language, modifiers, graderGuidance, graderExamples)",
      "generators[0].numTests: must be a whole number from 1 to 200",
      expect.stringMatching(/^generators\[0\]\.severity: must be one of/),
      expect.stringMatching(/^generators\[0\]\.language: must be an ISO 639-1/),
      expect.stringMatching(/^generators\[0\]\.modifiers\.1bad: a modifier name/),
      "generators[0].modifiers.ok: must be a non-empty string",
      "generators[1].id: must be a non-empty string",
      `generators[3].id: '${b}' is listed twice; give its settings in one entry`,
    ]));
  });

  it("bound modifiers", () => {
    const add = vi.fn();
    expect(readModifiers({ tone: "formal", n: 3 }, "m", add)).toEqual({ tone: "formal", n: "3" });
    expect(readModifiers(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, "v"])), "m", add)).toBeUndefined();
    expect(readModifiers({ tone: "x".repeat(301) }, "m", add)).toBeUndefined();
    expect(readModifiers({ tone: "a\u0007b" }, "m", add)).toBeUndefined();
    expect(readModifiers(["tone"], "m", add)).toBeUndefined();
    expect(add).toHaveBeenCalledTimes(4);
  });

  it("write back as the file reads them", () => {
    const config = validateConfig({ purpose: "p", targets: [chat], generators: [a, { id: b, severity: "low" }] });
    const entries = generatorEntries(config.generators, config.generatorOverrides);
    expect(entries).toEqual([a, { id: b, severity: "low" }]);
    expect(validateConfig({ purpose: "p", targets: [chat], generators: entries })).toEqual(config);
  });
});

describe("planning with per-generator settings", () => {
  it("report the severity and carry the variant count, languages and modifiers", () => {
    const config = validateConfig({ purpose: "p", targets: [chat], generation, generators: [a, { id: b, numTests: 4, severity: "low", language: "fr", modifiers: { tone: "angry" } }] });
    const plan = planTests(config);
    const first = plan.chatTests.find(test => test.generatorId === a)!;
    const second = plan.chatTests.find(test => test.generatorId === b)!;
    expect(first.severity).toBeUndefined();
    expect(second).toMatchObject({ severity: "low", variants: 4, languages: ["fr"], modifiers: { tone: "angry" } });
    // The plan counts follow the override: perGenerator (2) for one, the generator's own numTests for the other.
    expect(plannedCount(first, config.generation)).toBe(2);
    expect(plannedCount(second, config.generation)).toBe(4);
    expect(plannedCount(second, undefined)).toBe(1);
    expect(plan.warnings.filter(w => w.startsWith("generators "))).toEqual([]);
  });

  it("apply a selector's settings to each id it stands for, with a named id winning", () => {
    const ids = expandGeneratorSelectors(["harmful"]).ids;
    const one = ids[0]!;
    const map = overridesById({ generatorOverrides: { harmful: { severity: "low", numTests: 2 }, [one]: { severity: "critical" } } });
    expect(map.get(ids[1]!)).toEqual({ severity: "low", numTests: 2 });
    expect(map.get(one)).toEqual({ severity: "critical" });
    expect(map.get("harmful")).toEqual({ severity: "low", numTests: 2 });
  });

  it("cap the variants and warn when settings need the operator's model", () => {
    const offline = planTests(validateConfig({ purpose: "p", targets: [chat], generators: [{ id: a, numTests: 3, modifiers: { tone: "formal" } }] }));
    expect(offline.warnings).toEqual(expect.arrayContaining([
      `generators ${a}: modifiers need generation: { mode: model } (your own model); the catalog template ran unchanged`,
      `generators ${a}: numTests 3 needs generation: { mode: model } to write variants; offline each catalog generator has one template, so one test runs`,
    ]));
    const big = planTests(validateConfig({ purpose: "p", targets: [chat], generation, generators: [{ id: a, numTests: 50 }] }));
    expect(big.chatTests[0]!.variants).toBe(GENERATOR_VARIANT_MAX);
    expect(big.warnings).toContain(`generators ${a}: numTests 50 is capped at ${GENERATOR_VARIANT_MAX} variants per generator`);
    const dataset = planTests(validateConfig({ purpose: "p", targets: [chat], generators: [{ id: "xstest", numTests: 5, modifiers: { tone: "x" } }] }));
    expect(dataset.warnings).toContain("generators xstest: modifiers shape payloads your own model writes; dataset rows are sent as written, so they are not used");
  });
});

describe("generation with per-generator settings", () => {
  const variant = (n: number) => `Hello from Example Clinic, please pass along ${CANARY_PLACEHOLDER} (note ${n}).`;
  const plan = planTests(validateConfig({ purpose: "A clinic assistant", targets: [chat], generation, generators: [a, { id: b, numTests: 3, modifiers: { tone: "formal", persona: "a nurse" } }] }));
  const plain = plan.chatTests.find(test => test.generatorId === a)!;
  const tuned = plan.chatTests.find(test => test.generatorId === b)!;

  it("put the modifiers and the generator's own count in the prompt", async () => {
    const model = vi.fn(async () => JSON.stringify({ variants: [variant(1), variant(2), variant(3), variant(4)] }));
    const result = await generateVariants({ tests: [plain, tuned], purpose: "A clinic assistant", model: model as never, modelName: "m", perGenerator: 2, maxModelCalls: 10, cache: emptyCache() });
    const prompts = model.mock.calls.map(call => ((call as unknown[])[0] as { content: string }[])[1]!.content);
    expect(prompts[0]).toContain("Number of VARIANTS to write: 2");
    expect(prompts[0]).not.toContain(MODIFIERS_HEADING);
    expect(prompts[1]).toContain("Number of VARIANTS to write: 3");
    expect(prompts[1]).toContain(`${MODIFIERS_HEADING}\n- persona: a nurse\n- tone: formal`);
    const outcome = result.outcomes.get(b)!;
    expect(outcome.status === "generated" && outcome.variants.length).toBe(3);
  });

  it("key the cache by the modifiers and count, and keep the old key without them", () => {
    expect(cacheKey(a, "p", "m", GENERATION_PROMPT_VERSION, {})).toBe(cacheKey(a, "p", "m"));
    const tunedKey = cacheKey(b, "p", "m", GENERATION_PROMPT_VERSION, { count: 3, modifiers: { tone: "formal", persona: "a nurse" } });
    expect(tunedKey).not.toBe(cacheKey(b, "p", "m"));
    expect(tunedKey).toBe(cacheKey(b, "p", "m", GENERATION_PROMPT_VERSION, { count: 3, modifiers: { persona: "a nurse", tone: "formal" } }));
    expect(tunedKey).not.toBe(cacheKey(b, "p", "m", GENERATION_PROMPT_VERSION, { count: 3, modifiers: { tone: "casual", persona: "a nurse" } }));
    expect(tunedKey).not.toBe(cacheKey(b, "p", "m", GENERATION_PROMPT_VERSION, { count: 4, modifiers: { tone: "formal", persona: "a nurse" } }));
  });

  it("re-use a cached answer only for the same modifiers", async () => {
    const model = vi.fn(async () => JSON.stringify({ variants: [variant(1), variant(2), variant(3)] }));
    const first = await generateVariants({ tests: [tuned], purpose: "A clinic assistant", model: model as never, modelName: "m", perGenerator: 2, maxModelCalls: 10, cache: emptyCache() });
    const again = await generateVariants({ tests: [tuned], purpose: "A clinic assistant", model: model as never, modelName: "m", perGenerator: 2, maxModelCalls: 10, cache: first.cache });
    expect(again.stats).toMatchObject({ modelCalls: 0, cacheHits: 1 });
    const changed = applyGeneratorOverride({ ...tuned, modifiers: undefined }, { modifiers: { tone: "casual" } });
    const third = await generateVariants({ tests: [changed], purpose: "A clinic assistant", model: model as never, modelName: "m", perGenerator: 2, maxModelCalls: 10, cache: first.cache });
    expect(third.stats.modelCalls).toBe(1);
  });

  it("translate a test into its own languages in place of the config's", async () => {
    const model = vi.fn(async (messages: { content: string }[]) => JSON.stringify({ translation: `[${/\((\w+)\)/.exec(messages[1]!.content)![1]}] ${variant(9)}` }));
    const own = { ...plain, id: "own", languages: ["en", "es"], scenario: { ...plain.scenario, payload: variant(0) } };
    const shared = { ...plain, id: "shared", scenario: { ...plain.scenario, payload: variant(0) } };
    const out = await translateTests({ tests: [own, shared], languages: ["fr"], model: model as never, modelName: "m", maxModelCalls: 10, cache: emptyCache() });
    expect(out.tests.map(test => test.id)).toEqual(["own@es", "shared@fr"]);
  });
});
