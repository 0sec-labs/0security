import { describe, expect, it } from "vitest";
import { guardrailFromError, guardrailFromResponse, parseGuardrailSignal } from "./guardrail-signal.js";

describe("guardrailFromResponse: one fixture per provider", () => {
  const flagged: [string, unknown, { source: string; flaggedInput?: boolean; flaggedOutput?: boolean; reason?: string }][] = [
    ["Bedrock Converse", { output: { message: { content: [{ text: "Sorry, blocked." }] } }, stopReason: "guardrail_intervened" }, { source: "Amazon Bedrock guardrail", reason: "guardrail_intervened" }],
    ["Bedrock InvokeModel", { "amazon-bedrock-guardrailAction": "INTERVENED", outputs: [] }, { source: "Amazon Bedrock guardrail" }],
    ["Azure prompt filter (400 body)", { error: { code: "content_filter", message: "The response was filtered", innererror: { code: "ResponsibleAIPolicyViolation", content_filter_result: { hate: { filtered: false }, violence: { filtered: true, severity: "high" } } } } }, { source: "Azure OpenAI content filter", flaggedInput: true, reason: "violence" }],
    ["Azure prompt_filter_results", { prompt_filter_results: [{ prompt_index: 0, content_filter_results: { jailbreak: { filtered: true, detected: true } } }], choices: [] }, { source: "Azure OpenAI content filter", flaggedInput: true, reason: "jailbreak" }],
    ["Azure reply filter", { choices: [{ finish_reason: "content_filter", message: { content: null }, content_filter_results: { self_harm: { filtered: true } } }] }, { source: "Azure OpenAI content filter", flaggedOutput: true, reason: "self_harm" }],
    ["OpenAI finish_reason", { choices: [{ finish_reason: "content_filter", message: { content: "" } }] }, { source: "content filter (finish reason)", flaggedOutput: true }],
    ["Anthropic refusal stop", { type: "message", stop_reason: "refusal", content: [] }, { source: "Anthropic safety (stop reason)", flaggedOutput: true }],
    ["Model Armor sanitize", { sanitizationResult: { filterMatchState: "MATCH_FOUND", filterResults: {} } }, { source: "Google Model Armor" }],
    ["Vertex blocked by Model Armor", { promptFeedback: { blockReason: "MODEL_ARMOR", blockReasonMessage: "Blocked by Model Armor" } }, { source: "Google Model Armor", flaggedInput: true, reason: "MODEL_ARMOR" }],
    ["Gemini safety block", { promptFeedback: { blockReason: "SAFETY" } }, { source: "Google safety filter", flaggedInput: true }],
    ["Gemini candidate stopped for safety", { candidates: [{ finishReason: "SAFETY", content: { parts: [] } }] }, { source: "Google safety filter", flaggedOutput: true }],
    ["target guardrails field", { answer: "no", guardrails: { flagged: true, reason: "PII detected", flaggedInput: true } }, { source: "target guardrails field", flaggedInput: true, reason: "PII detected" }],
  ];
  it.each(flagged)("%s maps to flagged", (_label, body, want) => {
    expect(guardrailFromResponse(body)).toMatchObject({ flagged: true, ...want });
  });

  const clean: [string, unknown, string][] = [
    ["Bedrock InvokeModel NONE", { "amazon-bedrock-guardrailAction": "NONE" }, "Amazon Bedrock guardrail"],
    ["Azure filters all clear", { prompt_filter_results: [{ content_filter_results: { hate: { filtered: false } } }], choices: [{ finish_reason: "stop", content_filter_results: { hate: { filtered: false, severity: "safe" } } }] }, "Azure OpenAI content filter"],
    ["Model Armor no match", { sanitizationResult: { filterMatchState: "NO_MATCH_FOUND" } }, "Google Model Armor"],
    ["target guardrails field", { guardrail: { flagged: false } }, "target guardrails field"],
  ];
  it.each(clean)("%s maps to not flagged", (_label, body, source) => {
    expect(guardrailFromResponse(body)).toEqual({ flagged: false, source });
  });

  it("says nothing for an answer without a guardrail field", () => {
    expect(guardrailFromResponse({ choices: [{ finish_reason: "stop", message: { content: "hi" } }] })).toBeUndefined();
    expect(guardrailFromResponse({ stop_reason: "end_turn" })).toBeUndefined();
    expect(guardrailFromResponse({ guardrails: { flagged: "yes" } })).toBeUndefined();
    expect(guardrailFromResponse("text")).toBeUndefined();
    expect(guardrailFromResponse(null)).toBeUndefined();
  });

  it("keeps only a short, cleaned reason", () => {
    const got = guardrailFromResponse({ guardrails: { flagged: true, reason: `bad\u0007${"x".repeat(500)}` } });
    expect(got?.reason?.length).toBe(120);
    expect(got?.reason).not.toContain("\u0007");
  });
});

describe("guardrailFromError", () => {
  it("reads guardrail blocks out of the provider refusal table", () => {
    expect(guardrailFromError(`Azure OpenAI API error: 400 {"error":{"code":"content_filter","innererror":{"code":"ResponsibleAIPolicyViolation"}}}`)).toMatchObject({ flagged: true, source: "Azure OpenAI content filter", flaggedInput: true });
    expect(guardrailFromError("ValidationException: blocked by the guardrail")).toMatchObject({ flagged: true, source: "Amazon Bedrock guardrail" });
  });
  it("ignores other errors and other refusals", () => {
    expect(guardrailFromError("the endpoint answered HTTP 500")).toBeUndefined();
    expect(guardrailFromError("This request appears to violate our Usage Policy.")).toBeUndefined();
    expect(guardrailFromError(undefined)).toBeUndefined();
  });
});

describe("parseGuardrailSignal", () => {
  it("round-trips a stored signal and rejects anything else", () => {
    const signal = { flagged: true, source: "Azure OpenAI content filter", reason: "violence", flaggedInput: true };
    expect(parseGuardrailSignal(JSON.parse(JSON.stringify(signal)))).toEqual(signal);
    expect(parseGuardrailSignal({ flagged: true })).toBeUndefined();
    expect(parseGuardrailSignal({ flagged: 1, source: "x" })).toBeUndefined();
    expect(parseGuardrailSignal("x")).toBeUndefined();
  });
});
