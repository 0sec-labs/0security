/**
 * JSON-wire adapters for the key-based routes (kimi, z-ai, qwen, OpenCode Zen/Go).
 *
 * The hand-written client has always called these providers non-streaming: one JSON POST, one JSON reply. pi-ai
 * speaks SSE. Rather than change what these endpoints see (no live credentials exist to verify a streaming switch),
 * each adapter sits under pi's `fetch` and:
 *   1. rebuilds the request body from pi's serialized request into exactly the legacy shape,
 *   2. sends it to the legacy URL with the legacy headers (`buildUrl` / `buildHeaders` from wire-shape),
 *   3. re-frames the JSON reply as the SSE stream pi's api module consumes.
 * Retry, admission, quota and failover stay in the policy fetch above this layer; non-2xx replies pass through
 * untouched so those policies see the real status.
 */
import { buildHeaders, buildUrl, maxTokensParamKeyFor, wireView, type WireSource } from "../providers/wire-shape.js";
import { planMessageBreakpoints, withCacheControl } from "../prompt-cache.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export interface JsonWireOptions {
  /** The connection exactly as the legacy client held it (provider, raw base URL, wire, key, model). */
  source: WireSource;
  /** Headers added on top of the wire's own (e.g. the OpenCode Go session id). */
  extraHeaders?: Record<string, string>;
  /** The dispatching fetch (modelFetch or an injected one); wrapped with final-body admission by the caller. */
  fetchImpl: typeof fetch;
  /** Called with the final serialized request body before dispatch (gateway admission). */
  beforeDispatch?: (url: URL, init: RequestInit) => Promise<void>;
  /** Replaces the credential headers per request (OAuth / Entra bearer refreshed at send time). Receives the wire's own headers. */
  resolveHeaders?: (headers: Record<string, string>, signal?: AbortSignal) => Promise<Record<string, string>>;
}

export interface MessagesWireOptions extends JsonWireOptions {
  system: string;
  /** Anthropic `thinking` / `reasoning_effort` fragment (z-ai only). */
  thinking?: Record<string, unknown>;
  /** Opt-in `cache_control` markers (ZERO_PROMPT_CACHE_EXTRA_PROVIDERS). */
  promptCache?: boolean;
}

export interface ChatWireOptions extends JsonWireOptions {
  reasoningEffort?: string;
  streamChat?: boolean;
}

function sse(frames: Array<[string | undefined, unknown]>, status: number): Response {
  const text = frames.map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join("");
  return new Response(text, { status, headers: { "content-type": "text/event-stream" } });
}

async function headersFor(options: JsonWireOptions, signal?: AbortSignal): Promise<Record<string, string>> {
  const headers = { ...buildHeaders.call(wireView(options.source)), ...options.extraHeaders };
  return options.resolveHeaders ? options.resolveHeaders(headers, signal) : headers;
}

async function dispatch(options: JsonWireOptions, init: RequestInit, body: Record<string, unknown>): Promise<Response> {
  const url = new URL(buildUrl.call(wireView(options.source)));
  const request: RequestInit = {
    method: "POST", signal: init.signal, redirect: "error",
    headers: { ...(await headersFor(options, init.signal ?? undefined)) },
    body: JSON.stringify(body),
  };
  await options.beforeDispatch?.(url, request);
  init.signal?.throwIfAborted();
  return options.fetchImpl(url.href, request);
}

function wrap(options: JsonWireOptions, build: (pi: Record<string, unknown>) => Record<string, unknown>, bridge: (json: Record<string, unknown>, status: number) => Response, streamChat = false): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "POST") return options.fetchImpl(input, init);
    if (typeof init?.body !== "string") throw new Error("JSON wire request needs a serialized body");
    const pi = record(JSON.parse(init.body));
    if (!pi) throw new Error("Invalid JSON wire request");
    const response = await dispatch(options, init, build(pi));
    if (!response.ok || (streamChat && response.headers.get("content-type")?.split(";", 1)[0] === "text/event-stream")) return response;
    const json = record(await response.json());
    if (!json) throw new Error("Provider returned an invalid JSON reply");
    return bridge(json, response.status);
  }) as typeof fetch;
}

function cachedMessages(messages: readonly unknown[]): unknown[] {
  const wire = messages.map((value) => {
    const message = record(value);
    if (!message || !Array.isArray(message.content)) throw new Error("Invalid cacheable Messages request");
    return { ...message, content: [...message.content] };
  });
  for (const index of planMessageBreakpoints(wire)) {
    const blocks = wire[index]!.content;
    const last = record(blocks[blocks.length - 1]);
    if (last) blocks[blocks.length - 1] = withCacheControl(last);
  }
  return wire;
}

// ── Anthropic Messages (kimi, z-ai, OpenCode Claude/Qwen) ─────────────────

const STOP_REASONS = new Set(["end_turn", "tool_use", "max_tokens", "stop_sequence"]);

