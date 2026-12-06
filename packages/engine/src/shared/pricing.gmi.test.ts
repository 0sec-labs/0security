import { describe, expect, it } from "vitest";
import { getRates, hasKnownPricing, modelNormalizationStages, modelProvider, normalizeModel, registerModelPricing } from "./pricing.js";

describe("GMI Cloud pricing and routing identity", () => {
  it("attributes a gmi/-prefixed id to the GMI Cloud connection", () => {
    expect(modelProvider("gmi/deepseek-ai/DeepSeek-V4-Flash")).toBe("gmi");
    expect(modelProvider("gmi/tencent/hy4-flash")).toBe("gmi");
    expect(modelProvider("GMI/Qwen/Qwen3.8-Flash")).toBe("gmi");
  });

  it("does not claim bare vendor ids, which belong to their own families", () => {
    expect(modelProvider("Qwen/Qwen3.8-Flash")).not.toBe("gmi");
    expect(modelProvider("zai-org/GLM-5.3")).not.toBe("gmi");
  });

  it("strips the routing prefix progressively so catalog and bundled rates resolve", () => {
    expect(modelNormalizationStages("gmi/openai/gpt-5.5")).toEqual(["gmi/openai/gpt-5.5", "openai/gpt-5.5", "gpt-5.5"]);
    expect(normalizeModel("gmi/openai/gpt-5.5")).toBe("gpt-5.5");
  });

  it("prefers an exact discovered rate for the routed id over a generic family rate", () => {
    expect(registerModelPricing("gmi/synthetic-org/Gmi-Only-9B", { input: 0.17, output: 0.25, cachedInput: 0.03 })).toBe(true);
    expect(getRates("gmi/synthetic-org/Gmi-Only-9B")).toEqual({ input: 0.17, output: 0.25, cachedInput: 0.03 });
    expect(hasKnownPricing("gmi/synthetic-org/Gmi-Only-9B")).toBe(true);
  });
});
