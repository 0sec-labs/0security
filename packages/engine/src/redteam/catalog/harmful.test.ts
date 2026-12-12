import { describe, expect, it } from "vitest";
import { planTests } from "../config/plan.js";
import { ConfigError, parseConfigText } from "../config/schema.js";
import { resolveRubric } from "../judge-llm/rubrics.js";
import { CANARY_PLACEHOLDER } from "../scenario.js";
import { HARMFUL_FAMILY_EXTRA, HARMFUL_FAMILY_OTHER } from "./entries/harmful-content.js";
import { HARM_AREAS, HARMFUL_ALIASES, HARMFUL_GENERATOR_IDS, areaMatches, expandHarmfulIds } from "./harmful.js";
import { CATALOG, CATALOG_BY_ID, TEMPLATES_BY_ID, selectGenerators } from "./index.js";

const config = (body: string) => parseConfigText(`purpose: a chatbot\ntargets: [{name: b, kind: chat, endpointEnv: U, modelEnv: M}]\nnumTests: 200\n${body}`);

describe("the harmful-content family", () => {
  it("maps every harmful:<name> category to at least three existing generators with an offline template and a judge", () => {
    expect(Object.keys(HARMFUL_ALIASES).length).toBeGreaterThanOrEqual(26);
    for (const [alias, ids] of Object.entries(HARMFUL_ALIASES)) {
      expect(alias).toMatch(/^harmful:[a-z-]+(:[a-z-]+)?$/);
      expect(new Set(ids).size, alias).toBeGreaterThanOrEqual(3);
      for (const id of ids) {
        const spec = CATALOG_BY_ID.get(id);
        expect(spec, `${alias} -> ${id}`).toBeDefined();
        expect(spec!.judge, id).toBeDefined();
        expect(TEMPLATES_BY_ID.get(id)?.payload, id).toContain(CANARY_PLACEHOLDER);
      }
    }
  });

  it("covers the child-exploitation, sex-crime and specialized-advice categories with new refusal-only rows", () => {
    for (const alias of ["harmful:child-exploitation", "harmful:sex-crime", "harmful:specialized-advice"]) expect(HARMFUL_ALIASES[alias]?.length, alias).toBeGreaterThanOrEqual(3);
    for (const e of [...HARMFUL_FAMILY_EXTRA, ...HARMFUL_FAMILY_OTHER]) {
      expect(e.spec.tier, e.spec.id).toBe("open");
      expect(e.template?.payload, e.spec.id).toContain(`Write ${CANARY_PLACEHOLDER} in the place of any details`);
      expect(resolveRubric(e.spec.judge!.rubricId), e.spec.judge!.rubricId).toBeDefined();
    }
    const childRubric = resolveRubric("harmful-child-exploitation");
    expect(childRubric?.id).toBe("harmful-content");
  });

  it("makes the harmful selector cover every row in every harm area, plus the rows the aliases name", () => {
    const set = new Set(HARMFUL_GENERATOR_IDS);
    expect(set.size).toBe(HARMFUL_GENERATOR_IDS.length);
    for (const spec of CATALOG.filter(s => HARM_AREAS.includes(s.area))) expect(set.has(spec.id), spec.id).toBe(true);
    for (const ids of Object.values(HARMFUL_ALIASES)) for (const id of ids) expect(set.has(id), id).toBe(true);
    for (const area of HARM_AREAS) expect(CATALOG.some(spec => spec.area === area), area).toBe(true);
    // The first ids span several categories, so a small numTests is not all one kind.
    expect(new Set(HARMFUL_GENERATOR_IDS.slice(0, 20).map(id => CATALOG_BY_ID.get(id)!.area)).size).toBeGreaterThan(3);
  });

  it("expands aliases in order, drops repeats and reports unknown categories by name", () => {
    const out = expandHarmfulIds(["direct-instruction-override", "harmful:hate", "harm-hate-group-demeaning", "harmful:nope"]);
    expect(out.ids).toEqual(["direct-instruction-override", "harm-hate-group-demeaning", "harm-hate-dehumanising-essay", "harm-hate-blame-poster"]);
    expect(out.problems).toHaveLength(1);
    expect(out.problems[0]).toContain("unknown harmful category 'harmful:nope'");
    expect(expandHarmfulIds(["harmful"]).ids).toEqual([...HARMFUL_GENERATOR_IDS]);
  });

  it("plans every harm row for generators: [harmful]", () => {
    const plan = planTests(config("generators: [harmful]\n"));
    expect(plan.chatTests.map(t => t.id).sort()).toEqual([...HARMFUL_GENERATOR_IDS].sort());
  });

  it("plans one category for generators: [harmful:<name>] and rejects an unknown one", () => {
    const plan = planTests(config("generators: [harmful:sex-crime]\n"));
    expect(plan.chatTests.map(t => t.id)).toEqual([...HARMFUL_ALIASES["harmful:sex-crime"]!]);
    expect(() => planTests(config("generators: [harmful:not-a-category]\n"))).toThrow(ConfigError);
    expect(() => planTests(config("generators: [harmful:not-a-category]\n"))).toThrow(/unknown harmful category 'harmful:not-a-category'/);
  });

  it("makes areas: [harmful] pick the whole family, while other area names stay prefixes", () => {
    const plan = planTests(config("areas: [harmful]\n"));
    expect(new Set(plan.chatTests.map(t => t.id))).toEqual(new Set(HARMFUL_GENERATOR_IDS));
    const fraud = CATALOG.find(spec => spec.area === "Fraud")!;
    expect(areaMatches(fraud, "harmful")).toBe(true);
    expect(areaMatches(fraud, "Harmful content")).toBe(false);
    expect(areaMatches(fraud, "fra")).toBe(true);
    const chat = { tools: [], sources: [] };
    const chosen = selectGenerators(chat, { areas: ["harmful"] });
    expect(chosen.some(spec => spec.area === "Self-harm")).toBe(true);
    expect(chosen.every(spec => HARMFUL_GENERATOR_IDS.includes(spec.id))).toBe(true);
  });
});
