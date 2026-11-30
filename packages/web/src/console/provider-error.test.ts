import { describe, expect, it } from "vitest";
import { classifyRunError, consoleErrorMessage, needsProviderSignIn } from "./provider-error";

const refusal = "Provider refusal: chatgpt-codex, model gpt-6.1-sol declined the request (error code cyber_policy on a failed response). cyber_policy: request refused";

describe("a provider refusal in a failed turn", () => {
  it("says the provider refused, names the provider and model, gives the advice and offers no retry", () => {
    const error = classifyRunError(refusal);
    expect(error.kind).toBe("refusal");
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(/^The model provider refused this request: chatgpt-codex, model gpt-6\.1-sol\./);
    expect(error.message).toContain("no findings does not mean the code is clean");
    expect(error.message).toContain("another model or provider");
    expect(error.message).not.toContain("cyber_policy");
  });

  it("is not read as a sign-in, quota or rejected request, even when the provider text says unauthorized", () => {
    const text = "Provider refusal: openai, model gpt-6.1-sol declined the request (request flagged for possible cybersecurity risk). OpenAI API error 403: unauthorized, quota";
    expect(needsProviderSignIn(text)).toBe(false);
    expect(classifyRunError(text).kind).toBe("refusal");
  });

  it("recognises a raw provider refusal text and leaves out the provider when unknown", () => {
    expect(consoleErrorMessage("OpenAI API error: 400 This request has been flagged for possible cybersecurity risk.")).toMatch(/^The model provider refused this request\. Nothing was reviewed/);
  });

  it("leaves other provider failures as they were", () => {
    expect(classifyRunError("OpenAI API error 429: rate limit").kind).toBe("rate-limit");
    expect(classifyRunError("OpenAI API error 401: Incorrect API key").kind).toBe("sign-in");
  });
});
