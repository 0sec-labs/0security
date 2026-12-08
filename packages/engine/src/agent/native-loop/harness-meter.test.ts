import { describe, expect, it } from "vitest";
import { formatHarnessMeter } from "./harness-meter.js";

describe("formatHarnessMeter", () => {
  it("renders the full line with window, cached tokens and cost", () => {
    expect(formatHarnessMeter({
      turn: 4, contextTokens: 12840, contextWindowTokens: 200000, inputTokens: 41200, cachedInputTokens: 30000,
      outputTokens: 3100, costUsd: 0.1234, elapsedMs: 138_000,
    })).toBe("[harness] turn 4 | context 12840 / 200000 tokens | total in 41200 (cached 30000) out 3100 | $0.1234 | 2.3 min elapsed");
  });

  it("omits unknown parts", () => {
    const line = formatHarnessMeter({ turn: 1, contextTokens: 0, inputTokens: 0, outputTokens: 0, elapsedMs: 0 });
    expect(line).toBe("[harness] turn 1 | context 0 tokens | total in 0 out 0 | 0.0 min elapsed");
  });
});
