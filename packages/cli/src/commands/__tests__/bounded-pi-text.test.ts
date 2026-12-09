import { expect, it, vi } from "vitest";
import { runBoundedPiText, supportsBoundedPiOutputCap } from "../bounded-pi-text.js";

vi.mock("../../web/operator-services.js", () => ({ webRuntimeEnv: () => ({}) }));
vi.mock("../../web/connection-meta.js", () => ({ isConnectionModelEnabled: () => true }));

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
