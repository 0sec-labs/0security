/** Shared HTTP-boundary fixtures for the pi-ai wire tests: a stubbed global fetch plus JSON/SSE reply builders. */
import { vi } from "vitest";
import type { NativeMessage, NativeToolDef } from "../types.js";

export interface Call { url: string; method: string; headers: Headers; body: Record<string, any> | undefined }
export type Reply = (call: Call) => Response | Promise<Response>;

export const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
export const sse = (events: unknown[]): Response =>
  new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

/** Stubs global fetch; replies are consumed in order (the last one repeats). Returns the recorded calls. */
export function installFetch(replies: Reply[]): { calls: Call[]; posts: () => Call[] } {
  const calls: Call[] = [];
  let i = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input instanceof Request ? input.url : input), method: (init?.method ?? "GET").toUpperCase(),
      headers: new Headers(init?.headers as HeadersInit), body: typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const reply = replies[Math.min(i++, replies.length - 1)]!;
    return reply(call);
  }));
  return { calls, posts: () => calls.filter((c) => c.method === "POST") };
}

export const user = (text: string): NativeMessage => ({ role: "user", content: [{ type: "text", text }] });
export const echoTool: NativeToolDef = { name: "echo", description: "echo", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } };

/** OpenAI chat-completions reply, answered as JSON or as the SSE stream pi requests, by the request's `stream` flag. */
export const chatText = (text: string, usage: Record<string, unknown> = { prompt_tokens: 10, completion_tokens: 5 }): Reply => (call) => {
  if (call.body?.stream !== true) return json({ id: "c1", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage });
  return sse([
    { id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
    "[DONE]",
  ]);
};
export const chatToolCall = (name: string, args: unknown, id = "tc_abc"): Reply => (call) => {
  const usage = { prompt_tokens: 30, completion_tokens: 10 };
  if (call.body?.stream !== true) return json({ id: "c1", choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }], usage });
  return sse([
    { id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage },
    "[DONE]",
  ]);
};

/** OpenAI Responses SSE reply carrying a text message or function call. */
export function responsesReply(output: { text?: string; call?: { id: string; name: string; args: unknown } }, usage = { input_tokens: 10, output_tokens: 5 }): Reply {
  return () => {
    const events: unknown[] = [{ type: "response.created", response: { id: "r1", status: "in_progress" } }];
    const items: unknown[] = [];
    if (output.text !== undefined) {
      const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: output.text, annotations: [] }] };
      events.push(
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
        { type: "response.content_part.added", output_index: 0, item_id: "msg_1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: output.text },
        { type: "response.output_item.done", output_index: 0, item: message },
      );
      items.push(message);
    }
    if (output.call) {
      const args = JSON.stringify(output.call.args);
      const item = { type: "function_call", id: "fc_1", call_id: output.call.id, name: output.call.name, arguments: args, status: "completed" };
      events.push(
        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: args },
        { type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_1", arguments: args },
        { type: "response.output_item.done", output_index: 0, item },
      );
      items.push(item);
    }
    events.push({ type: "response.completed", response: { id: "r1", status: "completed", output: items, usage } });
    return sse(events);
  };
}
