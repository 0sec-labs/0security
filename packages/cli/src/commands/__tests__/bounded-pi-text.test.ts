import { getRates, registerModelPricing } from "@0/engine/shared";
import { afterEach, expect, it, vi } from "vitest";
import { runBoundedPiText, supportsBoundedPiOutputCap } from "../bounded-pi-text.js";

vi.mock("../../web/operator-services.js", () => ({ webRuntimeEnv: () => ({}) }));
vi.mock("../../web/connection-meta.js", () => ({ isConnectionModelEnabled: () => true }));
afterEach(() => vi.unstubAllEnvs());

it("settles a bounded request at its reserved rates after a catalog update", async () => {
  const model = "fixture-price-update";
  expect(registerModelPricing(model, { input: 1, output: 2 })).toBe(true);
  const executeNative = vi.fn(async () => {
    expect(registerModelPricing(model, { input: 100, output: 200 })).toBe(true);
    return { stopReason: "end_turn", content: [{ type: "text", text: "Reviewed." }],
      usage: { inputTokens: 100, outputTokens: 10 } };
  });
  const beforeDispatch = vi.fn(() => true);
  const result = await runBoundedPiText({
    provider: "openai", model, system: "Review configuration.", prompt: "Retention is 14 days.",
    label: "Fixture review", budget: 0.025, timeoutMs: 5000, maxOutputTokens: 128, beforeDispatch,
  }, (() => ({
    resolvedModel: () => model, resolvedPricingModel: () => model, resolvedProvider: () => "openai",
    connectionIdentity: () => "fixture", outputTokenLimit: 128, isAvailable: async () => true, executeNative,
  })) as never);
  expect(beforeDispatch).toHaveBeenCalledExactlyOnceWith(expect.any(Number));
  expect(executeNative).toHaveBeenCalledOnce();
  expect(getRates(model)).toMatchObject({ input: 100, output: 200 });
  expect(result).toMatchObject({ reply: "Reviewed.", tokens: 110 });
  expect(result?.costUsd).toBeCloseTo(0.00012, 10);
});

it.each(["availability", "reservation", "declined reservation", "selection changed"] as const)(
  "keeps bounded Pi inference undispatched and uncharged (%s)", async stage => {
    const controller = new AbortController();
    let connection = "fixture";
    const executeNative = vi.fn();
    const beforeDispatch = vi.fn(() => {
      if (stage === "selection changed") connection = "other";
      else controller.abort();
      return stage !== "declined reservation";
    });
    const factory = () => ({
      resolvedModel: () => "gpt-4o-mini",
      resolvedPricingModel: () => "gpt-4o-mini",
      resolvedProvider: () => "openai",
      connectionIdentity: () => connection,
      outputTokenLimit: 512,
      isAvailable: async () => {
        if (stage === "availability") controller.abort();
        return true;
      },
      executeNative,
    });
    const result = await runBoundedPiText({
      provider: "openai", system: "Review supplied configuration.", prompt: "Retention is 14 days.",
      label: "Fixture review", budget: 1, timeoutMs: 5000, signal: controller.signal,
      maxOutputTokens: 512, beforeDispatch,
    }, factory as never);

    expect(beforeDispatch).toHaveBeenCalledTimes(stage === "availability" ? 0 : 1);
    expect(executeNative).not.toHaveBeenCalled();
    expect(result).toEqual({
      costUsd: 0,
      tokens: 0,
      error: stage === "selection changed" ? "Fixture review provider selection changed before dispatch."
        : "Fixture review cancelled before dispatch.",
    });
  },
);

