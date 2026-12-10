import { describe, expect, it } from "vitest";
import { anyCatalogueModel, cachedCatalogueModel, catalogueFixture, FIXTURE_MODEL, FIXTURE_RATES, registerFixtureModel, type CatalogueProvider } from "./pricing-fixtures.js";
import { getRates, hasKnownPricing } from "./pricing.js";

/**
 * One obvious place for a dependency bump to fail when the pi-ai catalogue changes under the tests.
 * Failing here means: do not touch the tests that use these helpers; fix the helper or the catalogue
 * assumption it reports.
 */
describe("catalogue-backed test fixtures", () => {
  for (const provider of ["anthropic", "openai", "google", "azure"] as CatalogueProvider[]) {
    it(`the ${provider} catalogue still hands out a priced model`, async () => {
      const model = await anyCatalogueModel(provider);
      expect(hasKnownPricing(model), `${provider} fixture ${model} must be priced; see the rule in pricing-fixtures.ts`).toBe(true);
      expect(getRates(model).input, model).toBeGreaterThan(0);
    });
  }

  it("still has a model that bills cached input below the input rate", async () => {
    const { model, rates } = await cachedCatalogueModel();
    expect(rates.cachedInput, model).toBeLessThan(rates.input);
  });

  it("still has models in the families the pricing tests pick", async () => {
    for (const family of [/^gpt-/, /^claude-/, /^glm-/]) {
      await expect(catalogueFixture((id) => family.test(id)), `no catalogue model matches ${family}`).resolves.toBeDefined();
    }
  });

  it("registers the synthetic model with known rates", () => {
    expect(getRates(registerFixtureModel())).toMatchObject(FIXTURE_RATES);
    expect(FIXTURE_MODEL).toBe("fixture-priced-model");
  });
});
