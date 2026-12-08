import { type NativeContentBlock, type NativeMessage, type NativeRuntimeResult, type NativeToolDef, type RuntimeResult } from "../types.js";
import { readChatUsage, safeParseJson } from "./usage-parsing.js";

export function buildLegacyChatBody(input: {
  model: string;
  maxTokensParamKey: string;
  completionLimit: number;
  reasoningEffort?: string;
  systemPrompt: string;
  prompt: string;
}): string {
  // OpenRouter / OpenAI / Azure chat completions format
  const messages: Array<Record<string, string>> = [];
  if (input.systemPrompt) {
    messages.push({ role: "system", content: input.systemPrompt });
  }
  messages.push({ role: "user", content: input.prompt });

  return JSON.stringify({
    model: input.model,
    [input.maxTokensParamKey]: input.completionLimit,
    messages,
    // See executeNative: explicit reasoning_effort passthrough only.
    ...(input.reasoningEffort
      ? { reasoning_effort: input.reasoningEffort }
      : {}),
  });
}

export function parseLegacyChatResponse(json: Record<string, unknown>): { text: string; usage?: RuntimeResult["usage"] } {
  const choices = json.choices as Array<{ message?: { content?: string | null; reasoning?: string | null } }> | undefined;
  const msg = choices?.[0]?.message;
  // Some models (reasoning models) return content: null with reasoning field
  const text = msg?.content ?? msg?.reasoning ?? "";
  const usage = json.usage ? readChatUsage(json.usage) : undefined;
  return { text, usage };
}

export function buildNativeChatBody(input: {
  model: string;
  maxTokensParamKey: string;
  completionLimit: number;
  reasoningEffort?: string;
  system: string;
  messages: NativeMessage[];
  tools: NativeToolDef[];
}): Record<string, unknown> {
  // Convert to OpenAI chat completions format
  const chatMessages: Array<Record<string, unknown>> = [];
  chatMessages.push({ role: "system", content: input.system });

  for (const m of input.messages) {
    if (m.role === "user" && m.content.some(block => block.type === "image") && m.content.every(block => block.type === "text" || block.type === "image")) {
      chatMessages.push({ role: "user", content: m.content.map(block => block.type === "image"
        ? { type: "image_url", image_url: { url: `data:${block.mediaType};base64,${block.data}` } }
        : { type: "text", text: block.type === "text" ? block.text : "" }) });
      continue;
    }
    // Batch all tool_use blocks from the same message into a
    // single assistant message with a tool_calls array. gpt-5+
    // strictly validates that every assistant with tool_calls is
    // immediately followed by tool responses for each call id —
    // splitting one turn into multiple assistant messages breaks
    // that invariant and produces a 400 from Azure.
    type ToolCall = {
      id: string;
      type: "function";
      function: { name: string; arguments: string };
    };
    const pendingToolCalls: ToolCall[] = [];
    let pendingAssistantText: string | null = null;
    const flushAssistant = (): void => {
      if (pendingToolCalls.length === 0 && pendingAssistantText === null) return;
      const msg: Record<string, unknown> = { role: "assistant" };
      if (pendingAssistantText !== null) msg.content = pendingAssistantText;
      else msg.content = null;
      if (pendingToolCalls.length > 0) msg.tool_calls = pendingToolCalls.slice();
      chatMessages.push(msg);
      pendingToolCalls.length = 0;
      pendingAssistantText = null;
    };

    for (const block of m.content) {
      if (block.type === "text") {
        if (m.role === "assistant") {
          pendingAssistantText = (pendingAssistantText ?? "") + block.text;
        } else {
          flushAssistant();
          chatMessages.push({ role: m.role, content: block.text });
        }
      } else if (block.type === "image") {
        flushAssistant();
        chatMessages.push({ role: m.role, content: [{ type: "image_url", image_url: { url: `data:${block.mediaType};base64,${block.data}` } }] });
      } else if (block.type === "tool_use") {
        pendingToolCalls.push({
          id: block.id,
          type: "function",
          function: { name: block.name, arguments: JSON.stringify(block.input) },
        });
      } else if (block.type === "tool_result") {
        flushAssistant();
        chatMessages.push({
          role: "tool",
          tool_call_id: block.tool_use_id,
          content: block.content,
        });
      }
    }
    // End-of-message flush so a turn that ends with tool_use
    // blocks emits one assistant message with the full tool_calls
    // array before the next turn's tool_results land.
    flushAssistant();
  }

  const body: Record<string, unknown> = {
    model: input.model,
    [input.maxTokensParamKey]: input.completionLimit,
    messages: chatMessages,
  };

  // reasoning_effort on the chat_completions wire — only when the
  // operator set it explicitly (ZERO_REASONING_EFFORT / Azure config).
  // DeepSeek direct honors it (measured 4x reasoning-token separation,
  // 2026-08-12); endpoints that don't know the field (Alibaba
  // compatible-mode) silently ignore it. Never apply the gpt-5/o1
  // default here — default request shape must stay byte-identical.
  if (input.reasoningEffort) {
    body.reasoning_effort = input.reasoningEffort;
  }

  if (input.tools.length > 0) {
    body.tools = input.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.input_schema,
      },
    }));
  }

  return body;
}

export function parseNativeChatResponse(json: Record<string, unknown>): {
  content: NativeContentBlock[];
  stopReason: "end_turn" | "tool_use" | "max_tokens";
  usage?: NativeRuntimeResult["usage"];
} {
  const choices = json.choices as Array<{
    message?: {
      content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
    };
    finish_reason?: string;
  }> | undefined;
  const choice = choices?.[0];
  const msg = choice?.message;
  const content: NativeContentBlock[] = [];

  // Handle reasoning models that return content: null with reasoning field
  const textContent = msg?.content ?? msg?.reasoning;
  if (textContent) {
    content.push({ type: "text", text: textContent });
  }
  if (msg?.tool_calls) {
    for (const tc of msg.tool_calls) {
      content.push({
        type: "tool_use",
        id: tc.id,
        name: tc.function.name,
        input: safeParseJson(tc.function.arguments),
      });
    }
  }

  const finishReason = choice?.finish_reason;
  const stopReason =
    finishReason === "tool_calls" || finishReason === "function_call"
      ? "tool_use"
      : finishReason === "length"
        ? "max_tokens"
        : "end_turn";

  const usage = json.usage ? readChatUsage(json.usage) : undefined;
  return { content, stopReason, usage };
}