it("rejects a provider selection prohibited by central policy before reservation", async () => {
  const executeNative = vi.fn();
  const beforeDispatch = vi.fn();
  const admitCentralProvider = vi.fn(() => false);
  const result = await runBoundedPiText({
    system: "Review supplied configuration.", prompt: "Retention is 14 days.",
    label: "Fixture review", budget: 1, timeoutMs: 5000, maxOutputTokens: 512, beforeDispatch, admitCentralProvider,
  }, (() => ({
    resolvedModel: () => "gpt-4o-mini", resolvedPricingModel: () => "gpt-4o-mini",
    resolvedProvider: () => "openai", connectionIdentity: () => "fixture",
    outputTokenLimit: 512, isAvailable: async () => true, executeNative,
  })) as never);
  expect(admitCentralProvider).toHaveBeenCalledExactlyOnceWith("openai", "gpt-4o-mini");
  expect(result).toMatchObject({ costUsd: 0, tokens: 0, error: expect.stringContaining("Central policy") });
  expect(beforeDispatch).not.toHaveBeenCalled();
  expect(executeNative).not.toHaveBeenCalled();
});

it.each(["environment key", "stored key", "entra", "brokered"] as const)(
  "checks credential provenance before bounded reservation (%s)", async mode => {
    const azure = mode === "entra";
    const provider = azure ? "azure" : "openai";
    vi.stubEnv(azure ? "AZURE_OPENAI_API_KEY" : "OPENAI_API_KEY", "exported-test-key");
    const executeNative = vi.fn();
    const beforeDispatch = vi.fn(() => false);
    const factory = vi.fn(() => ({
      resolvedModel: () => "gpt-4o-mini", resolvedPricingModel: () => "gpt-4o-mini",
      resolvedProvider: () => provider, connectionIdentity: () => "fixture",
      outputTokenLimit: 512, resolvedWireApi: () => "responses", isAvailable: async () => true, executeNative,
      exportPrivateWorkerBinding: () => {
        if (mode === "brokered") throw new Error("Transport grant");
        return { provider, apiKey: mode === "stored key" ? "stored-test-key" : "exported-test-key",
          env: azure ? { AZURE_OPENAI_AUTH: "entra" } : {} };
      },
    }));
    const result = await runBoundedPiText({
      system: "Review supplied configuration.", prompt: "Retention is 14 days.",
      label: "Fixture review", budget: 1, timeoutMs: 5000, maxOutputTokens: 512,
      environmentCredentialsOnly: true, beforeDispatch,
    }, factory as never);
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ env: expect.objectContaining({
      [azure ? "AZURE_OPENAI_API_KEY" : "OPENAI_API_KEY"]: "exported-test-key",
    }) }));
    expect(beforeDispatch).toHaveBeenCalledTimes(mode === "environment key" ? 1 : 0);
    expect(result?.error).toContain(mode === "environment key" ? "reserve its budget" : "verified environment API key");
    expect(executeNative).not.toHaveBeenCalled();
  },
);

it("rejects an oversized prompt before reserving if the selected model cannot fit it", async () => {
  const executeNative = vi.fn();
  const beforeDispatch = vi.fn();
  const factory = () => ({
    resolvedModel: () => "gpt-4o-mini", resolvedPricingModel: () => "gpt-4o-mini",
    resolvedProvider: () => "openai", connectionIdentity: () => "fixture",
    outputTokenLimit: 512, isAvailable: async () => true, executeNative,
  });
  const result = await runBoundedPiText({
    provider: "openai", system: "Review supplied configuration.", prompt: "a".repeat(200 * 1024),
    label: "Fixture review", budget: 1, timeoutMs: 5000, maxOutputTokens: 512, beforeDispatch, requireContextFit: true,
  }, factory as never);
  expect(result).toEqual({ costUsd: 0, tokens: 0, contextExceeded: true, error: "Fixture review exceeds the verified context window for gpt-4o-mini." });
  expect(beforeDispatch).not.toHaveBeenCalled();
  expect(executeNative).not.toHaveBeenCalled();
});


it.each(["chatgpt-codex", "chatgpt-plan"])("does not admit bounded inference on %s", async provider => {
  const createRuntime = vi.fn();
  const beforeDispatch = vi.fn();
  expect(supportsBoundedPiOutputCap(provider, "responses")).toBe(false);
  await expect(runBoundedPiText({
    provider, system: "Review the supplied source.", prompt: "Retention is 14 days.",
    label: "Fixture review", budget: 1, timeoutMs: 5000, maxOutputTokens: 512, beforeDispatch,
  }, createRuntime)).resolves.toBeUndefined();
  expect(createRuntime).not.toHaveBeenCalled();
  expect(beforeDispatch).not.toHaveBeenCalled();
});

