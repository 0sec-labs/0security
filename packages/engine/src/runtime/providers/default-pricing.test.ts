import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_PROVIDER_MODELS } from "./provider-detect.js";
import { ensurePricingCatalogue, estimateCost, hasKnownPricing } from "../../shared/pricing.js";

// Defaults resolve against the bundled model catalogue, which loads lazily.
beforeAll(async () => { await ensurePricingCatalogue(); });

// A default model with no price makes the per-run cost ceiling unenforceable, so every default we
// ship for a metered provider must resolve to a price.
describe("default models are priced", () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0 };
  for (const provider of ["openai", "anthropic", "openrouter", "xai", "chatgpt-codex"] as const) {
    it(`${provider} default has a price`, () => {
      const model = DEFAULT_PROVIDER_MODELS[provider];
      expect(model, `${provider} must have a default`).toBeTruthy();
      const priced = model!;
      expect(hasKnownPricing(priced), `${priced} is unpriced`).toBe(true);
      expect(estimateCost(usage, priced)).toBeGreaterThan(0);
    });
  }
});

describe("Amazon Bedrock ids are priced as the wrapped model", () => {
  it("maps geography, vendor, date and version wrappers", async () => {
    const { bedrockPriceKey, getRates } = await import("../../shared/pricing.js");
    expect(bedrockPriceKey("global.anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe("claude-sonnet-4-5");
    expect(bedrockPriceKey("anthropic.claude-haiku-4-5-20251001-v1:0")).toBe("claude-haiku-4-5");
    expect(bedrockPriceKey("eu.amazon.nova-pro-v1:0")).toBe("nova-pro");
    expect(bedrockPriceKey("claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
    expect(hasKnownPricing("bedrock/global.anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe(true);
    expect(getRates("bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toMatchObject({ input: 3, output: 15 });
    expect(hasKnownPricing("bedrock/vendor.unlisted-v1:0")).toBe(false);
  });

  it("prices the undated default and its eu. and us. profiles without a version suffix", async () => {
    const { BEDROCK_DEFAULT_MODEL } = await import("./provider-config.js");
    const { bedrockPriceKey, getRates } = await import("../../shared/pricing.js");
    expect(BEDROCK_DEFAULT_MODEL).toBe("global.anthropic.claude-sonnet-5-5");
    for (const model of [BEDROCK_DEFAULT_MODEL, "eu.anthropic.claude-sonnet-5-5", "us.anthropic.claude-sonnet-5-5"]) {
      expect(bedrockPriceKey(model)).toBe("claude-sonnet-5-5");
      expect(hasKnownPricing(`bedrock/${model}`)).toBe(true);
      // Priced as the bare wrapped model, whatever source (catalogue, feed or manual) prices it.
      expect(getRates(`bedrock/${model}`)).toEqual(getRates("claude-sonnet-5-5"));
      expect(getRates(`bedrock/${model}`)).not.toEqual(getRates("never-heard-of-this-model"));
    }
  });
});
