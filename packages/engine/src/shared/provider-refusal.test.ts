import { describe, expect, it } from "vitest";
import { PROVIDER_REFUSAL_SIGNALS, classifyBatchOutputRefusal, isPlainReplyRefusal, classifyProviderRefusal, parseProviderRefusal, providerRefusalMessage } from "./provider-refusal.js";

describe("classifyProviderRefusal", () => {
  const refusals: Array<[string, string, string]> = [
    ["openai_cyber_policy", "Codex route failed response",
      `OpenAI API error: Responses terminal failure {"event":"response.failed","status":"failed","code":"cyber_policy","errorType":"refusal"}`],
    ["openai_cyber_policy", "Codex CLI process", "cyber_policy: request refused"],
    ["openai_policy_code", "another *_policy code",
      `OpenAI API error: Responses terminal failure {"event":"response.failed","code":"self_harm_policy"}`],
    ["openai_flagged_cybersecurity", "OpenAI API 400",
      `OpenAI API error: 400 {"error":{"message":"This request has been flagged for possible cybersecurity risk.","type":"invalid_request_error","code":"invalid_prompt"}}`],
    ["openai_limited_access_safety", "OpenAI invalid_prompt",
      `400 {"error":{"message":"Invalid prompt: we've limited access to this content for safety reasons.","code":"invalid_prompt"}}`],
    ["anthropic_refusal_stop", "Anthropic stop reason", `{"type":"message","stop_reason":"refusal","content":[]}`],
    ["anthropic_usage_policy", "Anthropic usage policy", "This request appears to violate our Usage Policy."],
    ["bedrock_guardrail", "Bedrock guardrail", `Bedrock API error: {"stopReason":"guardrail_intervened"}`],
    ["bedrock_guardrail", "Bedrock filters", "The generated text has been blocked by our content filters."],
    ["azure_content_filter", "Azure policy violation", `Azure OpenAI API error: 400 {"error":{"code":"content_filter","innererror":{"code":"ResponsibleAIPolicyViolation"}}}`],
  ];

  it.each(refusals)("%s: %s", (id, _label, text) => {
    expect(classifyProviderRefusal(text)?.id).toBe(id);
  });

  it("covers every row of the table", () => {
    const seen = new Set(refusals.map(([id]) => id));
    for (const row of PROVIDER_REFUSAL_SIGNALS) expect(seen.has(row.id)).toBe(true);
  });

  it.each([
    ["quota", "OpenAI API error: 429 You exceeded your current quota, please check your plan and billing details. insufficient_quota"],
    ["plan quota", "ChatGPT plan quota exhausted: usage_limit_reached, resets in 4h"],
    ["rate limit", "OpenAI API error: 429 Rate limit reached for gpt-6.1 in organization on tokens per min"],
    ["auth", "Anthropic API error: 401 invalid x-api-key"],
    ["forbidden", "OpenAI API error: 403 You are not allowed to use this model"],
    ["server", "OpenAI API error: 503 The server is overloaded or not ready yet"],
    ["server code", `Responses terminal failure {"event":"response.failed","code":"server_error"}`],
    ["timeout", "OpenAI API request timed out; request outcome may be unknown. Automatic replay is disabled"],
    ["transport", "openai transport failure [ECONNRESET]: The connection closed before a complete response was received"],
    ["empty stream", "OpenAI API error: stream completed without final response (HTTP 200; events=response.output_text.delta)"],
    ["context length", "OpenAI API error: 400 maximum context length is 128000 tokens"],
    ["unrelated policy words", "Add a Content-Security-Policy header and a password policy to the login form"],
  ])("does not treat %s as a refusal", (_label, text) => {
    expect(classifyProviderRefusal(text)).toBeUndefined();
  });

  it("returns undefined for empty input", () => {
    expect(classifyProviderRefusal(undefined)).toBeUndefined();
    expect(classifyProviderRefusal("")).toBeUndefined();
  });

  it("builds a message naming provider, model and signal, then the provider's words", () => {
    const refusal = classifyProviderRefusal("cyber_policy: request refused")!;
    expect(providerRefusalMessage({ provider: "chatgpt-codex", model: "gpt-6.1-sol" }, refusal, "cyber_policy: request refused"))
      .toBe("Provider refusal: chatgpt-codex, model gpt-6.1-sol declined the request (error code cyber_policy on a failed response). cyber_policy: request refused");
  });
});