it.each(["", " \n "])("reports a metered empty bounded response as incomplete (%j)", async text => {
  const executeNative = vi.fn(async () => ({ stopReason: "end_turn", content: [{ type: "text", text }],
    usage: { inputTokens: 10, outputTokens: 0 } }));
  const factory = () => ({
    resolvedModel: () => "gpt-4o-mini", resolvedPricingModel: () => "gpt-4o-mini",
    resolvedProvider: () => "openai", connectionIdentity: () => "fixture",
    outputTokenLimit: 512, isAvailable: async () => true, executeNative,
  });
  const result = await runBoundedPiText({
    provider: "openai", system: "Review supplied configuration.", prompt: "Retention is 14 days.",
    label: "Fixture review", budget: 1, timeoutMs: 5000, maxOutputTokens: 512,
  }, factory as never);
  expect(result).toMatchObject({ error: "Fixture review returned no text.", tokens: 10,
    inputTokens: 10, outputTokens: 0, costUsd: expect.any(Number) });
  expect(result).not.toHaveProperty("reply");
  expect(result?.costUsd).toBeGreaterThan(0);
  expect(executeNative).toHaveBeenCalledOnce();
});

it.each([
  ["qualified deployment", "DeepSeek-V4-Pro", "https://fixture.services.ai.azure.com/openai/v1", {}, true],
  ["different deployment", "other-model", "https://fixture.services.ai.azure.com/openai/v1", {}, false],
  ["custom host", "DeepSeek-V4-Pro", "https://fixture.example/openai/v1", {}, false],
  ["Entra on an unqualified endpoint", "DeepSeek-V4-Pro", "https://fixture.services.ai.azure.com/openai/v1", { AZURE_OPENAI_AUTH: "entra" }, false],
  ["Entra on Cognitive Services", "DeepSeek-V4-Pro", "https://fixture.cognitiveservices.azure.com/openai/v1", { AZURE_OPENAI_AUTH: "entra" }, true],
] as const)("requires a qualified Azure Chat Completions connection (%s)", async (_case, model, baseUrl, env, accepted) => {
  const executeNative = vi.fn(async () => ({ stopReason: "end_turn", content: [{ type: "text", text: "Reviewed." }],
    usage: { inputTokens: 40, outputTokens: 12 } }));
  const beforeDispatch = vi.fn(() => true);
  const factory = () => ({
    resolvedModel: () => model,
    resolvedPricingModel: () => "DeepSeek-V4-Pro",
    resolvedProvider: () => "azure",
    resolvedWireApi: () => "chat_completions",
    connectionIdentity: () => "fixture",
    exportPrivateWorkerBinding: () => ({ provider: "azure", model, baseUrl, wireApi: "chat_completions", env, apiKey: "fixture-key" }),
    outputTokenLimit: 72,
    isAvailable: async () => true,
    executeNative,
  });
  const result = await runBoundedPiText({
    provider: "azure", system: "Review the supplied configuration.", prompt: "Retention is 14 days.",
    label: "Fixture review", budget: 1, timeoutMs: 5000, maxOutputTokens: 72, beforeDispatch,
  }, factory as never);
  expect(beforeDispatch).toHaveBeenCalledTimes(accepted ? 1 : 0);
  expect(executeNative).toHaveBeenCalledTimes(accepted ? 1 : 0);
  if (accepted) expect(result).toMatchObject({ reply: "Reviewed.", tokens: 52, provider: "azure", model });
  else expect(result).toBeUndefined();
});

