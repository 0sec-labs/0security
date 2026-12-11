import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiAiRuntime } from "./pi/runtime.js";
import { __resetFallbackChainForTests } from "./providers/fallback.js";
import { chatText, responsesReply as wireResponsesReply } from "./pi/wire-fixtures.js";
import { messagesSse, responsesSse } from "./pi/stream-fixtures.js";
import type { NativeMessage, RuntimeConfig } from "./types.js";

const providers = [
  { provider: "openai", prefix: "OPENAI", model: "gpt-4.1", base: "https://api.openai.com/v1" },
  { provider: "openrouter", prefix: "OPENROUTER", model: "openrouter/fixture", base: "https://openrouter.ai/api/v1" },
  { provider: "xai", prefix: "XAI", model: "grok-4", base: "https://api.x.ai/v1" },
  { provider: "azure", prefix: "AZURE_OPENAI", model: "DeepSeek-V4-Pro", base: "https://azure.example.test/openai/v1" },
] as const;

const piResponses = (output: Parameters<typeof wireResponsesReply>[0], usage = { input_tokens: 7, output_tokens: 3 }): Response =>
  wireResponsesReply(output, usage)({ url: "", method: "POST", headers: new Headers(), body: undefined }) as Response;
function responsesReply(): Response {
  return piResponses({ call: { id: "call_fixture", name: "inspect", args: { path: "README.md" } } });
}

/** The reply a chat-completions request gets: the SSE stream pi asks for, or JSON on the hosts that keep the non-streaming wire (azure). */
function chatReply(init?: RequestInit): Response {
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : { stream: true };
  return chatText("chat answer", { prompt_tokens: 2, completion_tokens: 1 })({ url: "", method: "POST", headers: new Headers(), body }) as Response;
}

const messages: NativeMessage[] = [{ role: "user", content: [{ type: "text", text: "Inspect README.md" }] }];
async function request(config: Partial<RuntimeConfig> = {}) {
  const runtime = new PiAiRuntime({ type: "api", timeout: 1000, ...config });
  return runtime.executeNative("Inspect the workspace.", structuredClone(messages), [
    { name: "inspect", description: "Inspect a path", input_schema: { type: "object", properties: { path: { type: "string" } } } },
  ]);
}

function expectToolResult(result: Awaited<ReturnType<typeof request>>) {
  expect(result.error).toBeUndefined();
  expect(result.stopReason).toBe("tool_use");
  expect(result.content).toEqual([{ type: "tool_use", id: "call_fixture|fc_1", name: "inspect", input: { path: "README.md" } }]);
  expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 });
}

