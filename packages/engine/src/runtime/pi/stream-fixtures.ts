/**
 * Shared test fixtures for the pi stream-wire tests (responses-wire, anthropic-wire, prompt-cache-wire): a stubbed
 * global fetch that records every call, and builders for the OpenAI Responses SSE stream, the Anthropic Messages SSE
 * stream and the OpenAI chat-completions SSE stream from one abstract description of what the provider returns.
 */
import { vi } from "vitest";

export interface StreamCall { url: string; method: string; headers: Headers; body: Record<string, any> | undefined }
export type StreamReply = (call: StreamCall) => Response;

export function installStreamFetch(replies: StreamReply[]): { calls: StreamCall[]; inference: () => StreamCall[] } {
  const calls: StreamCall[] = [];
  let i = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: StreamCall = {
      url: String(input instanceof Request ? input.url : input), method: (init?.method ?? "GET").toUpperCase(),
      headers: new Headers(init?.headers as HeadersInit), body: typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    if (call.method === "GET") return new Response(JSON.stringify({ data: [], models: [] }), { status: 200, headers: { "content-type": "application/json" } });
    return replies[Math.min(i++, replies.length - 1)]!(call);
  }));
  return { calls, inference: () => calls.filter((c) => c.method === "POST") };
}

export const sseData = (events: unknown[]): Response =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
export const sseNamed = (events: Array<[string, unknown]>): Response =>
  new Response(events.map(([n, d]) => `event: ${n}\ndata: ${JSON.stringify(d)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

/** One OpenAI Responses output item, as the provider reports it. */
export type ResponsesItem =
  | { type: "compaction"; id: string; encrypted_content: string }
  | { type: "reasoning"; id: string; encrypted_content?: string; summary: Array<{ type: "summary_text"; text: string }> }
  | { type: "message"; text: string }
  | { type: "function_call"; call_id: string; name: string; arguments: string };

export interface ResponsesReply { items: ResponsesItem[]; usage?: unknown; omitUsage?: boolean }

/** The Responses SSE stream for a reply, with the usual per-item events pi consumes. */
export function responsesSse(reply: ResponsesReply): Response {
  const events: unknown[] = [{ type: "response.created", response: { id: "r1", status: "in_progress" } }];
  const output: unknown[] = [];
  reply.items.forEach((item, output_index) => {
    if (item.type === "compaction") {
      events.push({ type: "response.output_item.done", output_index, item });
      output.push(item);
    } else if (item.type === "reasoning") {
      const done = { type: "reasoning", id: item.id, summary: item.summary, ...(item.encrypted_content ? { encrypted_content: item.encrypted_content } : {}) };
      events.push({ type: "response.output_item.added", output_index, item: { type: "reasoning", id: item.id, summary: [] } });
      item.summary.forEach((part, summary_index) => {
        events.push({ type: "response.reasoning_summary_part.added", output_index, item_id: item.id, summary_index, part: { type: "summary_text", text: "" } });
        events.push({ type: "response.reasoning_summary_text.delta", output_index, item_id: item.id, summary_index, delta: part.text });
        events.push({ type: "response.reasoning_summary_part.done", output_index, item_id: item.id, summary_index, part });
      });
      events.push({ type: "response.output_item.done", output_index, item: done });
      output.push(done);
    } else if (item.type === "message") {
      const id = `msg_${output_index}`;
      const done = { type: "message", id, role: "assistant", status: "completed", content: [{ type: "output_text", text: item.text, annotations: [] }] };
      events.push({ type: "response.output_item.added", output_index, item: { type: "message", id, role: "assistant", status: "in_progress", content: [] } });
      events.push({ type: "response.content_part.added", output_index, item_id: id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      events.push({ type: "response.output_text.delta", output_index, item_id: id, content_index: 0, delta: item.text });
      events.push({ type: "response.output_item.done", output_index, item: done });
      output.push(done);
    } else {
      const id = `fc_${output_index}`;
      const done = { type: "function_call", id, call_id: item.call_id, name: item.name, arguments: item.arguments, status: "completed" };
      events.push({ type: "response.output_item.added", output_index, item: { type: "function_call", id, call_id: item.call_id, name: item.name, arguments: "", status: "in_progress" } });
      events.push({ type: "response.function_call_arguments.delta", output_index, item_id: id, delta: item.arguments });
      events.push({ type: "response.function_call_arguments.done", output_index, item_id: id, arguments: item.arguments });
      events.push({ type: "response.output_item.done", output_index, item: done });
      output.push(done);
    }
  });
  const usage = reply.omitUsage ? undefined : (reply.usage ?? { input_tokens: 10, output_tokens: 5 });
  events.push({ type: "response.completed", response: { id: "r1", status: "completed", output, ...(usage === undefined ? {} : { usage }) } });
  return sseData(events);
}

export const responsesText = (text: string, usage?: unknown): StreamReply => () => responsesSse({ items: [{ type: "message", text }], ...(usage === undefined ? {} : { usage }) });

/** Anthropic Messages SSE stream for text, thinking and tool_use blocks. */
export function messagesSse(content: Array<Record<string, any>>, stopReason: string, usage: Record<string, number>): Response {
  const events: Array<[string, unknown]> = [["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "m", usage: { ...usage, output_tokens: 1 } } }]];
  content.forEach((block, index) => {
    if (block.type === "text") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }]);
    } else if (block.type === "thinking") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }]);
      if (block.thinking) events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } }]);
    } else if (block.type === "redacted_thinking") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "redacted_thinking", data: block.data } }]);
    } else {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }]);
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push(["message_delta", { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: usage["output_tokens"] ?? 1 } }]);
  events.push(["message_stop", { type: "message_stop" }]);
  return sseNamed(events);
}

/** OpenAI chat-completions SSE stream of one text reply. */
export function chatSse(text: string, usage: Record<string, unknown>): Response {
  const chunk = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;
  return new Response(
    chunk({ id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })
    + chunk({ id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })
    + "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } });
}
