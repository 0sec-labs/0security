import { describe, expect, it } from "vitest";
import { classifyVerifyClarity } from "./verify-clarity.js";
import type { ParsedVerdict } from "@0/engine/shared";

const base = (extra: Partial<ParsedVerdict> = {}): ParsedVerdict => ({
  finding: "f1",
  verdict: "true-positive",
  reasoning: "src/a.ts:1 does the thing.",
  confidence: "high",
  claimMatchesCode: true,
  ...extra,
});

describe("classifyVerifyClarity", () => {
  it("marks a high-confidence non-uncertain verdict with no claim mismatch as clear", () => {
    expect(classifyVerifyClarity(base())).toEqual({ clarity: "clear", parsed: base() });
    expect(classifyVerifyClarity(base({ claimMatchesCode: undefined, confidence: "high" })).clarity).toBe("clear");
  });

  it("names each unclear reason", () => {
    expect(classifyVerifyClarity(undefined)).toEqual({ clarity: "unclear", reason: "missing-verdict" });
    expect(classifyVerifyClarity(base({ verdict: "uncertain" }))).toMatchObject({ clarity: "unclear", reason: "uncertain-verdict" });
    expect(classifyVerifyClarity(base({ confidence: "medium" }))).toMatchObject({ clarity: "unclear", reason: "confidence-not-high" });
    expect(classifyVerifyClarity(base({ confidence: undefined }))).toMatchObject({ clarity: "unclear", reason: "confidence-not-high" });
    expect(classifyVerifyClarity(base({ claimMatchesCode: false }))).toMatchObject({ clarity: "unclear", reason: "claim-does-not-match" });
  });
});
