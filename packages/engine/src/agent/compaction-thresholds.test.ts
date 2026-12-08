import { afterEach, describe, expect, it } from "vitest";
import { features } from "../config/features.js";

import {
  resolveCompactionThresholds,
  DEFAULT_COMPACTION_THRESHOLD,
  DEFAULT_COMPACTION_REGROW,
} from "./native-loop.js";
import { shouldCompactByTokens } from "./native-loop/compaction.js";

describe("resolveCompactionThresholds", () => {
  it("defaults when the env is unset", () => {
    expect(resolveCompactionThresholds({})).toEqual({
      threshold: DEFAULT_COMPACTION_THRESHOLD,
      regrow: DEFAULT_COMPACTION_REGROW,
    });
  });

  it("honors valid env overrides", () => {
    expect(
      resolveCompactionThresholds({
        "ZERO_COMPACTION_THRESHOLD": "120000",
        "ZERO_COMPACTION_REGROW": "40000",
      }),
    ).toEqual({ threshold: 120000, regrow: 40000 });
  });

  it("falls back on malformed or too-small values", () => {
    expect(resolveCompactionThresholds({ "ZERO_COMPACTION_THRESHOLD": "not-a-number" }).threshold).toBe(
      DEFAULT_COMPACTION_THRESHOLD,
    );
    // below the floor → default
    expect(resolveCompactionThresholds({ "ZERO_COMPACTION_THRESHOLD": "10" }).threshold).toBe(
      DEFAULT_COMPACTION_THRESHOLD,
    );
    expect(resolveCompactionThresholds({ "ZERO_COMPACTION_REGROW": "-5" }).regrow).toBe(
      DEFAULT_COMPACTION_REGROW,
    );
  });

  it("floors fractional values", () => {
    expect(resolveCompactionThresholds({ "ZERO_COMPACTION_THRESHOLD": "90000.9" }).threshold).toBe(90000);
  });
});

describe("shouldCompactByTokens (gates on the last call, not the cumulative sum)", () => {
  const base = { tokensAtLastCompaction: 0, messageCount: 40, threshold: 77_000, regrow: 30_000 };

  it("does not fire when the live context is small, however many calls were made", () => {
    // 50 turns of ~5k prompts sum to 250k cumulative; the context itself is 5k.
    expect(shouldCompactByTokens({ ...base, lastInputTokens: 5_000 })).toBe(false);
  });

  it("fires when the last prompt exceeds the threshold", () => {
    expect(shouldCompactByTokens({ ...base, lastInputTokens: 90_000 })).toBe(true);
  });

  it("respects the regrow margin and the message-count floor", () => {
    expect(shouldCompactByTokens({ ...base, lastInputTokens: 90_000, tokensAtLastCompaction: 80_000 })).toBe(false);
    expect(shouldCompactByTokens({ ...base, lastInputTokens: 90_000, messageCount: 15 })).toBe(false);
  });

  it("does not fire right after a compaction reset (lastInputTokens 0)", () => {
    expect(shouldCompactByTokens({ ...base, lastInputTokens: 0 })).toBe(false);
  });
});

describe("proactive threshold compaction flag", () => {
  const KEY = "ZERO_FEATURE_CONTEXT_COMPACTION";
  const saved = process.env[KEY];
  afterEach(() => {
    if (saved === undefined) delete process.env[KEY]; else process.env[KEY] = saved;
  });

  it("is opt-in: off by default, on with ZERO_FEATURE_CONTEXT_COMPACTION=1", () => {
    delete process.env[KEY];
    expect(features.contextCompaction).toBe(false);
    process.env[KEY] = "1";
    expect(features.contextCompaction).toBe(true);
  });
});