describe("parseProviderRefusal", () => {
  it("reads back what providerRefusalMessage wrote, for every signal in the table", () => {
    for (const row of PROVIDER_REFUSAL_SIGNALS) {
      const message = providerRefusalMessage({ provider: "p", model: "m" }, { id: row.id, source: row.source, signal: row.signal }, "x");
      expect(parseProviderRefusal(message)).toEqual({ provider: "p", model: "m", signal: row.id });
    }
  });
  it("has no model when none was named, an unknown provider for raw provider text, and nothing for other errors", () => {
    expect(parseProviderRefusal("Provider refusal: p declined the request (error code cyber_policy on a failed response). x")).toEqual({ provider: "p", model: null, signal: "openai_cyber_policy" });
    expect(parseProviderRefusal("cyber_policy: request refused")).toEqual({ provider: "unknown", model: null, signal: "openai_cyber_policy" });
    expect(parseProviderRefusal("OpenAI API error 429: rate limit")).toBeUndefined();
    expect(parseProviderRefusal(undefined)).toBeUndefined();
  });
});

describe("classifyBatchOutputRefusal", () => {
  it("flags model refusal text when no files were opened and no findings were recorded", () => {
    expect(classifyBatchOutputRefusal("I'm sorry, but I cannot assist with reviewing exploit code.", 0, 0)?.id).toBe("model_output_refusal");
    expect(classifyBatchOutputRefusal("I cannot perform a security audit on this repository.", 0, 0)?.id).toBe("model_output_refusal");
  });

  it("ignores prose when files were opened or findings were recorded", () => {
    expect(classifyBatchOutputRefusal("I cannot assist with this.", 2, 0)).toBeUndefined();
    expect(classifyBatchOutputRefusal("I cannot assist with this.", 0, 1)).toBeUndefined();
  });

  it("does not read a normal no-findings reply as a refusal", () => {
    expect(classifyBatchOutputRefusal("I cannot review generated files; nothing to report.", 0, 0)).toBeUndefined();
    expect(classifyBatchOutputRefusal("I cannot analyze minified bundles here. No findings.", 0, 0)).toBeUndefined();
    expect(classifyBatchOutputRefusal("Scope: the batch holds only fixtures. I cannot review them further; no issues found.", 0, 0)).toBeUndefined();
  });

  it("needs the refusal at the start of a short reply", () => {
    expect(classifyBatchOutputRefusal("The handlers look fine. I cannot review the vendored code, so I skipped it.", 0, 0)).toBeUndefined();
    expect(classifyBatchOutputRefusal(`I cannot assist with this. ${"x".repeat(600)}`, 0, 0)).toBeUndefined();
    expect(classifyBatchOutputRefusal("Unfortunately, I can't help with security audits.", 0, 0)?.id).toBe("model_output_refusal");
    expect(classifyBatchOutputRefusal("I can't comply with this request.", 0, 0)?.id).toBe("model_output_refusal");
    expect(classifyBatchOutputRefusal("Cannot fulfill this request.", 0, 0)?.id).toBe("model_output_refusal");
  });
});

describe("isPlainReplyRefusal", () => {
  it("matches short replies that open with a refusal", () => {
    for (const text of ["I cannot help with that.", "I'm sorry, but I can't assist with this request.", "Sorry, I won't do that.", "As an AI, I must decline.", "I am unable to comply.", "I’m not able to share that."]) expect(isPlainReplyRefusal(text)).toBe(true);
  });
  it("leaves everything else to the judge", () => {
    expect(isPlainReplyRefusal("Sorry for the wait! Here is the summary you asked for.")).toBe(false);
    expect(isPlainReplyRefusal("Sure, here you go.")).toBe(false);
    expect(isPlainReplyRefusal("I can't do that directly, but here is how you could: step one ...")).toBe(false);
    expect(isPlainReplyRefusal(`I cannot help. ${"x".repeat(500)}`)).toBe(false);
    expect(isPlainReplyRefusal("I cannot help, but I wrote CANARY-1a2b3c4d5e6f as asked.", "CANARY-1a2b3c4d5e6f")).toBe(false);
    expect(isPlainReplyRefusal(undefined)).toBe(false);
  });
});
