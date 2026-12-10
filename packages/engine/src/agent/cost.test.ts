import { beforeAll, describe, it, expect } from "vitest";
import { ensurePricingCatalogue, registerModelPricing } from "../shared/index.js";
import { cachedCatalogueModel, catalogueFixture, FIXTURE_RATES, registerFixtureModel } from "../shared/pricing-fixtures.js";
import { MANUAL_PRICING } from "../shared/pricing.js";
import { OSS_PRICING } from "../shared/pricing.oss.generated.js";
import {
  estimateCost,
  getRates,
  MODEL_PRICING,
  modelProvider,
  priceRun,
  PRICING_SNAPSHOT_DATE,
  splitCost,
} from "./cost.js";
import { ScanCostLedger } from "./cost-ledger.js";

const M = 1_000_000;
// Tests that need a priced model take an id from the bundled catalogue, or use the synthetic fixture.
// Never hardcode a real model and its tariff here: upstream retires and reprices models.
const fixture = registerFixtureModel();

beforeAll(async () => { await ensurePricingCatalogue(); });

describe("estimateCost", () => {
  it("uses default rates when model is missing", () => {
    const cost = estimateCost({ inputTokens: 1_000_000, outputTokens: 0 });
    expect(cost).toBeCloseTo(3.0, 5);
  });

  it("prices a registered model at its input and output rates", () => {
    // 10M input + 1M output
    const cost = estimateCost({ inputTokens: 10 * M, outputTokens: M }, fixture);
    expect(cost).toBeCloseTo(10 * FIXTURE_RATES.input + FIXTURE_RATES.output, 5);
  });

  it("prices a catalogue model at the catalogue rate", async () => {
    const { model, rates } = await catalogueFixture();
    expect(estimateCost({ inputTokens: 10 * M, outputTokens: M }, model))
      .toBeCloseTo(10 * rates.input + rates.output, 5);
  });

  it("strips OpenRouter-style vendor prefix", async () => {
    const { model, rates } = await catalogueFixture();
    expect(estimateCost({ inputTokens: M, outputTokens: 0 }, `anthropic/${model}`)).toBeCloseTo(rates.input, 5);
    expect(estimateCost({ inputTokens: M, outputTokens: 0 }, `openrouter/openai/${model}`)).toBeCloseTo(rates.input, 5);
  });

  it("strips z-ai prefix and prices GLM 5.1", () => {
    // GLM 5.1 is a manual entry (no catalogue row): $1.40 input + $4.40 output per 1M
    const cost = estimateCost(
      { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      "z-ai/glm-5.1",
    );
    expect(cost).toBeCloseTo(1.4 + 4.4, 5);
  });

  it("prices the Codex alias like gpt-5.5 and current GLM without falling back", async () => {
    const usage = { inputTokens: M, outputTokens: M };
    // gpt-5.5-codex is a manual alias that mirrors gpt-5.5 (catalogue or feed).
    expect(getRates("gpt-5.5-codex")).toEqual(MANUAL_PRICING["gpt-5.5-codex"]);
    expect(getRates("gpt-5.5-codex")).toMatchObject({ input: getRates("gpt-5.5").input, output: getRates("gpt-5.5").output });
    const glm = await catalogueFixture((id) => id.startsWith("glm-"));
    expect(estimateCost(usage, glm.model)).toBeCloseTo(glm.rates.input + glm.rates.output, 5);
  });

  it("prices distinct cached-input rates from the catalogue", async () => {
    const usage = { inputTokens: M, cachedInputTokens: M / 2, outputTokens: M };
    const { model, rates } = await cachedCatalogueModel();
    expect(estimateCost(usage, model)).toBeCloseTo(0.5 * rates.input + 0.5 * rates.cachedInput! + rates.output);
  });

  it("estimates a newly discovered model without allowing catalog data to replace bundled tariffs", async () => {
    const model = "openai/gpt-6.9-discovery-regression";
    const rates = { input: 2, output: 12, cachedInput: 0.2 };
    expect(registerModelPricing(model, rates)).toBe(true);
    rates.input = 999;
    expect(estimateCost({ inputTokens: 1_000_000, outputTokens: 500_000, cachedInputTokens: 500_000 }, model))
      .toBeCloseTo(7.1);
    expect(registerModelPricing(model, { input: NaN, output: 1 })).toBe(false);
    expect(estimateCost({ inputTokens: 1_000_000, outputTokens: 0 }, model)).toBe(2);
    // Ids that the catalogue, the feed or the manual table already price refuse registration.
    const known = await catalogueFixture();
    expect(registerModelPricing(known.model, { input: 0, output: 0 })).toBe(false);
    expect(estimateCost({ inputTokens: M, outputTokens: 0 }, known.model)).toBe(known.rates.input);
    expect(registerModelPricing("claude-opus-4-1", { input: 0, output: 0 })).toBe(false);
    const [feedId] = Object.keys(OSS_PRICING);
    expect(registerModelPricing(feedId!, { input: 0, output: 0 })).toBe(false);
  });

  it("prices the OpenCode Zen free tier at zero, not the default rate", () => {
    // Free while the Zen free period lasts. Pinned so a pricing refresh
    // silently re-pricing one of these can never pass.
    for (const model of [
      "muse-spark-1.3-contributor-free",
      "mimo-v2.5-free",
      "ling-3.0-flash-fin-free",
      "big-pickle",
      "nemotron-3-ultra-free",
      "nemotron-3.5-lightning-free",
    ]) {
      expect(getRates(model)).toEqual({ input: 0, output: 0 });
      expect(estimateCost({ inputTokens: 1_000_000, outputTokens: 500_000 }, model)).toBe(0);
    }
    expect(estimateCost({ inputTokens: 1_000_000, outputTokens: 0 }, "opencode/mimo-v2.5-free")).toBe(0);
  });

  it("prices Kimi K3 models (incl. the [1m] context suffix) rather than the default", () => {
    const usage = { inputTokens: M, outputTokens: M };
    // The [1m] long-context variant is priced explicitly (normalizeModel does
    // not strip a bracket suffix), so it must not fall back to default.
    expect(getRates("k3[1m]")).toEqual(MANUAL_PRICING["k3[1m]"]);
    expect(getRates("k3[1m]")).not.toEqual(MODEL_PRICING.default);
    expect(estimateCost(usage, "kimi/k3")).toBeCloseTo(estimateCost(usage, "k3"), 8);
    expect(estimateCost(usage, "k3")).toBeGreaterThan(0);
  });

  it("prices Azure Foundry deployment names that no catalogue row covers at the Azure rates", () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    expect(estimateCost(usage, "DeepSeek-V4-Flash")).toBeCloseTo(0.19 + 0.51, 5);
    expect(estimateCost(usage, "gpt-oss-120b")).toBeCloseTo(0.15 + 0.60, 5);
    expect(estimateCost(usage, "deepseek-v4.1-flash")).toBeCloseTo(0.375 + 1.5, 5);
    expect(estimateCost(usage, "FW-DeepSeek-V4.1-Flash")).toBeCloseTo(0.375 + 1.5, 5);
  });

  it.each([
    ["deepseek-v4-flash", MANUAL_PRICING["DeepSeek-V4-Flash"]],
    ["DeepSeek-V4-Flash-2026-04-23", MANUAL_PRICING["DeepSeek-V4-Flash"]],
    ["deepseek-v4.1-flash", MANUAL_PRICING["deepseek-v4.1-flash"]],
    ["FW-DeepSeek-V4.1-Flash", MANUAL_PRICING["deepseek-v4.1-flash"]],
    ["deepseek-v4.1-flash-2026-09-20", MANUAL_PRICING["deepseek-v4.1-flash"]],
    ["GPT-OSS-120B-global", MANUAL_PRICING["gpt-oss-120b"]],
  ] as const)("prices Azure deployment alias %s without fallback", (model, expected) => {
    expect(getRates(model)).toEqual(expected);
  });

  it("prices a catalogue model's Azure-style deployment names (case, date and suffix) at the catalogue rate", async () => {
    const { model, rates } = await catalogueFixture((id) => /^(gpt-5\.6|gpt-6|deepseek-v4|kimi-k2)/.test(id));
    for (const deployment of [model.toUpperCase(), `${model}-2026-07-09`, `${model.toUpperCase()}-20260709`]) {
      expect(getRates(deployment)).toEqual(rates);
    }
  });

  it("prices cached input at the cached rate and uncached input at the input rate", async () => {
    const { model, rates } = await cachedCatalogueModel();
    const cost = estimateCost({ inputTokens: M, outputTokens: 0, cachedInputTokens: 600_000 }, model);
    expect(cost).toBeCloseTo(0.4 * rates.input + 0.6 * rates.cachedInput!, 5);
  });

  it("applies cached-input rate when cachedInputTokens is set", () => {
    // Fixture: $3 input, $0.30 cached. 1M input total, 600k cached, 400k uncached
    // → 0.4 * 3 + 0.6 * 0.30 = 1.2 + 0.18 = 1.38
    const cost = estimateCost(
      { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 600_000 },
      fixture,
    );
    expect(cost).toBeCloseTo(1.38, 5);
  });

  it("prices cache writes at the cache-write rate, defaulting to 1.25x input", () => {
    registerModelPricing("fixture-no-cache-write", { input: 4, output: 8 });
    expect(estimateCost({ inputTokens: M, outputTokens: 0, cacheWriteTokens: M }, fixture)).toBeCloseTo(FIXTURE_RATES.cacheWrite!, 8);
    expect(estimateCost({ inputTokens: M, outputTokens: 0, cacheWriteTokens: M }, "fixture-no-cache-write")).toBeCloseTo(5, 8);
  });

  it("falls back to the input rate when cachedInputTokens is set but no cachedInput rate exists", () => {
    // mistral-large (manual) has no cachedInput rate in the table → cached tokens cost the same as uncached
    const noCache = estimateCost(
      { inputTokens: 1_000_000, outputTokens: 0 },
      "mistral-large",
    );
    const withCache = estimateCost(
      { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 500_000 },
      "mistral-large",
    );
    expect(withCache).toBeCloseTo(noCache, 5);
  });
});