/** One Messages JSON reply as the SSE frames pi's anthropic api module reads. Unknown blocks degrade to text, like legacy. */
export function messagesJsonToSse(message: Record<string, unknown>, status = 200): Response {
  const content = Array.isArray(message.content) ? message.content : [];
  const usage = record(message.usage) ?? {};
  const stop = typeof message.stop_reason === "string" && STOP_REASONS.has(message.stop_reason) ? message.stop_reason : "end_turn";
  const frames: Array<[string, unknown]> = [["message_start", { type: "message_start", message: { ...message, usage, content: [], stop_reason: null } }]];
  content.forEach((value, index) => {
    const block = record(value) ?? { type: "text", text: JSON.stringify(value) };
    if (block.type === "tool_use") {
      frames.push(["content_block_start", { type: "content_block_start", index, content_block: { ...block, input: {} } }],
        ["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(record(block.input) ?? {}) } }]);
    } else if (block.type === "thinking") {
      frames.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }],
        ["content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: typeof block.thinking === "string" ? block.thinking : "" } }]);
    } else if (block.type === "redacted_thinking") {
      frames.push(["content_block_start", { type: "content_block_start", index, content_block: block }]);
    } else {
      const text = block.type === "text" && typeof block.text === "string" ? block.text : JSON.stringify(block);
      frames.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text } }]);
    }
    frames.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  frames.push(["message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: message.stop_sequence ?? null }, usage }], ["message_stop", { type: "message_stop" }]);
  return sse(frames, status);
}

export function createMessagesJsonFetch(options: MessagesWireOptions): typeof fetch {
  return wrap(options, (pi) => {
    if (!Array.isArray(pi.messages)) throw new Error("Invalid Messages request");
    // pi can append a mid-conversation `system` turn (output_config carrier); legacy never sent one and the wire has no such role.
    const turns = pi.messages.filter((m) => record(m)?.role !== "system");
    const messages = options.promptCache ? cachedMessages(turns) : turns;
    // pi adds streaming/deferral fields and a placeholder tool for its own protocol; the endpoint gets only the tools we declared.
    const tools = (Array.isArray(pi.tools) ? pi.tools : []).flatMap((value) => {
      const tool = record(value);
      return !tool || tool.defer_loading === true || tool.name === "__pi_deferred_placeholder__" ? []
        : [{ name: tool.name, description: tool.description, input_schema: tool.input_schema }];
    });
    return {
      model: options.source.model, max_tokens: pi.max_tokens, ...options.thinking,
      system: options.promptCache ? [withCacheControl({ type: "text", text: options.system })] : options.system,
      messages, ...(tools.length > 0 ? { tools } : {}),
    };
  }, messagesJsonToSse);
}

// ── OpenAI chat completions (qwen, OpenCode chat families) ─────────────────

/** One chat.completion JSON reply as a single chunk plus [DONE]. Text falls back to `reasoning` like legacy. */
export function chatJsonToSse(body: Record<string, unknown>, model: string, status = 200): Response {
  const choice = Array.isArray(body.choices) ? record(body.choices[0]) : undefined;
  const message = record(choice?.message);
  const text = message?.content ?? message?.reasoning;
  const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  const reason = choice?.finish_reason === "tool_calls" || choice?.finish_reason === "function_call" ? "tool_calls" : choice?.finish_reason === "length" ? "length" : "stop";
  const usage = record(body.usage);
  const frame = {
    id: typeof body.id === "string" ? body.id : "chatcmpl-json", object: "chat.completion.chunk", model,
    choices: [{
      index: 0, finish_reason: reason, delta: {
        role: "assistant", ...(typeof text === "string" && text ? { content: text } : {}),
        ...(calls.length ? { tool_calls: calls.map((call, index) => ({ index, ...record(call) })) } : {}),
      },
    }],
    ...(usage ? { usage } : {}),
  };
  return sse([[undefined, frame], [undefined, "[DONE]"]], status);
}

export function createChatJsonFetch(options: ChatWireOptions): typeof fetch {
  const model = options.source.model;
  return wrap(options, (pi) => {
    if (!Array.isArray(pi.messages)) throw new Error("Invalid Chat Completions request");
    const cap = pi.max_tokens ?? pi.max_completion_tokens;
    // Legacy sends plain string content for text-only user turns; pi sends part arrays.
    const messages = pi.messages.flatMap((value: unknown) => {
      const message = record(value);
      if (message?.role !== "user" || !Array.isArray(message.content)) return [value];
      const parts = message.content.map(record);
      if (parts.some((part) => part?.type !== "text" || typeof part.text !== "string")) return [value];
      return [{ role: "user", content: parts.map((part) => part?.text).join("") }];
    });
    const tools = Array.isArray(pi.tools) ? pi.tools.map((value) => {
      const fn = record(record(value)?.function);
      return { type: "function", function: { name: fn?.name, description: fn?.description, parameters: fn?.parameters } };
    }) : [];
    return {
      model, [maxTokensParamKeyFor(model)]: cap, messages,
      ...(options.streamChat ? { stream: true, stream_options: { include_usage: true } } : {}),
      ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      ...(tools.length ? { tools } : {}),
    };
  }, (json, status) => chatJsonToSse(json, model, status), options.streamChat);
}

// ── Google generateContent (OpenCode Zen Gemini) ──────────────────────────

export function createGoogleJsonFetch(options: JsonWireOptions & { maxTokens: number }): typeof fetch {
  return wrap(options, (pi) => {
    const system = record(pi.systemInstruction);
    return {
      ...(system && Array.isArray(system.parts) ? { systemInstruction: { parts: system.parts } } : {}),
      contents: pi.contents,
      generationConfig: { maxOutputTokens: options.maxTokens },
      ...(Array.isArray(pi.tools) && pi.tools.length > 0 ? { tools: pi.tools } : {}),
    };
  }, (json, status) => sse([[undefined, json]], status));
}
