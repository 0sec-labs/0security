import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  catalogueRates,
  ensurePricingCatalogue,
  looseSpellings,
  pricingCatalogueIds,
  pricingCatalogueLoaded,
  resetPricingCatalogue,
} from "./pricing-catalogue.js";
import { catalogueFixture, registerFixtureModel } from "./pricing-fixtures.js";
import { OSS_PRICING } from "./pricing.oss.generated.js";
import {
  estimateCost,
  getRates,
  hasKnownPricing,
  MANUAL_PRICING,
  MANUAL_RETAINED_IDS,
  MODEL_PRICING,
  normalizeModel,
  pricedModelIds,
  registerModelPricing,
} from "./pricing.js";

beforeAll(async () => { await ensurePricingCatalogue(); });

/** The catalogue's price for a manual key, trying the same loose spellings the lookup uses. */
function catalogueCovers(key: string) {
  for (const spelling of [key, ...looseSpellings(key)]) {
    const rates = catalogueRates(spelling);
    if (rates) return rates;
  }
  return undefined;
}

describe("manual pricing drift guard", () => {
  const manual = Object.entries(MANUAL_PRICING).filter(([key]) => key !== "default");

  it("keeps only ids that no public catalogue or feed carries", () => {
    const redundant = manual
      .filter(([key]) => !MANUAL_RETAINED_IDS.has(key))
      .filter(([key]) => catalogueCovers(key) !== undefined || Object.hasOwn(OSS_PRICING, key))
      .map(([key]) => key);
    expect(redundant, `delete these from MANUAL_PRICING in pricing.ts; the catalogue or feed prices them now`).toEqual([]);
  });

  it("never contradicts the catalogue for a retained id", () => {
    for (const id of MANUAL_RETAINED_IDS) {
      const manualRates = MANUAL_PRICING[id];
      expect(manualRates, `${id} is listed as retained but missing from MANUAL_PRICING`).toBeDefined();
      const cat = catalogueCovers(id);
      if (!cat) continue; // retired upstream: the manual entry is exactly what keeps it priced
      expect({ input: manualRates!.input, output: manualRates!.output, cachedInput: manualRates!.cachedInput })
        .toEqual({ input: cat.input, output: cat.output, cachedInput: cat.cachedInput });
    }
  });

  it("lets the catalogue win over a retained manual entry that differs from it", () => {
    // Retained ids may agree with the catalogue (guarded above); where one ever differs, lookup order decides.
    for (const retained of MANUAL_RETAINED_IDS) {
      const cat = catalogueRates(retained);
      if (cat) expect(getRates(retained)).toEqual(cat);
    }
  });

  it("only retains ids that exist in the manual table", () => {
    for (const id of MANUAL_RETAINED_IDS) expect(Object.hasOwn(MANUAL_PRICING, id)).toBe(true);
  });
});

describe("price source order", () => {
  it("prices from the catalogue first, whatever the feed or manual table also say", () => {
    const overlap = pricingCatalogueIds().filter((id) => Object.hasOwn(OSS_PRICING, id) || Object.hasOwn(MANUAL_PRICING, id));
    expect(overlap.length).toBeGreaterThan(0);
    for (const id of overlap) expect(getRates(id), id).toEqual(catalogueRates(id));
  });

  it("falls back to the generated feed for ids the catalogue lacks", () => {
    const feedOnly = Object.keys(OSS_PRICING).filter((id) => !catalogueCovers(id));
    for (const id of feedOnly) expect(getRates(id), id).toEqual(OSS_PRICING[id]);
  });

  it("falls back to the manual table for ids only it has", () => {
    for (const [id, rates] of Object.entries(MANUAL_PRICING)) {
      if (id === "default" || catalogueCovers(id) || Object.hasOwn(OSS_PRICING, id)) continue;
      expect(getRates(id), id).toEqual(rates);
      expect(hasKnownPricing(id)).toBe(true);
    }
  });

  it("serves runtime-registered rates for ids no static source has, and never lets them shadow one", async () => {
    expect(registerModelPricing("fixture-registered-only", { input: 1, output: 2 })).toBe(true);
    expect(getRates("fixture-registered-only")).toEqual({ input: 1, output: 2 });
    const known = await catalogueFixture();
    expect(registerModelPricing(known.model, { input: 99, output: 99 })).toBe(false);
    expect(getRates(known.model)).toEqual(known.rates);
  });

  it("leaves an unknown id unpriced and returns the default rates", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(hasKnownPricing("definitely-not-a-model-123")).toBe(false);
    expect(getRates("definitely-not-a-model-123")).toEqual(MODEL_PRICING.default);
    warn.mockRestore();
  });
});