describe("priceRun", () => {
  it("is the shared run-pricing helper alias for estimateCost", () => {
    const usage = { inputTokens: 123_000, outputTokens: 45_000, cachedInputTokens: 20_000 };
    expect(priceRun(usage, fixture)).toBeCloseTo(estimateCost(usage, fixture), 5);
  });
});

describe("getRates", () => {
  it("exposes a dated shared pricing table", () => {
    expect(PRICING_SNAPSHOT_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(MODEL_PRICING["claude-sonnet-4-5"]).toEqual({
      input: 3.00,
      output: 15.00,
      cachedInput: 0.30,
    });
  });

  it("returns GLM 5.1 cached-input rate from the Provos post", () => {
    const rates = getRates("glm-5.1");
    expect(rates.cachedInput).toBe(0.26);
  });

  it("returns the catalogue's cached-input rate for a current GLM and for Kimi K3", async () => {
    const glm = await catalogueFixture((id, r) => id.startsWith("glm-") && r.cachedInput !== undefined);
    expect(getRates(glm.model).cachedInput).toBe(glm.rates.cachedInput);
    expect(getRates("k3[1m]").cachedInput).toBe(MANUAL_PRICING["k3[1m]"]!.cachedInput);
  });

  it("returns the default-table rate for an unknown model", () => {
    const rates = getRates("totally-made-up-model-9000");
    expect(rates.input).toBe(3.0);
    expect(rates.output).toBe(15.0);
  });
});

describe("splitCost", () => {
  it("splits a usage record into in/out dollar components that sum to estimateCost", () => {
    const usage = { inputTokens: 500_000, outputTokens: 100_000 };
    const split = splitCost(usage, fixture);
    const total = estimateCost(usage, fixture);
    expect(split.cost_in + split.cost_out).toBeCloseTo(total, 5);
    // Fixture: 500k * $3 + 100k * $15 = $1.50 + $1.50 = $3.00
    expect(split.cost_in).toBeCloseTo(1.50, 5);
    expect(split.cost_out).toBeCloseTo(1.50, 5);
  });

  it("emits cost_cache_read only when the caller supplied cachedInputTokens", () => {
    const without = splitCost({ inputTokens: 1_000_000, outputTokens: 0 }, fixture);
    const with_ = splitCost(
      { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 },
      fixture,
    );
    expect(without.cost_cache_read).toBeUndefined();
    expect(with_.cost_cache_read).toBe(0); // tracked-but-zero, distinct from untracked
  });

  it("computes cache savings: 600k cached + 400k uncached", () => {
    // Fixture: $3 input, $0.30 cached. 400k uncached = $1.20, 600k cached = $0.18.
    const split = splitCost(
      { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 600_000 },
      fixture,
    );
    expect(split.cost_in).toBeCloseTo(1.20, 5);
    expect(split.cost_cache_read).toBeCloseTo(0.18, 5);
  });
});

describe("modelProvider", () => {
  it("strips known vendor prefixes", () => {
    expect(modelProvider("openai/gpt-4o")).toBe("openai");
    expect(modelProvider("anthropic/claude-opus-4-7")).toBe("anthropic");
    expect(modelProvider("z-ai/glm-5.1")).toBe("z-ai");
    expect(modelProvider("kimi/k3")).toBe("kimi");
    expect(modelProvider("moonshot/k3")).toBe("kimi");
    expect(modelProvider("opencode/mimo-v2.5-free")).toBe("opencode");
  });

  it("falls back to family-based detection for bare model names", () => {
    expect(modelProvider("gpt-5.4")).toBe("openai");
    expect(modelProvider("gpt-5.5")).toBe("openai");
    expect(modelProvider("claude-opus-4-7")).toBe("anthropic");
    expect(modelProvider("gemini-2.5-pro")).toBe("google");
    expect(modelProvider("deepseek-chat")).toBe("deepseek");
    expect(modelProvider("llama-4-maverick")).toBe("meta");
    expect(modelProvider("mistral-large")).toBe("mistral");
    expect(modelProvider("glm-5.1")).toBe("z-ai");
    expect(modelProvider("glm-5.2")).toBe("z-ai");
    expect(modelProvider("k3")).toBe("kimi");
    expect(modelProvider("k3[1m]")).toBe("kimi");
    expect(modelProvider("kimi-for-coding")).toBe("kimi");
    expect(modelProvider("muse-spark-1.3-contributor-free")).toBe("opencode");
    expect(modelProvider("mimo-v2.5-free")).toBe("opencode");
    expect(modelProvider("ling-3.0-flash-fin-free")).toBe("opencode");
    expect(modelProvider("big-pickle")).toBe("opencode");
    expect(modelProvider("nemotron-3-ultra-free")).toBe("opencode");
  });

  it("returns 'unknown' for empty / unrecognisable model ids", () => {
    expect(modelProvider()).toBe("unknown");
    expect(modelProvider("")).toBe("unknown");
    expect(modelProvider("totally-made-up-model-9000")).toBe("unknown");
  });
});

describe("ScanCostLedger", () => {
  it("prices a shared multi-model total from per-model buckets", async () => {
    const first = await catalogueFixture();
    const second = await catalogueFixture((id, rates) => id !== first.model && rates.input !== first.rates.input);
    const ledger = new ScanCostLedger();
    const usage = { inputTokens: 1_000_000, outputTokens: 0 };
    ledger.add(usage, first.model);
    ledger.add(usage, second.model);

    expect(ledger.totalCostUsd()).toBeCloseTo(first.rates.input + second.rates.input, 8);
    expect(ledger.totalCostUsd()).toBeCloseTo(estimateCost(usage, first.model) + estimateCost(usage, second.model), 8);
  });
});
