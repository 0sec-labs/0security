import { describe, expect, it } from "vitest";
import { addUsage, costFor, estimateTokens, estimateUsage } from "./usage.js";

describe("token estimate", () => {
  it("counts about four characters per token, rounding up, by code point", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("😀😀😀😀")).toBe(1);
  });

  it("flags an estimated usage and keeps the flag through a sum", () => {
    const estimated = estimateUsage("a".repeat(40), "b".repeat(8));
    expect(estimated).toEqual({ prompt: 10, completion: 2, total: 12, estimated: true });
    expect(addUsage({ prompt: 1, completion: 1, total: 2 }, estimated)).toEqual({ prompt: 11, completion: 3, total: 14, estimated: true });
    expect(addUsage({ prompt: 1, completion: 1, total: 2 }, { prompt: 1, completion: 1, total: 2 })).toEqual({ prompt: 2, completion: 2, total: 4 });
  });

  it("prices an estimate like a reported usage", () => {
    expect(costFor(estimateUsage("a".repeat(4_000_000), ""), "gpt-4o")).toBe(2.5);
  });
});