describe("catalogue rates", () => {
  it("are finite, never both zero, and leave unpublished cache rows unset instead of zero", () => {
    const ids = pricingCatalogueIds();
    expect(ids.length).toBeGreaterThan(50);
    for (const id of ids) {
      const rates = catalogueRates(id)!;
      expect(Number.isFinite(rates.input) && Number.isFinite(rates.output), id).toBe(true);
      expect(rates.input > 0 || rates.output > 0, `${id} would price as free`).toBe(true);
      if (rates.cachedInput !== undefined) expect(rates.cachedInput, id).toBeGreaterThan(0);
      if (rates.cacheWrite !== undefined) expect(rates.cacheWrite, id).toBeGreaterThan(0);
    }
  });

  it("charge cache reads at the input rate when the catalogue publishes no cache rate", async () => {
    const { model, rates } = await catalogueFixture((_, r) => r.cachedInput === undefined);
    const usage = { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 0 };
    expect(estimateCost(usage, model)).toBeCloseTo(rates.input, 8);
  });
});

describe("id normalisation against the catalogue", () => {
  it("resolves provider prefixes, case and Azure/Anthropic dated suffixes", async () => {
    const { model, rates } = await catalogueFixture((id) => !/\d{8}|\d{4}-\d{2}-\d{2}|latest/.test(id) && /^[a-z0-9.-]+$/.test(id));
    for (const spelling of [`openrouter/${model}`, `azure/${model}`, model.toUpperCase(), `${model}-20260101`, `${model}-2026-01-01`]) {
      expect(getRates(spelling), spelling).toEqual(rates);
      expect(hasKnownPricing(spelling), spelling).toBe(true);
    }
  });

  it("resolves a Claude id written with dots (claude-sonnet-5.5 style) to the hyphenated catalogue id", async () => {
    const { model, rates } = await catalogueFixture((id) => /^claude-[a-z]+-\d+-\d+$/.test(id));
    const dotted = model.replace(/-(\d+)-(\d+)$/, "-$1.$2");
    expect(dotted).not.toBe(model);
    expect(getRates(dotted)).toEqual(rates);
    expect(getRates(`anthropic/${dotted}`)).toEqual(rates);
  });

  it("does not apply dot-to-hyphen folding outside Claude ids", () => {
    expect(looseSpellings("gpt-5.5")).toEqual([]);
    expect(looseSpellings("claude-sonnet-5.5")).toEqual(["claude-sonnet-5-5"]);
    expect(looseSpellings("claude-sonnet-4-5-20250929")).toEqual(["claude-sonnet-4-5"]);
  });

  it("prices Bedrock-wrapped Claude ids as the bare catalogue model", async () => {
    const { model, rates } = await catalogueFixture((id) => /^claude-[a-z]+-\d+-\d+$/.test(id));
    for (const wrapped of [`bedrock/anthropic.${model}-v1:0`, `bedrock/global.anthropic.${model}`, `bedrock/us.anthropic.${model}-20260101-v1:0`]) {
      expect(normalizeModel(wrapped)).toBe(model);
      expect(getRates(wrapped), wrapped).toEqual(rates);
    }
  });

  it("keeps the manual retained id priced through a dated snapshot", () => {
    expect(getRates("claude-sonnet-4-5-20250929")).toEqual(getRates("claude-sonnet-4-5"));
    expect(hasKnownPricing("claude-sonnet-4-5-20250929")).toBe(true);
  });

  it("lists picker ids without dated snapshots, aliases or the default row", () => {
    const ids = pricedModelIds();
    expect(ids).not.toContain("default");
    expect(ids.filter((id) => /-\d{8}$|-latest$/.test(id))).toEqual([]);
    expect(new Set(ids.map((id) => id.toLowerCase())).size).toBe(ids.length);
    for (const id of Object.keys(MANUAL_PRICING).filter((key) => key !== "default")) expect(ids).toContain(id);
  });
});

describe("lazy offline catalogue load", () => {
  afterEach(async () => { vi.unstubAllGlobals(); await ensurePricingCatalogue(); });

  it("loads nothing until asked, once, with no network", async () => {
    const fetchSpy = vi.fn(() => { throw new Error("pricing must not use the network"); });
    vi.stubGlobal("fetch", fetchSpy);
    resetPricingCatalogue();
    expect(pricingCatalogueLoaded()).toBe(false);
    expect(catalogueRates("anything")).toBeUndefined();
    const first = ensurePricingCatalogue();
    const second = ensurePricingCatalogue();
    expect(second).toBe(first);
    await first;
    expect(pricingCatalogueLoaded()).toBe(true);
    expect(pricingCatalogueIds().length).toBeGreaterThan(50);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back to the static tables while unloaded, so an unloaded catalogue never yields a zero price", () => {
    resetPricingCatalogue();
    for (const [id, rates] of Object.entries(MANUAL_PRICING)) {
      if (id === "default") continue;
      expect(getRates(id).input, id).toBeGreaterThanOrEqual(0);
      expect(getRates(id)).toEqual(OSS_PRICING[id] ?? rates);
    }
    registerFixtureModel();
  });
});
