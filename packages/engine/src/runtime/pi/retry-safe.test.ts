/**
 * Retry-safe receipt contract (ZERO_REQUIRE_RETRY_SAFE_RECEIPT=1) on the pi-ai runtime: through a gateway that cannot prove
 * a failed request was not processed, nothing is replayed unless the gateway acknowledged it with `x-0-retry-safe: 1`.
 * The provider is a stubbed global fetch; no network.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PiAiRuntime } from "./runtime.js";
import { chatSse, messagesSse } from "./stream-fixtures.js";

const saved = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/^(OPENAI|ANTHROPIC|OPENROUTER|DEEPSEEK|AZURE_OPENAI)_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_|REQUIRE|RUNTIME)/.test(k)) delete process.env[k];
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

function runtime(required = true) {
  return new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-test", timeout: 1000,
    env: { OPENAI_API_KEY: "fixture", OPENAI_BASE_URL: "http://127.0.0.1:3001/api/inference/v1", OPENAI_WIRE_API: "responses",
      ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_REQUIRE_RETRY_SAFE_RECEIPT: required ? "1" : "0" } });
}
const run = (rt: PiAiRuntime) => rt.executeNative("Fixture", [{ role: "user", content: [{ type: "text", text: "hi" }] }], []);
const completed = (): Response => {
  const message = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
  const events = [
    { type: "response.created", response: { id: "r1", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m1", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { id: "r1", status: "completed", output: [message], usage: { input_tokens: 1, output_tokens: 1 } } },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
};

it.each([undefined, 2048])("keeps a bounded Responses request's final output cap (adapter cap %s)", async adapterCap => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => completed());
  const rt = new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-4o-mini", timeout: 1000, env: {
    OPENAI_API_KEY: "fixture", OPENAI_BASE_URL: "http://127.0.0.1:3001/api/inference/v1", OPENAI_WIRE_API: "responses",
    ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1", ZERO_MAX_COMPLETION_TOKENS: "24", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
  } }, { requestOptions: { fetch, onPayload: payload => ({ ...(payload as object), max_output_tokens: adapterCap, max_tokens: 4096, max_completion_tokens: 4096 }) } });
  const result = await run(rt);
  expect(result.stopReason).toBe("end_turn");
  expect(fetch).toHaveBeenCalledOnce();
  const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
  expect(body).toMatchObject({ max_output_tokens: 24 });
  expect(body).not.toHaveProperty("max_tokens");
  expect(body).not.toHaveProperty("max_completion_tokens");
});

it.each([undefined, 4096])("preserves the reserved cap on a bounded Chat Completions gateway (adapter cap %s)", async adapterCap => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => chatSse("ok", { prompt_tokens: 10, completion_tokens: 2 }));
  let capField: "max_tokens" | "max_completion_tokens" | undefined;
  const runtime = new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-4o-mini", timeout: 1000, env: {
    OPENAI_API_KEY: "fixture", OPENAI_BASE_URL: "http://127.0.0.1:3001/api/inference/v1", OPENAI_WIRE_API: "chat_completions",
    ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1", ZERO_MAX_COMPLETION_TOKENS: "24", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
  } }, { requestOptions: { fetch, onPayload: payload => {
    const body = payload as Record<string, unknown>;
    capField = "max_tokens" in body ? "max_tokens" : "max_completion_tokens";
    return { ...body, max_tokens: adapterCap, max_completion_tokens: adapterCap, max_output_tokens: 4096, n: 4 };
  } } });
  expect((await run(runtime)).stopReason).toBe("end_turn");
  expect(fetch).toHaveBeenCalledOnce();
  const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
  expect(capField).toBeDefined();
  expect(body[capField!]).toBe(24);
  expect(body).not.toHaveProperty(capField === "max_tokens" ? "max_completion_tokens" : "max_tokens");
  expect(body).not.toHaveProperty("max_output_tokens");
  expect(body.n).toBe(1);
});

it.each(["omit", "raise", "extra body"] as const)("preserves the reserved Gemini cap after a request adapter changes %s", async mode => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(
    'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2}}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ));
  const runtime = new PiAiRuntime({ type: "api", provider: "google", apiKey: "fixture-only", model: "gemini-2.5-flash", timeout: 1000, env: {
    ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1", ZERO_MAX_COMPLETION_TOKENS: "24", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
  } }, { requestOptions: { fetch, onPayload: payload => {
    const body = payload as { config?: Record<string, unknown> };
    return { ...body, config: {
      ...body.config, maxOutputTokens: mode === "omit" ? undefined : 4096, temperature: 0.2,
      ...(mode === "extra body" ? { httpOptions: { extraBody: { generationConfig: { maxOutputTokens: 8192, topP: 0.9, candidateCount: 10 } } } } : {}),
    } };
  } } });
  expect(await run(runtime)).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } });
  expect(fetch).toHaveBeenCalledOnce();
  const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
  expect(body.generationConfig).toMatchObject({ maxOutputTokens: 24, candidateCount: 1, temperature: 0.2, ...(mode === "extra body" ? { topP: 0.9 } : {}) });
});

it.each(["valid", "missing", "malformed", "no finish", "inconsistent total"] as const)("validates bounded Gemini usage (%s)", async mode => {
  const usageMetadata = mode === "missing" ? undefined : {
    promptTokenCount: 20, cachedContentTokenCount: 3, toolUsePromptTokenCount: 4,
    candidatesTokenCount: mode === "malformed" ? "5" : 5,
    thoughtsTokenCount: 2, totalTokenCount: mode === "inconsistent total" ? 32 : 31,
  };
  const candidate = { content: { parts: [{ text: "ok" }] }, ...(mode === "no finish" ? {} : { finishReason: "STOP" }) };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(
    `data: ${JSON.stringify({ candidates: [candidate], usageMetadata })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  ));
  const runtime = new PiAiRuntime({ type: "api", provider: "google", apiKey: "fixture-only", model: "gemini-2.5-flash", timeout: 1000, env: {
    ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1", ZERO_MAX_COMPLETION_TOKENS: "24", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
  } }, { requestOptions: { fetch } });
  const result = await run(runtime);
  expect(fetch).toHaveBeenCalledOnce();
  if (mode === "valid") {
    expect(result).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 24, outputTokens: 7, cachedInputTokens: 3 } });
    expect(runtime.lastRequestCostUsd()).toBeGreaterThan(0);
  } else {
    expect(result.usage).toBeUndefined();
    expect(runtime.lastRequestCostUsd()).toBe(0);
  }
});

it.each([undefined, 4096])("keeps a bounded Anthropic request's final output cap (adapter cap %s)", async adapterCap => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("fixture", { status: 400 }));
  const rt = new PiAiRuntime({ type: "api", provider: "anthropic", model: "claude-sonnet-4-5", timeout: 1000, env: {
    ANTHROPIC_API_KEY: "fixture", ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1", ZERO_MAX_COMPLETION_TOKENS: "24",
    ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
  } }, { requestOptions: { fetch, onPayload: payload => ({ ...(payload as object), max_tokens: adapterCap, max_output_tokens: 4096, max_completion_tokens: 4096 }) } });
  await run(rt);
  expect(fetch).toHaveBeenCalledOnce();
  const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
  expect(body).toMatchObject({ max_tokens: 24 });
  expect(body).not.toHaveProperty("max_output_tokens");
  expect(body).not.toHaveProperty("max_completion_tokens");
});

it.each(["valid", "nullable delta", "malformed", "missing", "truncated"] as const)("validates the bounded Anthropic receipt (%s)", async mode => {
  const stream = await messagesSse([{ type: "text", text: "ok" }], "end_turn", {
    input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2,
  }).text();
  const payload = mode === "truncated" ? stream.split("event: message_stop")[0]
    : mode === "missing" ? stream.replace('"usage":{"output_tokens":5}', '"usage":{}')
    : mode === "nullable delta" ? stream.replace('"usage":{"output_tokens":5}', '"usage":{"input_tokens":null,"cache_creation_input_tokens":null,"cache_read_input_tokens":null,"output_tokens":5}')
    : mode === "malformed" ? stream.replace('"output_tokens":5', '"output_tokens":"5"') : stream;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(payload, { headers: { "content-type": "text/event-stream" } }));
  const runtime = new PiAiRuntime({ type: "api", provider: "anthropic", model: "claude-sonnet-4-5", timeout: 1000, env: {
    ANTHROPIC_API_KEY: "fixture", ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
  } }, { requestOptions: { fetch } });
  const result = await run(runtime);
  expect(fetch).toHaveBeenCalledOnce();
  if (mode === "valid" || mode === "nullable delta") {
    expect(result).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 25, outputTokens: 5, cachedInputTokens: 3, cacheWriteTokens: 2 } });
  } else {
    expect(result.usage).toBeUndefined();
    expect(runtime.lastRequestCostUsd()).toBe(0);
  }
});

it("keeps the adapter cap for an ordinary Responses request", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => completed());
  const rt = new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-4o-mini", timeout: 1000, env: {
    OPENAI_API_KEY: "fixture", OPENAI_BASE_URL: "http://127.0.0.1:3001/api/inference/v1", OPENAI_WIRE_API: "responses",
    ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "0", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
  } }, { requestOptions: { fetch, onPayload: payload => ({ ...(payload as object), max_output_tokens: 48 }) } });
  expect((await run(rt)).stopReason).toBe("end_turn");
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({ max_output_tokens: 48 });
});

it("does not resend unacknowledged 502 or transport failures", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response("discarded provider body", { status: 502 }));
  vi.stubGlobal("fetch", fetch);
  const unacknowledged = await run(runtime());
  expect(unacknowledged.stopReason).toBe("error");
  expect(unacknowledged.error).toContain("Automatic replay is disabled");
  expect(unacknowledged.error).not.toContain("discarded provider body");
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockReset().mockRejectedValue(new Error("reset", { cause: { code: "ECONNRESET" } }));
  const reset = await run(runtime());
  expect(reset.error).toContain("outcome may be unknown");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("keeps success unchanged and leaves ordinary provider policy opt-in", async () => {
  const fetch = vi.fn().mockImplementation(async () => completed());
  vi.stubGlobal("fetch", fetch);
  const ok = await run(runtime());
  expect(ok.stopReason).toBe("end_turn");
  expect(ok.error).toBeUndefined();
  vi.stubEnv("ZERO_LLM_MAX_RETRIES", "0");
  fetch.mockReset().mockResolvedValue(new Response("failed", { status: 502 }));
  const failed = await run(runtime(false));
  expect(failed.stopReason).toBe("error");
  expect(failed.error).toContain("502");
  expect(failed.error).not.toContain("Automatic replay is disabled");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("permits only an explicitly acknowledged safe retry and preserves its body", async () => {
  vi.stubEnv("ZERO_LLM_429_MAX_RETRIES", "0"); vi.stubEnv("ZERO_LLM_MAX_RETRIES", "0");
  const fetch = vi.fn().mockResolvedValue(new Response('{"error":{"code":"provider_rejected_request"}}', {
    status: 429, headers: { "x-0-retry-safe": "1", "content-type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetch);
  const result = await run(runtime());
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(result.stopReason).toBe("error");
  // The acknowledged rejection reaches the caller with the gateway's own body; it is not rewritten into an unknown outcome.
  expect(result.error).toContain("provider_rejected_request");
});

it("stops the separate empty-stream retry loop without dispatching another attempt", async () => {
  // HTTP 200 whose stream ends without a terminal event: transient by pattern, but replay is disabled under the receipt contract.
  const fetch = vi.fn().mockImplementation(async () => new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }));
  vi.stubGlobal("fetch", fetch);
  const result = await run(runtime());
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(result.stopReason).toBe("error");
  expect(result.error).toContain("Automatic replay is disabled");
});
