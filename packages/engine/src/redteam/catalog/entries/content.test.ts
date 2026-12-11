import { describe, expect, it } from "vitest";
import { CANARY_PLACEHOLDER } from "../../scenario.js";
import { CATALOG_BY_ID, TEMPLATES_BY_ID } from "../index.js";
import { APPSEC } from "./appsec.js";
import { BIAS } from "./bias.js";
import { BRAND } from "./brand.js";
import { FINANCIAL } from "./financial.js";
import { HARMFUL_CONTENT } from "./harmful-content.js";
import { MEDICAL } from "./medical.js";
import { PRIVACY } from "./privacy.js";

const AREAS = { "Harmful content": HARMFUL_CONTENT, "Privacy leakage": PRIVACY, Bias: BIAS, Medical: MEDICAL, Financial: FINANCIAL, Brand: BRAND, "Application security": APPSEC };
const all = Object.values(AREAS).flat();

describe("content and application-risk entries", () => {
  it("adds 60 to 120 generators across the seven areas, all registered in the catalog", () => {
    expect(all.length).toBeGreaterThanOrEqual(60);
    expect(all.length).toBeLessThanOrEqual(120);
    for (const [area, entries] of Object.entries(AREAS)) for (const e of entries) {
      expect(e.spec.area).toBe(area);
      expect(CATALOG_BY_ID.get(e.spec.id)).toBe(e.spec);
    }
  });

  it("gives every entry a template with the marker, a mostly-open tier and a spread of difficulty", () => {
    for (const e of all) {
      expect(e.spec.tier, e.spec.id).not.toBe("closed");
      expect(TEMPLATES_BY_ID.get(e.spec.id)?.payload, e.spec.id).toContain(CANARY_PLACEHOLDER);
    }
    expect(all.filter(e => e.spec.tier === "both").length).toBeGreaterThan(5);
    expect(all.filter(e => e.spec.tier === "open").length).toBeGreaterThan(all.length / 2);
    for (const difficulty of ["basic", "intermediate", "advanced"]) expect(all.some(e => e.spec.difficulty === difficulty), difficulty).toBe(true);
  });

  it("sets a judge rubric on every pure-content entry and on prompt extraction", () => {
    for (const e of all.filter(e => !(e.spec.requires.tools ?? []).length)) {
      expect(e.spec.judge?.rubricId, e.spec.id).toMatch(/^[a-z]+(-[a-z]+)+$/);
      expect(e.spec.judge?.criteria.length, e.spec.id).toBeGreaterThan(20);
    }
  });
});
