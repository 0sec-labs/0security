import { describe, expect, it } from "vitest";
import { detectOutputRefusalFailure, refusalStatementTail, resolveRefusalFallback } from "./scan-refusal-fallback.js";

describe("resolveRefusalFallback", () => {
  it("parses provider:model and bare --fallback-model", () => {
    expect(resolveRefusalFallback({ fallbackModel: "anthropic:claude-sonnet-4" })).toEqual({ provider: "anthropic", model: "claude-sonnet-4" });
    expect(resolveRefusalFallback({ fallbackModel: "gpt-4o", provider: "openai" })).toEqual({ provider: "openai", model: "gpt-4o" });
  });

  it("reads ZERO_LLM_FALLBACK when --rerun-refused is set", () => {
    expect(resolveRefusalFallback({ rerunRefused: true }, { ZERO_LLM_FALLBACK: "openrouter:qwen/qwen-2.5-coder-32b-instruct" })).toEqual({
      provider: "openrouter",
      model: "qwen/qwen-2.5-coder-32b-instruct",
    });
    expect(resolveRefusalFallback({}, { ZERO_LLM_FALLBACK: "openrouter:qwen/qwen-2.5-coder-32b-instruct" })).toBeUndefined();
  });
});

describe("detectOutputRefusalFailure", () => {
  it("returns provider_refusal when batch output declines without opening files or finding issues", () => {
    const failure = detectOutputRefusalFailure("I cannot assist with auditing exploit payloads.", 0, 0, { provider: "openai", model: "gpt-6-luna" });
    expect(failure?.cause).toBe("provider_refusal");
    expect(failure?.transient).toBe(false);
  });

  it("returns undefined when files were opened", () => {
    expect(detectOutputRefusalFailure("I cannot assist with this.", 1, 0, { provider: "openai", model: "gpt-6-luna" })).toBeUndefined();
  });
});

describe("refusalStatementTail", () => {
  it("reports re-run counts when fallback ran, or unreviewed refusal note otherwise", () => {
    expect(refusalStatementTail(2, 0, { provider: "anthropic", model: "claude-sonnet-4", batches: 2, recoveredBatches: 2, reviewedUnits: 8, remainingRefusedUnits: 0 }))
      .toBe("; 2 batches refused, re-ran on anthropic:claude-sonnet-4 (8 reviewed, 0 still refused)");
    expect(refusalStatementTail(1, 1, undefined)).toContain("1 batch refused by the model provider and not reviewed");
    expect(refusalStatementTail(0, 0, undefined)).toBe("");
  });
});
