/**
 * Provider and model selection through PiAiRuntime: which provider/model/wire a configuration resolves to, what the
 * diagnostics report, and that credentials and endpoints stay isolated per runtime. The provider is mocked at the HTTP
 * boundary; nothing here reaches the network.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { estimateCost, registerModelPricing } from "../../shared/index.js";
import { XAI_DEFAULT_MODEL } from "../providers/provider-config.js";
import { detectProvider, providerForModel } from "../providers/provider-detect.js";
import { PiAiRuntime } from "./runtime.js";
import { chatText, installFetch, responsesReply, user } from "./wire-fixtures.js";

const origEnv = { ...process.env };
let fixtureHome: string;

const CLEARED = [
  "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_BASE_URL", "AZURE_OPENAI_MODEL", "AZURE_OPENAI_WIRE_API", "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL", "OPENAI_WIRE_API",
  "KIMI_API_KEY", "KIMI_BASE_URL", "QWEN_API_KEY", "QWEN_BASE_URL", "Z_AI_API_KEY", "Z_AI_BASE_URL", "XAI_API_KEY", "XAI_BASE_URL",
  "OPENCODE_API_KEY", "OPENCODE_BASE_URL", "TOGETHER_API_KEY", "TOGETHER_BASE_URL", "GMI_API_KEY", "GMI_BASE_URL", "AIAPI_NETWORK_API_KEY", "AIAPI_NETWORK_BASE_URL", "VOIGHT_API_KEY", "VOIGHT_BASE_URL", "ZERO_MODEL",
  "ZERO_SELECTED_PROVIDER", "ZERO_FORCE_PROVIDER", "ZERO_REGION_OVERRIDE", "ZERO_CHATGPT_ACCESS_TOKEN", "ZERO_CHATGPT_OAUTH_REFRESH_TOKEN",
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "ZERO_CHATGPT_ACCOUNT_ID", "ZERO_DEV_SOURCE_ROOT", "ZERO_LLM_FALLBACK",
];

beforeEach(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "0-pi-selection-"));
  process.env.HOME = fixtureHome;
  for (const k of CLEARED) delete process.env[k];
  // Selection tests must not inherit the operator's Codex login.
  process.env["ZERO_CODEX_AUTH_JSON_PATH"] = "/tmp/0-provider-test-no-auth.json";
  process.env["ZERO_SUPPRESS_PROVIDER_STARTUP_LOG"] = "1";
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(fixtureHome, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in origEnv)) delete process.env[key];
  Object.assign(process.env, origEnv);
});

const make = (config: Record<string, unknown> = {}): PiAiRuntime => new PiAiRuntime({ type: "api", timeout: 5000, ...config });

describe("provider selection (PiAiRuntime)", () => {
  it("keeps explicit provider and credentials isolated from later selections and from ambient env", async () => {
    process.env["ZERO_SELECTED_PROVIDER"] = "azure";
    process.env["ZERO_MODEL"] = "ambient-model";
    const firstEnv = { OPENAI_API_KEY: "first-fixture-key", ZERO_FORCE_PROVIDER: " ", OPENAI_BASE_URL: "https://first.example.test/v1", OPENAI_WIRE_API: "chat_completions" };
    const first = make({ provider: "openai", model: "first-model", env: firstEnv });
    const second = make({ provider: "azure", model: "second-model", env: { AZURE_OPENAI_API_KEY: "second-fixture-key", AZURE_OPENAI_BASE_URL: "https://second.example.test/v1" } });
    firstEnv.OPENAI_API_KEY = "mutated-fixture-key";
    firstEnv.OPENAI_BASE_URL = "https://mutated.example.test/v1";
    process.env.OPENAI_API_KEY = "ambient-fixture-key";
    const { posts } = installFetch([chatText("isolated")]);
    for (const runtime of [second, first]) {
      const result = await runtime.executeNative("sys", [user("hello")], []);
      expect(result.error).toBeUndefined();
    }
    expect(posts().map((c) => ({ url: c.url, auth: c.headers.get("authorization") ?? c.headers.get("api-key"), model: c.body?.model }))).toEqual([
      { url: "https://second.example.test/v1/chat/completions", auth: "second-fixture-key", model: "second-model" },
      { url: "https://first.example.test/v1/chat/completions", auth: "Bearer first-fixture-key", model: "first-model" },
    ]);
    expect(process.env["ZERO_SELECTED_PROVIDER"]).toBe("azure");
  });

  it("rejects a removed provider pin rather than using available direct credentials", async () => {
    process.env["ZERO_SELECTED_PROVIDER"] = "hosted";
    process.env.OPENAI_API_KEY = "openai-fixture";
    const rt = make();
    expect(await rt.isAvailable()).toBe(false);
    const result = await rt.executeNative("s", [user("x")], []);
    expect(result.stopReason).toBe("error");
    expect(result.error).toMatch(/unsupported/);
  });

  it("ignores a saved selection of a removed provider and falls back to what is configured", async () => {
    for (const removed of ["cline", "copilot"]) {
      process.env["ZERO_SELECTED_PROVIDER"] = removed;
      process.env["CLINE_API_KEY"] = "stale-cline-key";
      process.env["ZERO_COPILOT_GITHUB_TOKEN"] = "stale-copilot-token";
      process.env["ZERO_GEMINI_OAUTH_REFRESH_TOKEN"] = "stale-gemini-token";
      process.env.OPENAI_API_KEY = "openai-fixture";
      const env = { ...process.env } as NodeJS.ProcessEnv;
      expect(detectProvider(undefined, undefined, env).provider).toBe("openai");
      expect(detectProvider(undefined, undefined, env, removed as never).provider).toBe("openai");
      expect(make().resolvedProvider()).toBe("openai");
    }
    delete process.env["CLINE_API_KEY"];
    delete process.env.OPENAI_API_KEY;
    // Removed credentials alone never become a provider: the runtime reports missing credentials instead of crashing.
    const rt = make();
    expect(await rt.isAvailable()).toBe(false);
    expect(providerForModel("copilot/gpt-4o", { ZERO_COPILOT_GITHUB_TOKEN: "x" } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(providerForModel("cline/anthropic/claude", { CLINE_API_KEY: "x" } as NodeJS.ProcessEnv)).toBeUndefined();
  });

  it("a saved google selection falls back to the configured provider unless a Google key exists", () => {
    process.env["ZERO_SELECTED_PROVIDER"] = "google";
    process.env.OPENAI_API_KEY = "openai-fixture";
    expect(make().resolvedProvider()).toBe("openai");
    process.env["GEMINI_API_KEY"] = "gemini-fixture";
    expect(make().resolvedProvider()).toBe("google");
    delete process.env["GEMINI_API_KEY"];
    // An explicit provider has no fall-through: it demands its own key.
    expect(make({ provider: "google" }).getConfigurationDiagnostics().valid).toBe(false);
  });

  it("does not let a saved Gemini selection claim an unscoped runtime API key", () => {
    process.env.ZERO_SELECTED_PROVIDER = "google";
    process.env.GEMINI_API_KEY = "gemini-fixture";
    expect(make({ apiKey: "sk-ant-fixture" }).resolvedProvider()).toBe("anthropic");
    expect(make().resolvedProvider()).toBe("google");
    expect(make({ provider: "google", apiKey: "explicit-fixture" }).resolvedProvider()).toBe("google");
  });

  it("rejects an explicit provider conflicting with FORCE even with a supplied API key", async () => {
    const rt = make({ provider: "openai", model: "test-model", apiKey: "fixture-key", env: { ZERO_FORCE_PROVIDER: "azure" } });
    const result = await rt.executeNative("s", [user("x")], []);
    expect(result.stopReason).toBe("error");
    expect(result.error).toMatch(/conflicts/);
  });

  it.each([false, true])("rejects a Gemini API key route that conflicts with the forced provider (explicit=%s)", async explicit => {
    const rt = make({
      ...(explicit ? { provider: "google" as const } : {}),
      env: { ZERO_SELECTED_PROVIDER: "google", ZERO_FORCE_PROVIDER: "openai", GEMINI_API_KEY: "fixture-key" },
    });
    const result = await rt.executeNative("s", [user("x")], []);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("conflicts with ZERO_FORCE_PROVIDER");
  });

  it("does not replace an explicitly selected provider when its credential is absent", async () => {
    process.env.DEEPSEEK_API_KEY = "unrelated-fixture-key";
    const rt = make({ provider: "openai", model: "test-model" });
    expect(await rt.isAvailable()).toBe(false);
    const result = await rt.executeNative("s", [user("x")], []);
    expect(result.error).toMatch(/no configured credentials/);
  });

  it("selects OpenRouter when OPENROUTER_API_KEY is set", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-test123";
    const rt = make();
    expect(rt.resolvedProvider()).toBe("openrouter");
    expect(await rt.isAvailable()).toBe(true);
  });

  it.each([undefined, "openai"])("keeps the configured OpenAI endpoint with provider pin %s", async (selectedProvider) => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = "https://gateway.example.test/v1";
    process.env["ZERO_MODEL"] = "gpt-6-astra";
    if (selectedProvider) process.env["ZERO_SELECTED_PROVIDER"] = selectedProvider;
    const { posts } = installFetch([responsesReply({ text: "Gateway response" })]);
    const result = await make().executeNative("sys", [user("hello")], []);
    expect(result.error).toBeUndefined();
    expect(result.content).toContainEqual({ type: "text", text: "Gateway response" });
    expect(posts()[0]!.url).toBe("https://gateway.example.test/v1/responses");
  });

  it.each([undefined, "openai"])("uses the custom provider model without catalog validation (pin %s)", async (provider) => {
    process.env.OPENAI_API_KEY = "custom-fixture-key";
    process.env.OPENAI_BASE_URL = "http://192.0.2.10:20128/v1";
    process.env.OPENAI_MODEL = "9router/vendor/unlisted-model:latest";
    const rt = make({ provider });
    expect(rt.resolvedProvider()).toBe("openai");
    expect(rt.resolvedModel()).toBe("9router/vendor/unlisted-model:latest");
    const { posts } = installFetch([chatText("ok")]);
    const result = await rt.executeNative("sys", [user("hi")], []);
    expect(result.error).toBeUndefined();
    expect(posts()[0]!.url).toBe("http://192.0.2.10:20128/v1/chat/completions");
    expect(posts()[0]!.body?.model).toBe("9router/vendor/unlisted-model:latest");
    expect(make({ provider: "openai", model: "explicit-model" }).resolvedModel()).toBe("explicit-model");
  });

  it("selects direct DeepSeek Flash 0731 before Azure for its exact API model", async () => {
    process.env.DEEPSEEK_API_KEY = "deepseek-key-123";
    process.env.AZURE_OPENAI_API_KEY = "azure-key-should-not-win";
    process.env["ZERO_MODEL"] = "deepseek-v4-flash";
    const rt = make();
    expect(rt.resolvedProvider()).toBe("deepseek");
    expect(rt.resolvedModel()).toBe("deepseek-v4-flash");
    expect(await rt.isAvailable()).toBe(true);
    // pi serves direct DeepSeek on chat-completions (the legacy client used its Responses endpoint).
    const { posts } = installFetch([chatText("ok")]);
    const result = await rt.executeNative("sys", [user("hi")], []);
    expect(result.error).toBeUndefined();
    expect(posts()[0]!.url).toBe("https://api.deepseek.com/chat/completions");
    expect(posts()[0]!.headers.get("authorization")).toBe("Bearer deepseek-key-123");
  });

  describe("Azure Foundry selection", () => {
    const azure = (model: string): void => {
      process.env.DEEPSEEK_API_KEY = "deepseek-fallback-key";
      process.env.AZURE_OPENAI_API_KEY = "azure-primary-key";
      process.env.AZURE_OPENAI_BASE_URL = "https://example-resource.openai.azure.com/openai/v1";
      process.env.AZURE_OPENAI_MODEL = "DeepSeek-V4-Pro";
      process.env["ZERO_MODEL"] = model;
    };
    it.each(["DeepSeek-V4-Pro", "gpt-5.4"])("selects Azure for %s before an injected direct DeepSeek failover", async (model) => {
      azure(model);
      const rt = make();
      const diagnostics = rt.getConfigurationDiagnostics();
      expect(diagnostics.valid).toBe(true);
      expect(diagnostics.provider).toBe("azure");
      expect(rt.resolvedModel()).toBe(model);
      expect(await rt.isAvailable()).toBe(true);
    });

    it("honors a selected Azure provider over ambient fallback credentials", () => {
      azure("future-foundry-deployment");
      process.env["ZERO_SELECTED_PROVIDER"] = "azure";
      const rt = make();
      expect(rt.getConfigurationDiagnostics().provider).toBe("azure");
      expect(rt.resolvedModel()).toBe("future-foundry-deployment");
    });

    it("routes a cross-family refuter model past the primary provider pin", () => {
      process.env.AZURE_OPENAI_API_KEY = "azure-primary-key";
      process.env.AZURE_OPENAI_BASE_URL = "https://azure.example/openai/v1";
      process.env.ANTHROPIC_API_KEY = "sk-ant-refuter-key";
      process.env["ZERO_MODEL"] = "gpt-5.5";
      process.env["ZERO_SELECTED_PROVIDER"] = "azure";
      expect(make({ model: "claude-sonnet-4-6" }).getConfigurationDiagnostics().provider).toBe("anthropic");
    });

    it("selects Azure when AZURE_OPENAI_API_KEY is set (before OPENAI_API_KEY)", async () => {
      process.env.AZURE_OPENAI_API_KEY = "azure-key-123";
      process.env.AZURE_OPENAI_BASE_URL = "https://example-resource.openai.azure.com/openai/v1";
      process.env.AZURE_OPENAI_MODEL = "dep";
      process.env.OPENAI_API_KEY = "sk-openai-should-not-win";
      const rt = make();
      expect(rt.resolvedProvider()).toBe("azure");
      const { posts } = installFetch([chatText("ok")]);
      await rt.executeNative("sys", [user("hi")], []);
      expect(posts()[0]!.headers.get("api-key")).toBe("azure-key-123");
      expect(posts()[0]!.headers.get("authorization")).toBeNull();
    });

    it("reports the captured Azure endpoint after restoring without Codex config", () => {
      const configDir = join(fixtureHome, ".codex");
      mkdirSync(configDir);
      const configPath = join(configDir, "config.toml");
      writeFileSync(configPath, [
        'model_provider = "azure"',
        'model = "fixture-deployment"',
        '[model_providers.azure]',
        'base_url = "https://fixture.openai.azure.com/openai/v1"',
      ].join("\n"));
      process.env.AZURE_OPENAI_API_KEY = "fixture-azure-key";
      const runtime = make();
      expect(runtime.getConfigurationDiagnostics().valid).toBe(true);
      const binding = runtime.exportPrivateWorkerBinding();
      expect(() => PiAiRuntime.fromPrivateWorkerBinding({ ...binding, baseUrl: "" })).toThrow(/AZURE_OPENAI_BASE_URL/);
      expect(() => PiAiRuntime.fromPrivateWorkerBinding({
        ...binding, model: "", config: { ...binding.config, model: "" },
      })).toThrow(/AZURE_OPENAI_MODEL/);
      rmSync(configPath);
      const restored = PiAiRuntime.fromPrivateWorkerBinding(binding);
      expect(restored.getConfigurationDiagnostics()).toMatchObject({ valid: true, provider: "azure" });
      expect(restored.resolvedModel()).toBe("fixture-deployment");
    });

    it("reports Azure config as invalid when only the key is set", () => {
      process.env.HOME = "/tmp/0-no-codex-config";
      process.env.AZURE_OPENAI_API_KEY = "azure-key-123";
      const diagnostics = make().getConfigurationDiagnostics();
      expect(diagnostics.valid).toBe(false);
      expect(diagnostics.reason).toBe("invalid_config");
      expect(diagnostics.fatalError).toContain("AZURE_OPENAI_BASE_URL");
      expect(diagnostics.fatalError).toContain("AZURE_OPENAI_MODEL");
    });

    it("rejects an Azure endpoint without an explicit deployment before inference", async () => {
      process.env.AZURE_OPENAI_API_KEY = "fixture-azure-key";
      process.env.AZURE_OPENAI_BASE_URL = "https://fixture.openai.azure.com/openai/v1";
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const runtime = make();
      expect(runtime.getConfigurationDiagnostics()).toMatchObject({
        valid: false, provider: "azure", providerLabel: "Azure OpenAI", reason: "invalid_config",
        fatalError: expect.stringContaining("AZURE_OPENAI_MODEL"),
      });
      expect(await runtime.isAvailable()).toBe(false);
      const result = await runtime.executeNative("system", [user("hello")], []);
      expect(result.stopReason).toBe("error");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("accepts Azure config when base URL and model are provided via env", () => {
      process.env.AZURE_OPENAI_API_KEY = "azure-key-123";
      process.env.AZURE_OPENAI_BASE_URL = "https://example-resource.openai.azure.com/openai/v1";
      process.env.AZURE_OPENAI_MODEL = "gpt-5-deployment";
      const diagnostics = make().getConfigurationDiagnostics();
      expect(diagnostics.valid).toBe(true);
      expect(diagnostics.reason).toBeUndefined();
    });

    it("uses the Responses wire only for the exact Azure GPT-5.6 Sol deployment", async () => {
      process.env.AZURE_OPENAI_API_KEY = "azure-key-123";
      process.env.AZURE_OPENAI_BASE_URL = "https://example-resource.openai.azure.com/openai/v1";
      process.env.AZURE_OPENAI_WIRE_API = "chat_completions";
      const urls: string[] = [];
      for (const model of ["gpt-5.6-sol", "gpt-5.6-luna"]) {
        process.env.AZURE_OPENAI_MODEL = model;
        const rt = make();
        const { posts } = installFetch([(call) => (call.url.endsWith("/responses") ? responsesReply({ text: "ok" })(call) : chatText("ok")(call))]);
        await rt.executeNative("sys", [user("hi")], []);
        urls.push(posts()[0]!.url);
      }
      expect(urls).toEqual([
        "https://example-resource.openai.azure.com/openai/v1/responses",
        "https://example-resource.openai.azure.com/openai/v1/chat/completions",
      ]);
    });
  });

  it("uses the Responses wire for direct OpenAI GPT-5.6 Luna", async () => {
    process.env.OPENAI_API_KEY = "openai-key-123";
    process.env["ZERO_MODEL"] = "gpt-5.6-luna";
    process.env["ZERO_SELECTED_PROVIDER"] = "openai";
    const rt = make();
    expect(rt.resolvedProvider()).toBe("openai");
    expect(rt.resolvedModel()).toBe("gpt-5.6-luna");
    const { posts } = installFetch([responsesReply({ text: "ok" })]);
    await rt.executeNative("sys", [user("hi")], []);
    expect(posts()[0]!.url).toBe("https://api.openai.com/v1/responses");
  });

  it("sends GPT-6.1 Sol function tools over Responses rather than Chat Completions", async () => {
    process.env.OPENAI_API_KEY = "openai-key-123";
    process.env["ZERO_MODEL"] = "gpt-6.1-sol";
    process.env["ZERO_SELECTED_PROVIDER"] = "openai";
    process.env.OPENAI_WIRE_API = "chat_completions";
    const { posts } = installFetch([responsesReply({ text: "done" })]);
    const result = await make().executeNative("system", [user("inspect this")], [{ name: "inspect", description: "Inspect input", input_schema: { type: "object", properties: {} } }]);
    expect(result.content).toContainEqual({ type: "text", text: "done" });
    expect(result.error).toBeUndefined();
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.url).toBe("https://api.openai.com/v1/responses");
    expect(posts()[0]!.body?.model).toBe("gpt-6.1-sol");
    // pi-ai declares the function tool either top-level or in an additional_tools input item; it must be on the wire either way.
    expect(JSON.stringify(posts()[0]!.body)).toContain('"name":"inspect"');
  });

  it("prices an arbitrary discovered ID on its selected route without sending the pricing prefix upstream", async () => {
    registerModelPricing("openai/aaa-catalog-pricing-regression", { input: 2, output: 12 });
    const { posts } = installFetch([chatText("done")]);
    const runtime = make({ provider: "openai", model: "aaa-catalog-pricing-regression", env: { OPENAI_API_KEY: "fixture-key", OPENAI_WIRE_API: "chat_completions" } });
    const result = await runtime.executeNative("system", [user("hello")], []);
    expect(result.content).toContainEqual({ type: "text", text: "done" });
    expect(posts()[0]!.body?.model).toBe("aaa-catalog-pricing-regression");
    expect(estimateCost(result.usage, runtime.resolvedPricingModel())).toBeCloseTo(0.00008, 8);
  });

  it("detects provider from explicit config key prefix", () => {
    expect(make({ apiKey: "sk-or-cfg" }).resolvedProvider()).toBe("openrouter");
    expect(make({ apiKey: "sk-ant-cfg" }).resolvedProvider()).toBe("anthropic");
    expect(make({ apiKey: "some-other-key" }).resolvedProvider()).toBe("openai");
  });

  it("respects ZERO_MODEL env var", () => {
    process.env.OPENAI_API_KEY = "sk-test";
    process.env["ZERO_MODEL"] = "gpt-4-turbo";
    expect(make().resolvedModel()).toBe("gpt-4-turbo");
  });

  it("selects OpenAI as last resort, and reports unavailable when no key is set", async () => {
    expect(await make().isAvailable()).toBe(false);
    process.env.OPENAI_API_KEY = "sk-openai-test";
    expect(make().resolvedProvider()).toBe("openai");
  });

  describe("OpenAI-compatible providers", () => {
    it("selects Qwen via QWEN_API_KEY with Token Plan defaults on the chat wire", async () => {
      process.env.QWEN_API_KEY = "sk-sp-test";
      const rt = make();
      expect(rt.resolvedProvider()).toBe("qwen");
      expect(rt.resolvedModel()).toBe("qwen3.8-max");
      const { posts } = installFetch([chatText("ok")]);
      await rt.executeNative("sys", [user("hi")], []);
      expect(posts()[0]!.url).toBe("https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions");
      expect(posts()[0]!.headers.get("authorization")).toBe("Bearer sk-sp-test");
      expect(posts()[0]!.headers.get("x-api-key")).toBeNull();
    });

    it("routes qwen-prefixed model picks to the qwen provider, honoring QWEN_BASE_URL", async () => {
      process.env.QWEN_API_KEY = "sk-sp-test";
      process.env.QWEN_BASE_URL = "https://qwen.example/v1";
      process.env["ZERO_MODEL"] = "qwen3.7-max";
      const rt = make();
      expect(rt.resolvedProvider()).toBe("qwen");
      expect(rt.resolvedModel()).toBe("qwen3.7-max");
      const { posts } = installFetch([chatText("ok")]);
      await rt.executeNative("sys", [user("hi")], []);
      expect(posts()[0]!.url).toBe("https://qwen.example/v1/chat/completions");
    });

    it("selects xAI via XAI_API_KEY with Grok defaults on the OpenAI-compatible wire", async () => {
      process.env.XAI_API_KEY = "sk-xai-test";
      const rt = make();
      expect(rt.resolvedProvider()).toBe("xai");
      expect(rt.resolvedModel()).toBe(XAI_DEFAULT_MODEL);
      const { posts } = installFetch([chatText("ok"), responsesReply({ text: "ok" })]);
      await rt.executeNative("sys", [user("hi")], []);
      expect(posts()[0]!.url).toMatch(/^https:\/\/api\.x\.ai\/v1\/(chat\/completions|responses)$/);
      expect(posts()[0]!.headers.get("authorization")).toBe("Bearer sk-xai-test");
      expect(posts()[0]!.headers.get("x-api-key")).toBeNull();
    });

    it("routes grok-prefixed model picks to xai, honoring XAI_BASE_URL", () => {
      process.env.XAI_API_KEY = "sk-xai-test";
      process.env.XAI_BASE_URL = "https://xai.example/v1";
      process.env["ZERO_MODEL"] = "grok-4.3";
      const rt = make();
      expect(rt.resolvedProvider()).toBe("xai");
      expect(rt.resolvedModel()).toBe("grok-4.3");
    });

    it.each([
      ["XAI_API_KEY", "grok-4.6", "xai", undefined],
      ["OPENCODE_API_KEY", "mimo-v2.5-free", "opencode", undefined],
      ["OPENCODE_API_KEY", "muse-spark-1.3-contributor-free", "opencode", undefined],
    ])("places %s ahead of the Anthropic final fallback and routes %s per model pick", (keyEnv, model, provider) => {
      process.env.ANTHROPIC_API_KEY = "sk-ant-test";
      process.env[keyEnv] = "opt-in-key";
      expect(make().resolvedProvider()).toBe(provider);
      expect(make({ model }).resolvedProvider()).toBe(provider);
      expect(make({ model: "claude-sonnet-4-6" }).resolvedProvider()).toBe("anthropic");
    });

    it("routes the Token Plan deepseek revision id to qwen, never direct deepseek", () => {
      process.env.QWEN_API_KEY = "sk-sp-test";
      process.env.DEEPSEEK_API_KEY = "sk-ds-test"; // present but must NOT win
      process.env["ZERO_MODEL"] = "deepseek-v4-flash-0731";
      const rt = make();
      expect(rt.resolvedProvider()).toBe("qwen");
      expect(rt.resolvedModel()).toBe("deepseek-v4-flash-0731");
    });
  });

  describe("OpenCode Zen", () => {
    it("selects Zen via OPENCODE_API_KEY with Muse Spark defaults on the Responses wire", async () => {
      process.env.OPENCODE_API_KEY = "zen-test";
      const rt = make();
      expect(rt.resolvedProvider()).toBe("opencode");
      expect(rt.resolvedModel()).toBe("muse-spark-1.3-contributor-free");
      const { posts } = installFetch([responsesReply({ text: "ok" })]);
      await rt.executeNative("sys", [user("hi")], []);
      expect(posts()[0]!.url).toBe("https://opencode.ai/zen/v1/responses");
      expect(posts()[0]!.headers.get("authorization")).toBe("Bearer zen-test");
      expect(posts()[0]!.headers.get("x-api-key")).toBeNull();
    });

    it("routes mimo picks to the chat/completions wire, honoring OPENCODE_BASE_URL", async () => {
      process.env.OPENCODE_API_KEY = "zen-test";
      process.env.OPENCODE_BASE_URL = "https://zen.example/v1";
      process.env["ZERO_MODEL"] = "opencode/mimo-v2.5-free";
      const rt = make();
      expect(rt.resolvedProvider()).toBe("opencode");
      expect(rt.resolvedModel()).toBe("mimo-v2.5-free");
      const { posts } = installFetch([chatText("ok")]);
      await rt.executeNative("sys", [user("hi")], []);
      expect(posts()[0]!.url).toBe("https://zen.example/v1/chat/completions");
      expect(posts()[0]!.body?.model).toBe("mimo-v2.5-free");
    });

    it("routes prefixed Claude and Gemini models to their native Zen wires", async () => {
      process.env.OPENCODE_API_KEY = "zen-test";
      const claude = make({ model: "opencode/claude-opus-4-7" });
      expect(claude.resolvedModel()).toBe("claude-opus-4-7");
      let fx = installFetch([() => new Response("{}", { status: 400 })]);
      await claude.executeNative("sys", [user("hi")], []);
      expect(fx.posts()[0]!.url).toBe("https://opencode.ai/zen/v1/messages");
      expect(fx.posts()[0]!.headers.get("x-api-key")).toBe("zen-test");

      const gemini = make({ model: "opencode/gemini-3.8-flash" });
      expect(gemini.resolvedModel()).toBe("gemini-3.8-flash");
      fx = installFetch([() => new Response("{}", { status: 400 })]);
      await gemini.executeNative("sys", [user("hi")], []);
      expect(fx.posts()[0]!.url).toBe("https://opencode.ai/zen/v1/models/gemini-3.8-flash:generateContent");
      expect(fx.posts()[0]!.headers.get("x-goog-api-key")).toBe("zen-test");
    });
  });

  it("routes GPT-6.1 to this client's signed-in Codex file rather than an ambient API key", async () => {
    const authPath = join(fixtureHome, "subscription-auth.json");
    writeFileSync(authPath, JSON.stringify({ tokens: { access_token: "synthetic-file-subscription", account_id: "file-subscription-account" } }));
    process.env["ZERO_CODEX_AUTH_JSON_PATH"] = authPath;
    process.env.OPENAI_API_KEY = "synthetic-platform-key";
    const { posts } = installFetch([responsesReply({ text: "signed-in reply" })]);
    const result = await make({ model: "gpt-6.1" }).executeNative("Reply briefly.", [user("Hello")], []);
    expect(result.stopReason).toBe("end_turn");
    expect(result.content).toEqual([{ type: "text", text: "signed-in reply" }]);
    expect(posts()[0]!.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(posts()[0]!.headers.get("authorization")).toBe("Bearer synthetic-file-subscription");
    expect(posts()[0]!.headers.get("chatgpt-account-id")).toBe("file-subscription-account");
    expect(posts()[0]!.body?.model).toBe("gpt-6.1");
  });

  it("binds a controlled run to its declared API-key provider over ChatGPT OAuth", async () => {
    process.env.OPENAI_API_KEY = "sk-openai-test";
    process.env["ZERO_CHATGPT_ACCESS_TOKEN"] = "oauth-test";
    process.env["ZERO_FORCE_PROVIDER"] = "openai";
    const rt = make({ model: "gpt-5.5" });
    expect(await rt.isAvailable()).toBe(true);
    expect(rt.resolvedProvider()).toBe("openai");
    expect(rt.outputTokenLimit).toBe(8192);
  });
});
