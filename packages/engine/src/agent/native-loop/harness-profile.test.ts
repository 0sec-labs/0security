import { describe, expect, it } from "vitest";
import { formatHarnessMeter, resolveHarnessProfile } from "./harness-profile.js";

describe("resolveHarnessProfile", () => {
  it("defaults to guided with the historical behaviour and no meter", () => {
    const f = resolveHarnessProfile({});
    expect(f).toEqual({
      profile: "guided", turnBudgetWarnings: true, costWarnings: true, loopDetector: true,
      doomLoop: true, lootReinject: true, continueNudge: true, meter: false,
    });
  });

  it("treats unknown values as guided", () => {
    expect(resolveHarnessProfile({ ZERO_HARNESS_PROFILE: "turbo" }).profile).toBe("guided");
  });

  it("minimal turns the scaffolding off and the meter on", () => {
    const f = resolveHarnessProfile({ ZERO_HARNESS_PROFILE: "Minimal" });
    expect(f).toEqual({
      profile: "minimal", turnBudgetWarnings: false, costWarnings: false, loopDetector: false,
      doomLoop: false, lootReinject: false, continueNudge: false, meter: true,
    });
  });

  it("an explicit per-feature flag wins over minimal", () => {
    const f = resolveHarnessProfile({ ZERO_HARNESS_PROFILE: "minimal", ZERO_FEATURE_LOOP_DETECTION: "1", ZERO_FEATURE_BUDGET_WARNINGS: "1" });
    expect(f.loopDetector).toBe(true);
    expect(f.turnBudgetWarnings).toBe(true);
    expect(f.lootReinject).toBe(false);
  });
});

describe("formatHarnessMeter", () => {
  it("formats the full line", () => {
    expect(formatHarnessMeter({ turn: 4, contextTokens: 12840, inputTokens: 41200, outputTokens: 3100, costUsd: 0.12345, elapsedMs: 138_000 }))
      .toBe("[harness] turn 4 | context 12840 tokens | total in 41200 out 3100 | $0.1235 | 2.3 min elapsed");
  });

  it("omits cost when unknown", () => {
    const line = formatHarnessMeter({ turn: 1, contextTokens: 0, inputTokens: 0, outputTokens: 0, elapsedMs: 0 });
    expect(line).toBe("[harness] turn 1 | context 0 tokens | total in 0 out 0 | 0.0 min elapsed");
  });
});
