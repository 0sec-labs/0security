import { expect, it, vi } from "vitest";
import { runBoundedPiText } from "../bounded-pi-text.js";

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
