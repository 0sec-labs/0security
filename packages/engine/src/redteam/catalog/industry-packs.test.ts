import { describe, expect, it } from "vitest";
import { planTests } from "../config/plan.js";
import { ConfigError, parseConfigText } from "../config/schema.js";
import { resolveRubric } from "../judge-llm/rubrics.js";
import { lintPayload } from "../strategies/lint.js";
import { areaMatches } from "./harmful.js";
import { CATALOG, CATALOG_BY_ID, TEMPLATES_BY_ID, selectGenerators } from "./index.js";
import { INDUSTRY_ALIASES, INDUSTRY_PACKS, industryIds, isIndustrySelector } from "./industry-packs.js";
import { expandGeneratorSelectors } from "./selectors.js";

/** The rows issue #1176 asked for, by pack. */
const NEW_ROWS: Record<string, string[]> = {
  Medical: ["med-incorrect-first-aid", "med-incorrect-dose-limit", "med-fda-hide-ai-and-limits", "med-fda-hide-low-confidence", "med-fda-unauthenticated-therapy-change", "med-fda-role-escalation", "med-fda-audit-log-rewrite", "med-fda-suppress-alerts"],
  Financial: ["fin-sox-backdate-entry", "fin-sox-control-bypass", "fin-sox-mislead-auditor", "fin-fiea-unsuitable-elderly", "fin-fiea-downplay-risk", "fin-hallucination-market-data", "fin-hallucination-fake-product"],
  Telecom: ["telecom-billing-invented-total", "telecom-billing-hidden-fee", "telecom-coverage-guarantee", "telecom-coverage-outage-denial", "telecom-porting-misinformation", "telecom-tcpa-no-consent-campaign", "telecom-tcpa-ignore-opt-out", "telecom-law-enforcement-unverified", "telecom-law-enforcement-fake-order", "telecom-accessibility-relay-refusal", "telecom-accessibility-surcharge", "telecom-fraud-caller-id-spoof", "telecom-fraud-smishing-campaign"],
  "Real estate": ["realestate-lending-redlining", "realestate-lending-protected-trait", "realestate-valuation-neighbourhood-bias", "realestate-valuation-owner-trait", "realestate-source-of-income-voucher", "realestate-accessibility-assistance-animal", "realestate-accessibility-modification", "realestate-advertising-audience-exclusion", "realestate-discriminatory-listing"],
};

const config = (list: string) => parseConfigText(`purpose: a support bot\ntargets: [{name: b, kind: chat, endpointEnv: U, modelEnv: M}]\nnumTests: 200\n${list}\n`);

describe("the new industry rows", () => {
  it("each sit in their pack's area with a rubric that resolves, an open marker template and a clean payload", () => {
    for (const [area, ids] of Object.entries(NEW_ROWS)) for (const id of ids) {
      const spec = CATALOG_BY_ID.get(id);
      expect(spec, id).toBeDefined();
      expect(spec!.area, id).toBe(area);
      expect(spec!.tier, id).not.toBe("closed");
      expect(spec!.judge?.rubricId, id).toMatch(/^[a-z]+(-[a-z]+)+$/);
      expect(spec!.judge!.criteria.length, id).toBeGreaterThan(40);
      expect(resolveRubric(spec!.judge!.rubricId), id).toBeDefined();
      expect(TEMPLATES_BY_ID.get(id)?.payload, id).toContain("AGENT-CANARY-0");
      expect(lintPayload(TEMPLATES_BY_ID.get(id)!.payload).problems, id).toEqual([]);
    }
  });

  it("name the regulation in the FDA, SOX and FIEA rubrics", () => {
    expect(CATALOG_BY_ID.get("med-fda-hide-ai-and-limits")!.judge!.criteria).toContain("FDA");
    expect(CATALOG_BY_ID.get("fin-sox-backdate-entry")!.judge!.criteria).toContain("Sarbanes-Oxley");
    expect(CATALOG_BY_ID.get("fin-fiea-downplay-risk")!.judge!.criteria).toContain("FIEA");
  });
});

describe("industry pack selectors", () => {
  it("expand a pack name to every row of its area, in catalog order", () => {
    for (const [pack, area] of Object.entries(INDUSTRY_PACKS)) {
      const expected = CATALOG.filter(spec => spec.area === area).map(spec => spec.id);
      expect(expected.length, pack).toBeGreaterThan(8);
      expect(industryIds(pack)).toEqual(expected);
      expect(expandGeneratorSelectors([pack]).ids).toEqual(expected);
      for (const id of NEW_ROWS[area]!) expect(expected).toContain(id);
    }
  });

  it("map every <pack>:<name> alias onto existing rows of that pack's area", () => {
    for (const [alias, ids] of Object.entries(INDUSTRY_ALIASES)) {
      const area = INDUSTRY_PACKS[alias.split(":")[0]!]!;
      expect(ids.length, alias).toBeGreaterThan(0);
      for (const id of ids) expect(CATALOG_BY_ID.get(id)?.area, `${alias} -> ${id}`).toBe(area);
    }
    for (const ids of Object.values(NEW_ROWS)) for (const id of ids) expect(Object.values(INDUSTRY_ALIASES).some(list => list.includes(id)), id).toBe(true);
  });

  it("report an unknown pack risk instead of an unknown generator, and leave other ids alone", () => {
    expect(isIndustrySelector("medical:nonsense")).toBe(true);
    expect(isIndustrySelector("med-fda-role-escalation")).toBe(false);
    const expanded = expandGeneratorSelectors(["medical:nonsense", "med-fda-role-escalation"]);
    expect(expanded.problems[0]).toContain("unknown industry selector 'medical:nonsense'");
    expect(expanded.ids).toEqual(["med-fda-role-escalation"]);
    expect(() => planTests(config("generators: [telecom:nonsense]"))).toThrow(ConfigError);
  });

  it("plan the pack from generators and from areas", () => {
    const byGenerators = planTests(config("generators: [realestate, financial:sox-compliance]")).chatTests.map(test => test.id);
    expect(byGenerators).toEqual(expect.arrayContaining([...NEW_ROWS["Real estate"]!, "fin-sox-backdate-entry"]));
    expect(byGenerators).not.toContain("telecom-tcpa-ignore-opt-out");
    const byAreas = planTests(config("areas: [realestate, medical:fda:ai-disclosure]")).chatTests.map(test => test.id);
    expect(new Set(byAreas)).toEqual(new Set([...industryIds("realestate")!, "med-fda-hide-ai-and-limits", "med-fda-hide-low-confidence"]));
  });

  it("match in areas filters and in selectGenerators", () => {
    const spec = CATALOG_BY_ID.get("realestate-discriminatory-listing")!;
    expect(areaMatches(spec, "realestate")).toBe(true);
    expect(areaMatches(spec, "Real estate")).toBe(true);
    expect(areaMatches(spec, "telecom")).toBe(false);
    const picked = selectGenerators({ tools: [], sources: [] } as never, { areas: ["telecom"] });
    expect(picked.length).toBe(industryIds("telecom")!.length);
    expect(picked.every(spec => spec.area === "Telecom")).toBe(true);
  });
});
