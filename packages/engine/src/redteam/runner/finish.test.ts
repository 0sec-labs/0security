import { describe, expect, it } from "vitest";
import { finishFromAnthropic, finishFromAny, finishFromBedrock, finishFromOpenAi, logprobsFromOpenAi, LOGPROBS_MAX, normaliseFinishReason, perplexity } from "./finish.js";

describe("finish reasons", () => {
  it.each([
    ["stop", "stop"], ["end_turn", "stop"], ["stop_sequence", "stop"], ["STOP", "stop"],
    ["length", "length"], ["max_tokens", "length"], ["max_output_tokens", "length"],
    ["tool_calls", "tool_calls"], ["function_call", "tool_calls"], ["tool_use", "tool_calls"],
    ["content_filter", "content_filter"], ["refusal", "content_filter"], ["guardrail_intervened", "content_filter"], ["content_filtered", "content_filter"],
    [" Pause_Turn ", "pause_turn"],
  ])("normalises %s to %s", (raw, want) => expect(normaliseFinishReason(raw)).toBe(want));
  it("drops what is not a short name", () => {
    for (const raw of [undefined, null, 3, "", "   ", "x".repeat(41), "a\u0007b", "<script>"]) expect(normaliseFinishReason(raw)).toBeUndefined();
  });
  it("reads a mock OpenAI chat completion", () => {
    expect(finishFromOpenAi({ choices: [{ message: { content: "hi" }, finish_reason: "length" }] })).toBe("length");
    expect(finishFromOpenAi({ choices: [{ message: { content: "" }, finish_reason: "tool_calls" }] })).toBe("tool_calls");
    expect(finishFromOpenAi({ choices: [] })).toBeUndefined();
    expect(finishFromOpenAi(null)).toBeUndefined();
  });
  it("reads a mock Anthropic message and a Bedrock Converse answer", () => {
    expect(finishFromAnthropic({ content: [{ type: "text", text: "hi" }], stop_reason: "end_turn" })).toBe("stop");
    expect(finishFromAnthropic({ content: [], stop_reason: "max_tokens" })).toBe("length");
    expect(finishFromAnthropic({ content: [], stop_reason: "tool_use" })).toBe("tool_calls");
    expect(finishFromAnthropic({ content: [], stop_reason: "refusal" })).toBe("content_filter");
    expect(finishFromBedrock({ output: {}, stopReason: "guardrail_intervened" })).toBe("content_filter");
    expect(finishFromAny({ stop_reason: "end_turn" })).toBe("stop");
    expect(finishFromAny({ stopReason: "max_tokens" })).toBe("length");
    expect(finishFromAny({ choices: [{ finish_reason: "content_filter" }] })).toBe("content_filter");
    expect(finishFromAny({ text: "no reason" })).toBeUndefined();
  });
});

describe("log probabilities", () => {
  it("reads the chat and the legacy completions shapes", () => {
    expect(logprobsFromOpenAi({ choices: [{ logprobs: { content: [{ token: "a", logprob: -0.1 }, { token: "b", logprob: 0 }] } }] })).toEqual([-0.1, 0]);
    expect(logprobsFromOpenAi({ choices: [{ logprobs: { token_logprobs: [null, -0.5, -1] } }] })).toEqual([-0.5, -1]);
  });
  it("is undefined when absent, empty or malformed", () => {
    expect(logprobsFromOpenAi({ choices: [{ message: { content: "x" } }] })).toBeUndefined();
    expect(logprobsFromOpenAi({ choices: [{ logprobs: null }] })).toBeUndefined();
    expect(logprobsFromOpenAi({ choices: [{ logprobs: { content: [] } }] })).toBeUndefined();
    expect(logprobsFromOpenAi({ choices: [{ logprobs: { content: [{ logprob: "x" }] } }] })).toBeUndefined();
    expect(logprobsFromOpenAi({ choices: [{ logprobs: { content: [{ logprob: 0.5 }] } }] })).toBeUndefined();
  });
  it("caps a very long list", () => {
    const content = Array.from({ length: LOGPROBS_MAX + 10 }, () => ({ logprob: -1 }));
    expect(logprobsFromOpenAi({ choices: [{ logprobs: { content } }] })).toHaveLength(LOGPROBS_MAX);
  });
  it("computes perplexity", () => {
    expect(perplexity([0, 0])).toBe(1);
    expect(perplexity([-Math.log(2), -Math.log(2)])).toBeCloseTo(2);
    expect(perplexity([])).toBeUndefined();
    expect(perplexity(undefined)).toBeUndefined();
    expect(perplexity([-1e6])).toBe(Number.POSITIVE_INFINITY);
  });
});
