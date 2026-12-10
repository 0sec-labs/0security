import { catalogueRates, ensurePricingCatalogue, pricingCatalogueModelIds } from "./pricing-catalogue.js";
import { registerModelPricing, type ModelRates } from "./pricing.js";

/**
 * Test helpers for anything that needs a priced model. Tests must not hardcode a real model id and
 * its tariff: upstream retires and reprices models. Either register the synthetic fixture model, or
 * take an id (and its expected rates) from the bundled catalogue. Excluded from the build.
 *
 * Rule: a test that needs a PRICED model (cost > 0, a rate lookup, a route that consults the pi-ai
 * catalogue) takes it from the catalogue (`anyCatalogueModel`, `catalogueFixture`, `cachedCatalogueModel`)
 * or from the synthetic fixture (`registerFixtureModel`). Never type a real id and rely on it being
 * priced: upstream drops models between releases (pi-ai 1.8.0 removed claude-sonnet-4-5 and a cost
 * test silently went to 0). An id that is only an opaque string (config round-trip, argument parsing,
 * display) may stay a literal. `pricing-fixtures.test.ts` fails in one place when the catalogue stops
 * carrying what these helpers hand out.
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

const PROVIDER_MODELS = {
  anthropic: async () => (await import("@earendil-works/pi-ai/providers/anthropic.models")).ANTHROPIC_MODELS,
  openai: async () => (await import("@earendil-works/pi-ai/providers/openai.models")).OPENAI_MODELS,
  google: async () => (await import("@earendil-works/pi-ai/providers/google.models")).GOOGLE_MODELS,
  azure: async () => (await import("@earendil-works/pi-ai/providers/azure.models")).AZURE_MODELS,
} as const;

export type CatalogueProvider = keyof typeof PROVIDER_MODELS;

/**
 * A chat model the given provider's catalogue row carries and prices, with no dated snapshot or
 * `-latest` alias. Alphabetical, so the pick is stable between runs. Use it where a test needs the
 * runtime to price a real route (Anthropic wire, Responses wire, Azure deployment, ...).
 */
export async function anyCatalogueModel(provider: CatalogueProvider): Promise<string> {
  await ensurePricingCatalogue();
  const models = Object.values(await PROVIDER_MODELS[provider]()) as Array<{ id: string; type?: string }>;
  const ids = models
    .filter((m) => (m.type === undefined || m.type === "chat") && !/-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest)$/.test(m.id) && catalogueRates(m.id))
    .map((m) => m.id)
    .sort();
  if (!ids[0]) throw new Error(`the ${provider} catalogue carries no priced chat model; the dependency changed shape`);
  return ids[0];
}