it.each([15, 16])("checks the Responses wire minimum before reserving a %i-token limit", async outputTokenLimit => {
  const isAvailable = vi.fn(async () => true);
  const executeNative = vi.fn(async () => ({ stopReason: "end_turn", content: [{ type: "text", text: "Reviewed." }],
    usage: { inputTokens: 40, outputTokens: 12 } }));
  const beforeDispatch = vi.fn(() => true);
  const result = await runBoundedPiText({
    system: "Review the supplied configuration.", prompt: "Retention is 14 days.",
    label: "Fixture review", budget: 1, timeoutMs: 5000, maxOutputTokens: outputTokenLimit, beforeDispatch,
  }, (() => ({
    resolvedModel: () => "gpt-4o-mini",
    resolvedPricingModel: () => "gpt-4o-mini",
    resolvedProvider: () => "openai",
    resolvedWireApi: () => "responses",
    connectionIdentity: () => "fixture",
    outputTokenLimit, isAvailable, executeNative,
  })) as never);
  if (outputTokenLimit === 15) {
    expect(result).toBeUndefined();
    expect(isAvailable).not.toHaveBeenCalled();
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(executeNative).not.toHaveBeenCalled();
  } else {
    expect(result).toMatchObject({ reply: "Reviewed." });
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(executeNative).toHaveBeenCalledOnce();
  }
});

const meteredRuntime = (executeNative: () => Promise<unknown>) => (() => ({
  resolvedModel: () => "gpt-4o-mini", resolvedPricingModel: () => "gpt-4o-mini", resolvedProvider: () => "openai",
  connectionIdentity: () => "fixture", outputTokenLimit: 512, isAvailable: async () => true, executeNative,
})) as never;

it("settles a provider rejection before inference at zero with a transient cause", async () => {
  const executeNative = vi.fn(async () => ({ stopReason: "error", content: [], durationMs: 1, unbilledRejection: 429,
    error: "429 Rate limit reached for requests" }));
  const result = await runBoundedPiText({ provider: "openai", system: "Review.", prompt: "Source.", label: "Fixture review",
    budget: 1, timeoutMs: 5000, maxOutputTokens: 512 }, meteredRuntime(executeNative));
  expect(result).toMatchObject({ costUsd: 0, tokens: 0, failure: { cause: "provider_rate_limit", transient: true },
    error: expect.stringContaining("nothing was billed") });
  expect(result?.costUnknown).toBeUndefined();
});

it("keeps a rejection without a first-party status as unknown spend", async () => {
  const executeNative = vi.fn(async () => ({ stopReason: "error", content: [], durationMs: 1, error: "gateway HTTP 429; request outcome may be unknown" }));
  const result = await runBoundedPiText({ provider: "openai", system: "Review.", prompt: "Source.", label: "Fixture review",
    budget: 1, timeoutMs: 5000, maxOutputTokens: 512 }, meteredRuntime(executeNative));
  expect(result).toMatchObject({ costUnknown: true, error: "Fixture review did not return a valid usage receipt (gateway HTTP 429; request outcome may be unknown)." });
});

it("flags a reply cut off at its output cap", async () => {
  const executeNative = vi.fn(async () => ({ stopReason: "max_tokens", content: [], durationMs: 1, usage: { inputTokens: 100, outputTokens: 512 } }));
  const result = await runBoundedPiText({ provider: "openai", system: "Review.", prompt: "Source.", label: "Fixture review",
    budget: 1, timeoutMs: 5000, maxOutputTokens: 512 }, meteredRuntime(executeNative));
  expect(result).toMatchObject({ outputCapped: true, tokens: 612, error: "Fixture review did not complete before its output limit." });
});

it("settles a connection that failed before the request was sent at zero", async () => {
  const executeNative = vi.fn(async () => ({ stopReason: "error", content: [], durationMs: 1, unbilledRejection: 0,
    error: "openai API error: openai connection failed before inference dispatch [ECONNREFUSED]. Automatic replay is disabled by the configured retry policy" }));
  const result = await runBoundedPiText({ provider: "openai", system: "Review.", prompt: "Source.", label: "Fixture review",
    budget: 1, timeoutMs: 5000, maxOutputTokens: 512 }, meteredRuntime(executeNative));
  expect(result).toMatchObject({ costUsd: 0, tokens: 0, failure: { transient: true },
    error: "Fixture review could not connect to the provider, so nothing was sent or billed." });
});
