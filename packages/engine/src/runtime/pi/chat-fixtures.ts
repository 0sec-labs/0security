/**
 * Test fixtures: answer an OpenAI-shaped chat-completions request the way the
 * provider would, as SSE when the client asked for a stream (what pi requests)
 * or as one JSON document otherwise (JSON-adapter routes).
 */
export interface ChatFixtureReply {
  content?: string | null;
  reasoning?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  finish?: "stop" | "tool_calls" | "length";
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens: number } };
}

const enc = new TextEncoder();
const chunk = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;

export function chatFixture(init: RequestInit | undefined, reply: ChatFixtureReply): Response {
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { stream?: boolean }) : {};
  const finish = reply.finish ?? (reply.toolCalls?.length ? "tool_calls" : "stop");
  if (body.stream !== true) {
    return Response.json({
      id: "chat-fixture",
      choices: [{ index: 0, finish_reason: finish, message: {
        role: "assistant", content: reply.content ?? null,
        ...(reply.reasoning ? { reasoning_content: reply.reasoning } : {}),
        ...(reply.toolCalls ? { tool_calls: reply.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: t.arguments } })) } : {}),
      } }],
      ...(reply.usage ? { usage: reply.usage } : {}),
    });
  }
  const base = { id: "chat-fixture", object: "chat.completion.chunk", model: "fixture" };
  const delta: Record<string, unknown> = { role: "assistant" };
  if (reply.content) delta["content"] = reply.content;
  if (reply.reasoning) delta["reasoning_content"] = reply.reasoning;
  if (reply.toolCalls) delta["tool_calls"] = reply.toolCalls.map((t, index) => ({ index, id: t.id, type: "function", function: { name: t.name, arguments: t.arguments } }));
  const text = chunk({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })
    + chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], ...(reply.usage ? { usage: { ...reply.usage, total_tokens: reply.usage.prompt_tokens + reply.usage.completion_tokens } } : {}) })
    + "data: [DONE]\n\n";
  return new Response(enc.encode(text), { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A complete Responses-API SSE stream carrying one assistant message, as pi's streaming parser expects it. */
export function responsesFixture(text: string, usage = { input_tokens: 1, output_tokens: 1 }): Response {
  const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  const events = [
    { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
    { type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { id: "resp_1", status: "completed", output: [message], usage: { ...usage, total_tokens: usage.input_tokens + usage.output_tokens } } },
  ];
  return new Response(enc.encode(events.map(chunk).join("")), { status: 200, headers: { "content-type": "text/event-stream" } });
}
