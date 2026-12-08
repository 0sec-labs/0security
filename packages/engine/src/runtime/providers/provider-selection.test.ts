import { describe, expect, it } from "vitest";
import { detectProvider } from "./provider-detect.js";
import { PROVIDER_PRECEDENCE, describeProviderSelection, providerSelectionLine } from "./provider-selection.js";

// A HOME with no ChatGPT sign-in, so only the variables under test decide.
const base = { HOME: "/nonexistent-0-provider-selection" } as NodeJS.ProcessEnv;

describe("provider precedence", () => {
  it("matches the documented order: each key wins over every key after it", () => {
    for (let i = 0; i < PROVIDER_PRECEDENCE.length - 1; i++) {
      const env = { ...base } as NodeJS.ProcessEnv;
      for (const entry of PROVIDER_PRECEDENCE.slice(i)) env[entry.env] = "key-fixture";
      expect(detectProvider(undefined, undefined, env).provider).toBe(PROVIDER_PRECEDENCE[i]!.provider);
    }
  });

  it("lets DEEPSEEK_API_KEY win over OPENAI_API_KEY by precedence, and says so", () => {
    const env = { ...base, DEEPSEEK_API_KEY: "d", OPENAI_API_KEY: "o" } as NodeJS.ProcessEnv;
    const note = describeProviderSelection({}, env)!;
    expect(note.provider).toBe("deepseek");
    expect(note.why).toContain("precedence order");
    expect(note.why).toContain("OPENAI_API_KEY");
    expect(providerSelectionLine(note)).toMatch(/^model provider: deepseek, model \S+ \(/);
  });
});

describe("no usable credential", () => {
  it("prints no selection when nothing resolves, instead of a fallback provider called configured", () => {
    expect(describeProviderSelection({}, { ...base, SOME_FOREIGN_API_KEY: "x" } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(describeProviderSelection({}, base)).toBeUndefined();
  });

  it("still names the only provider when its key is set", () => {
    expect(describeProviderSelection({}, { ...base, ANTHROPIC_API_KEY: "a" } as NodeJS.ProcessEnv)!.why).toBe("no explicit selection; the only provider configured");
  });
});

describe("explicit provider selection", () => {
  const both = { ...base, DEEPSEEK_API_KEY: "d", OPENAI_API_KEY: "o" };

  it("always wins over precedence", () => {
    const env = { ...both, ZERO_SELECTED_PROVIDER: "openai", ZERO_MODEL: "gpt-6-luna" } as NodeJS.ProcessEnv;
    expect(detectProvider(undefined, undefined, env).provider).toBe("openai");
    const note = describeProviderSelection({}, env)!;
    expect(note).toMatchObject({ provider: "openai", model: "gpt-6-luna" });
    expect(note.why).toBe("selected explicitly with ZERO_SELECTED_PROVIDER");
  });

  it("is named when it comes from the flag", () => {
    expect(describeProviderSelection({ provider: "openai", model: "gpt-6-luna" }, both as NodeJS.ProcessEnv)!.why).toContain("--provider");
  });

  it("reports the model used on the wire when a provider normalizes a model ID", () => {
    const env = { ...base, OPENROUTER_API_KEY: "fixture", ZERO_MODEL: "openrouter/openai/gpt-4o-mini" };
    expect(describeProviderSelection({ provider: "openrouter" }, env)).toMatchObject({
      provider: "openrouter", model: "openai/gpt-4o-mini",
    });
  });

  it("reports an explicit model instead of the provider default", () => {
    expect(describeProviderSelection({}, { ...both, ZERO_MODEL: "gpt-4o-mini" })).toMatchObject({
      provider: "openai", model: "gpt-4o-mini",
    });
  });

  it("without a model, names the variable to set and gives an example", () => {
    const env = { ...both, ZERO_SELECTED_PROVIDER: "deepseek" } as NodeJS.ProcessEnv;
    expect(() => detectProvider(undefined, undefined, env)).toThrow(/ZERO_SELECTED_PROVIDER=deepseek requires an explicit model\. Set ZERO_MODEL, for example ZERO_MODEL=/);
    expect(describeProviderSelection({}, env)).toBeUndefined();
  });

  it("uses OPENAI_MODEL when the OpenAI provider is selected without ZERO_MODEL", () => {
    const env = { ...both, ZERO_SELECTED_PROVIDER: "openai", OPENAI_MODEL: "my-model" } as NodeJS.ProcessEnv;
    expect(describeProviderSelection({}, env)!.model).toBe("my-model");
  });
});