describe("provider Responses selection", () => {
  let originalEnv: NodeJS.ProcessEnv;
  let home: string;
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    originalEnv = { ...process.env };
    home = mkdtempSync(join(tmpdir(), "0-responses-provider-"));
    // This suite asserts single-request WIRE shaping (usage retention, tool
    // non-promotion, terminal-event handling). The transient empty-stream retry
    // added in executeNative would otherwise re-issue the "response stream
    // failed" / truncated-stream fixtures 3x, firing onUsage repeatedly and
    // breaking toHaveBeenCalledOnce. Pin one attempt here; the retry loop itself
    // is covered by pi/stream-retry.test.ts.
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, { HOME: home, "ZERO_SUPPRESS_PROVIDER_STARTUP_LOG": "1", "ZERO_LLM_STREAM_MAX_ATTEMPTS": "1", "ZERO_LLM_SHARED_DISPATCHER": "1" });
    __resetFallbackChainForTests();
    // Every request is intercepted; no operator credentials or external network.
    fetchMock = vi.fn<typeof fetch>(async () => { throw new Error("Unexpected network request"); });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    __resetFallbackChainForTests();
    rmSync(home, { recursive: true, force: true });
  });

  it.each(providers)("honors $prefix selection for explicit, model-routed and credential-routed requests", async ({ provider, prefix, model, base }) => {
    process.env[`${prefix}_API_KEY`] = "fixture-key";
    process.env[`${prefix}_WIRE_API`] = "responses";
    if (provider === "azure") {
      process.env.AZURE_OPENAI_BASE_URL = base;
      process.env.AZURE_OPENAI_MODEL = model;
    }
    fetchMock.mockImplementation(async () => responsesReply());

    for (const config of [{ provider, model }, { model }, {}]) {
      expectToolResult(await request(config));
    }
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(Array(3).fill(`${base}/responses`));
  });

  it.each([
    { apiKey: "sk-fixture", variable: "OPENAI_WIRE_API", base: "https://api.openai.com/v1" },
    { apiKey: "sk-or-fixture", variable: "OPENROUTER_WIRE_API", base: "https://openrouter.ai/api/v1" },
  ])("honors $variable with an explicit config API key", async ({ apiKey, variable, base }) => {
    process.env[variable] = "responses";
    fetchMock.mockImplementation(async () => responsesReply());
    expectToolResult(await request({ apiKey }));
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${base}/responses`);
  });

  it.each(providers)("rejects an unsupported $prefix wire before dispatch", async ({ provider, prefix, model, base }) => {
    process.env[`${prefix}_API_KEY`] = "fixture-key";
    process.env[`${prefix}_WIRE_API`] = "anthropic_messages";
    if (provider === "azure") process.env.AZURE_OPENAI_BASE_URL = base;
    const result = await request({ provider, model });
    expect(result.stopReason).toBe("error");
    expect(result.error).toMatch(/WIRE_API must be/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("preserves custom gateway chat behavior and the OpenRouter Qwen chat route", async () => {
    fetchMock.mockImplementation(async (_url, init) => chatReply(init));
    const configs: Partial<RuntimeConfig>[] = [
      { provider: "openai", model: "custom-model", env: { OPENAI_API_KEY: "fixture", OPENAI_BASE_URL: "https://custom.example.test/compat/v1" } },
      { provider: "xai", model: "custom-model", env: { XAI_API_KEY: "fixture", XAI_BASE_URL: "https://custom.example.test/xai/v1" } },
      { provider: "openrouter", model: "qwen/qwen3-coder", env: { OPENROUTER_API_KEY: "fixture" } },
    ];
    for (const config of configs) {
      const result = await request(config);
      expect(result.error).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: "chat answer" }]);
    }
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://custom.example.test/compat/v1/chat/completions",
      "https://custom.example.test/xai/v1/chat/completions",
      "https://openrouter.ai/api/v1/chat/completions",
    ]);
  });

  it("retains a custom endpoint when its operator explicitly selects Responses", async () => {
    fetchMock.mockImplementation(async () => responsesReply());
    expectToolResult(await request({
      provider: "openai", model: "custom-model",
      env: { OPENAI_API_KEY: "fixture", OPENAI_BASE_URL: "https://custom.example.test/prefix/v1", OPENAI_WIRE_API: "responses" },
    }));
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://custom.example.test/prefix/v1/responses");
  });

  it("preserves Azure config wire inheritance and an explicit chat override", async () => {
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "config.toml"), '[model_providers.azure]\nbase_url = "https://azure.example.test/openai/v1"\nwire_api = "responses"\n');
    process.env.AZURE_OPENAI_API_KEY = "fixture";
    process.env.AZURE_OPENAI_MODEL = "fixture-deployment";
    fetchMock.mockImplementation(async () => responsesReply());
    expectToolResult(await request());
    process.env.AZURE_OPENAI_WIRE_API = "chat_completions";
    fetchMock.mockImplementation(async (_url, init) => chatReply(init));
    expect((await request()).content).toEqual([{ type: "text", text: "chat answer" }]);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://azure.example.test/openai/v1/responses",
      "https://azure.example.test/openai/v1/chat/completions",
    ]);
  });

  it("keeps the captured Responses wire and credentials across failover", async () => {
    Object.assign(process.env, {
      OPENAI_API_KEY: "fixture-primary", OPENROUTER_API_KEY: "fixture-fallback",
      OPENAI_WIRE_API: "chat_completions", OPENROUTER_WIRE_API: "responses",
      "ZERO_LLM_FALLBACK": "openrouter:openai/gpt-4.1", "ZERO_LLM_429_MAX_RETRIES": "0",
    });
    fetchMock.mockImplementation(async (url) => String(url).endsWith("/chat/completions")
      ? Response.json({ error: { message: "rate limited" } }, { status: 429 })
      : responsesReply());
    const runtime = new PiAiRuntime({ type: "api", timeout: 1000, provider: "openai", model: "gpt-4.1" });
    process.env.OPENROUTER_WIRE_API = "chat_completions";
    process.env.OPENROUTER_API_KEY = "changed-after-construction";
    expectToolResult(await runtime.executeNative("Inspect.", structuredClone(messages), []));
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.openai.com/v1/chat/completions", "https://openrouter.ai/api/v1/responses",
    ]);
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get("authorization")).toBe("Bearer fixture-fallback");
    const finalBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(finalBody.model).toBe("openai/gpt-4.1");
    expect(finalBody.input).toContainEqual(expect.objectContaining({ role: "user" }));
    expect(finalBody.messages).toBeUndefined();
  });

  // ── Responses stream terminals, as pi-ai consumes them (full per-item events, one request attempt) ──
  const sseResponse = (events: unknown[], init: ResponseInit = { headers: { "content-type": "text/event-stream" } }): Response =>
    new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), init);
  /** A finished function-call item with the added/arguments/done events pi-ai requires. */
  const callEvents = (callId: string, args = "{}", index = 0): unknown[] => {
    const item = { type: "function_call", id: `fc_${index}`, call_id: callId, name: "inspect", arguments: args, status: "completed" };
    return [
      { type: "response.output_item.added", output_index: index, item: { ...item, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", output_index: index, item_id: item.id, delta: args },
      { type: "response.function_call_arguments.done", output_index: index, item_id: item.id, arguments: args },
      { type: "response.output_item.done", output_index: index, item },
    ];
  };
  const openRouterResponses = { provider: "openrouter" as const, model: "openai/gpt-4.1", env: { OPENROUTER_API_KEY: "fixture", OPENROUTER_WIRE_API: "responses" } };
  const codexConfig: Partial<RuntimeConfig> = {
    provider: "chatgpt-codex", model: "gpt-fixture",
    env: { "ZERO_CHATGPT_ACCESS_TOKEN": "fixture-access", "ZERO_CHATGPT_ACCOUNT_ID": "fixture-account" },
  };
  const noToolPromoted = (result: Awaited<ReturnType<typeof request>>) => expect(result.content.some((block) => block.type === "tool_use")).toBe(false);

  it("consumes an OpenRouter Responses stream: deltas, output items and terminal usage", async () => {
    const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Once upon a time.", annotations: [] }] };
    const call = { type: "function_call", id: "fc_1", call_id: "call_fixture", name: "inspect", arguments: '{"path":"README.md"}', status: "completed" };
    fetchMock.mockImplementation(async () => sseResponse([
      { type: "response.created", response: { id: "resp_fixture", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
      { type: "response.content_part.added", output_index: 0, item_id: "msg_1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: "Once" },
      { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: " upon a time." },
      { type: "response.output_item.done", output_index: 0, item: message },
      ...callEvents("call_fixture", '{"path":"README.md"}', 1).map((event: any) => (event.output_index === 1 ? { ...event, item_id: event.item_id ?? "fc_1" } : event)),
      { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [message, call], usage: { input_tokens: 12, output_tokens: 45, total_tokens: 57 } } },
    ]));
    const runtime = new PiAiRuntime({ type: "api", timeout: 1000, ...openRouterResponses });
    const deltas: string[] = [];
    const usage: Array<{ inputTokens: number; outputTokens: number }> = [];
    const result = await runtime.executeNative("Inspect.", structuredClone(messages), [], {
      onDelta: (kind, delta) => { if (kind === "assistant_response") deltas.push(delta); },
      onUsage: (value) => { usage.push(value); },
    });
    expect(result.error).toBeUndefined();
    expect(deltas).toEqual(["Once", " upon a time."]);
    expect(result.content).toEqual([
      { type: "text", text: "Once upon a time." },
      { type: "tool_use", id: "call_fixture|fc_1", name: "inspect", input: { path: "README.md" } },
    ]);
    expect(result.stopReason).toBe("tool_use");
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 45 });
    expect(usage).toEqual([{ inputTokens: 12, outputTokens: 45 }]);
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://openrouter.ai/api/v1/responses");
  });

  it.each([
    { scenario: "truncated stream", terminal: [] },
    { scenario: "failed terminal", terminal: [{ type: "response.failed", response: { status: "failed", error: { code: "fixture", message: "fixture failure" } } }] },
    { scenario: "error event", terminal: [{ type: "error", code: "fixture", message: "fixture failure" }] },
  ])("does not promote tools from an OpenRouter $scenario", async ({ terminal }) => {
    fetchMock.mockImplementation(async () => sseResponse([...callEvents("unsafe_to_run", '{"path":"README.md"}'), ...terminal]));
    const result = await request(openRouterResponses);
    expect(result.stopReason).toBe("error");
    expect(result.error).toBeDefined();
    noToolPromoted(result);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    { event: "response.failed", status: "failed", reported: false },
    { event: "response.failed", status: "failed", reported: true },
    { event: "response.incomplete", status: "incomplete", reported: true },
  ])("promotes no tool from an OpenRouter $event terminal (usage reported: $reported)", async ({ event, status, reported }) => {
    fetchMock.mockImplementation(async () => sseResponse([
      ...callEvents("unsafe_to_run", '{"path":"README.md"}'),
      { type: event, response: { status, ...(reported ? { usage: { input_tokens: 7, output_tokens: 3 } } : {}) } },
    ]));
    const usage: Array<{ inputTokens: number; outputTokens: number }> = [];
    const runtime = new PiAiRuntime({ type: "api", timeout: 1000, ...openRouterResponses });
    const result = await runtime.executeNative("Inspect.", structuredClone(messages), [], { onUsage: (value) => { usage.push(value); } });
    noToolPromoted(result);
    if (reported) { expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 3 }); expect(usage).toEqual([{ inputTokens: 7, outputTokens: 3 }]); }
    else { expect(result.usage).toBeUndefined(); expect(usage).toEqual([]); }
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not accept a stream with no terminal Responses event on OpenAI", async () => {
    fetchMock.mockImplementation(async () => sseResponse([{ type: "response.done", response: { status: "completed", output: [] } }]));
    const result = await request({ provider: "openai", model: "gpt-4.1", env: { OPENAI_API_KEY: "fixture", OPENAI_WIRE_API: "responses" } });
    expect(result.stopReason).toBe("error");
  });

  it.each([
    { ending: "EOF", tail: [] },
    { ending: "misleading completion", tail: [{ type: "response.completed", response: { status: "completed", output: [] } }] },
  ])("preserves Codex policy failure at $ending without retrying or promoting tools", async ({ tail }) => {
    process.env["ZERO_LLM_STREAM_MAX_ATTEMPTS"] = "3";
    fetchMock.mockResolvedValueOnce(sseResponse([
      ...callEvents("unsafe_to_run"),
      { type: "response.failed", response: {
        status: "failed", error: { code: "cyber_policy", message: "confidential fixture payload" },
        usage: { input_tokens: 7, output_tokens: 3, input_tokens_details: { cached_tokens: 5 } },
      } },
      ...tail,
    ]));
    const result = await request(codexConfig);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("cyber_policy");
    noToolPromoted(result);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    { event: { type: "error", code: "rate_limit_exceeded" }, detail: "rate_limit_exceeded" },
    { event: { type: "response.failed", response: { status: "failed", error: { code: "server_error" } } }, detail: "server_error" },
  ])("does not turn Codex $detail into completion or transient EOF", async ({ event, detail }) => {
    process.env["ZERO_LLM_STREAM_MAX_ATTEMPTS"] = "3";
    fetchMock.mockResolvedValueOnce(sseResponse([
      ...callEvents("unsafe_to_run"), event,
      { type: "response.completed", response: { status: "completed", output: [] } },
    ]));
    const result = await request(codexConfig);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain(detail);
    expect(result.error).not.toContain("cyber_policy");
    noToolPromoted(result);
  });

  it("retains observed text and drops tool calls when the output cap ends the response", async () => {
    process.env["ZERO_LLM_STREAM_MAX_ATTEMPTS"] = "3";
    const message = { type: "message", id: "msg_cap", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: "Verified observation. Next step", annotations: [] }] };
    fetchMock.mockResolvedValueOnce(sseResponse([
      { type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } },
      { type: "response.content_part.added", output_index: 0, item_id: "msg_cap", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 0, item_id: "msg_cap", content_index: 0, delta: "Verified " },
      { type: "response.output_text.delta", output_index: 0, item_id: "msg_cap", content_index: 0, delta: "observation." },
      ...callEvents("finished-call", "{}", 1),
      { type: "response.incomplete", response: {
        id: "resp-cap", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [message],
        usage: { input_tokens: 7, output_tokens: 8192, input_tokens_details: { cached_tokens: 5 } },
      } },
    ]));
    const deltas: string[] = [];
    const model = new PiAiRuntime({ type: "api", timeout: 1000, ...codexConfig });
    const result = await model.executeNative("Inspect.", structuredClone(messages), [], { onDelta: (_scope, text) => deltas.push(text) });
    expect(result.stopReason).toBe("max_tokens");
    expect(result.checkpoint).toEqual({ reason: "max_output_tokens", responseId: "resp-cap", discardedToolCalls: 1 });
    expect(result.providerRaw).toBeUndefined();
    expect(result.error).toBeUndefined();
    noToolPromoted(result);
    expect(result.content).toEqual([{ type: "text", text: "Verified observation." }]);
    expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 8192 });
    expect(deltas).toEqual(["Verified ", "observation."]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps observed text before a tool call", async () => {
    const message = { type: "message", id: "msg_0", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Observation before the tool.", annotations: [] }] };
    fetchMock.mockResolvedValueOnce(sseResponse([
      { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
      { type: "response.content_part.added", output_index: 0, item_id: "msg_0", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 0, item_id: "msg_0", content_index: 0, delta: "Observation before the tool." },
      { type: "response.output_item.done", output_index: 0, item: message },
      ...callEvents("safe", "{}", 1),
      { type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 7, output_tokens: 3 } } },
    ]));
    const result = await request(codexConfig);
    expect(result.stopReason).toBe("tool_use");
    expect(result.content).toEqual([
      { type: "text", text: "Observation before the tool." },
      { type: "tool_use", id: "safe|fc_1", name: "inspect", input: {} },
    ]);
    expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 3 });
  });

  it.each(["\n", "\r\n", "\r"])("preserves Codex output over byte-split %j SSE framing", async separator => {
    const events = [
      ...callEvents("call_fixture", '{"path":"résumé.md"}'),
      { type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 7, output_tokens: 3 } } },
    ];
    const wire = new TextEncoder().encode(events.map(event => `data:${JSON.stringify(event)}${separator}${separator}`).join(""));
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        for (const byte of wire) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    const result = await request(codexConfig);
    expect(result.error).toBeUndefined();
    expect(result.stopReason).toBe("tool_use");
    expect(result.content).toEqual([{ type: "tool_use", id: "call_fixture|fc_0", name: "inspect", input: { path: "résumé.md" } }]);
    expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("cancels an OpenRouter Responses stream during text delivery", async () => {
    const operator = new AbortController();
    const cancel = vi.fn();
    fetchMock.mockImplementation(async () => new Response(new ReadableStream({
      start(controller) {
        const events = [
          { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_0", role: "assistant", status: "in_progress", content: [] } },
          { type: "response.content_part.added", output_index: 0, item_id: "msg_0", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
          { type: "response.output_text.delta", output_index: 0, item_id: "msg_0", content_index: 0, delta: "working" },
        ];
        controller.enqueue(new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")));
      },
      cancel,
    }), { headers: { "content-type": "text/event-stream" } }));
    const runtime = new PiAiRuntime({ type: "api", timeout: 1000, ...openRouterResponses });
    const result = await runtime.executeNative("Inspect.", structuredClone(messages), [], {
      onDelta: () => operator.abort(),
    }, operator.signal);
    expect(result.stopReason).toBe("error");
    expect(result.cancelled).toBe(true);
  });

  it("returns measured Responses usage from execute", async () => {
    fetchMock.mockImplementation(async () => responsesSse({ items: [{ type: "message", text: "legacy answer" }], usage: { input_tokens: 7, output_tokens: 3 } }));
    const runtime = new PiAiRuntime({
      type: "api", timeout: 1000, provider: "openai", model: "gpt-4.1",
      env: { OPENAI_API_KEY: "fixture", OPENAI_WIRE_API: "responses" },
    });
    const result = await runtime.execute("Answer.");
    expect(result.error).toBeUndefined();
    expect(result.output).toBe("legacy answer");
    expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 3 });
  });

  it("returns measured chat usage without treating missing usage as zero", async () => {
    const unmetered = new Response(
      `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "unmetered answer" }, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } });
    fetchMock.mockImplementationOnce(async (_url, init) => chatReply(init)).mockImplementationOnce(async () => unmetered);
    const runtime = new PiAiRuntime({
      type: "api", timeout: 1000, provider: "openai", model: "gpt-4.1",
      env: { OPENAI_API_KEY: "fixture" },
    });
    const measured = await runtime.execute("Answer.");
    expect(measured.output).toBe("chat answer");
    expect(measured.usage).toEqual({ inputTokens: 2, outputTokens: 1 });
    const unknown = await runtime.execute("Answer again.");
    expect(unknown.output).toBe("unmetered answer");
    expect(unknown.usage).toBeUndefined();
  });

  it("normalizes cached Anthropic prompt usage in execute", async () => {
    fetchMock.mockImplementation(async () => messagesSse([{ type: "text", text: "cached answer" }], "end_turn",
      { input_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 4 }));
    const runtime = new PiAiRuntime({
      type: "api", timeout: 1000, provider: "anthropic", model: "fixture-claude",
      env: { ANTHROPIC_API_KEY: "fixture" },
    });
    const result = await runtime.execute("Answer.");
    expect(result.output).toBe("cached answer");
    expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 4 });
  });

  it("uses Google usageMetadata for OpenCode Zen Gemini requests (non-streaming JSON wire)", async () => {
    fetchMock.mockImplementation(async () => Response.json({
      candidates: [{ content: { parts: [{ text: "Gemini answer" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2 },
    }));
    const runtime = new PiAiRuntime({
      type: "api", timeout: 1000, provider: "opencode", model: "gemini-3.8-flash",
      env: { OPENCODE_API_KEY: "fixture" },
    });
    const result = await runtime.execute("Answer.");
    expect(result.output).toBe("Gemini answer");
    expect(result.usage).toEqual({ inputTokens: 8, outputTokens: 2 });
  });
});
