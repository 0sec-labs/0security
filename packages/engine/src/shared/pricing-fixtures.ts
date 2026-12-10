import { catalogueRates, ensurePricingCatalogue, pricingCatalogueModelIds } from "./pricing-catalogue.js";
import { registerModelPricing, type ModelRates } from "./pricing.js";

/**
 * Test helpers for anything that needs a priced model. Tests must not hardcode a real model id and
 * its tariff: upstream retires and reprices models. Either register the synthetic fixture model, or
 * take an id (and its expected rates) from the bundled catalogue. Excluded from the build.
 */

export const FIXTURE_MODEL = "fixture-priced-model";
export const FIXTURE_RATES: Readonly<ModelRates> = Object.freeze({ input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75 });

/** Register the synthetic model with known flat rates and return its id. Idempotent. */
export function registerFixtureModel(model: string = FIXTURE_MODEL, rates: ModelRates = FIXTURE_RATES): string {
  registerModelPricing(model, rates);
  return model;
}

/** An id the bundled catalogue prices, with the rates the catalogue reports for it. */
export interface CatalogueFixture { model: string; rates: ModelRates }

/** Load the catalogue and return the first (alphabetical, so stable) priced id the predicate accepts. */
export async function catalogueFixture(accept: (model: string, rates: ModelRates) => boolean = () => true): Promise<CatalogueFixture> {
  await ensurePricingCatalogue();
  for (const model of pricingCatalogueModelIds().sort()) {
    const rates = catalogueRates(model);
    if (rates && accept(model, rates)) return { model, rates };
  }
  throw new Error("no catalogue model matches the fixture predicate; widen it");
}

/** A catalogue model that bills cached input below the input rate (so cache pricing is observable). */
export function cachedCatalogueModel(): Promise<CatalogueFixture> {
  return catalogueFixture((_, rates) => rates.cachedInput !== undefined && rates.cachedInput < rates.input);
}
