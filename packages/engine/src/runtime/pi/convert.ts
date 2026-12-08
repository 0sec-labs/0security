/**
 * Pure converters between our Anthropic-style native blocks and pi-ai's
 * message model. No I/O, no pi runtime imports (types only) so this file is
 * cheap to load and trivially unit-testable.
 *
 * Known lossy spots (documented, see PiAiRuntime report):
 *  - Thinking text / signatures are NOT representable in `NativeContentBlock`.
 *    They travel in `NativeMessage.providerRaw` (the existing opaque, identity
 *    bound sidecar) and are replayed verbatim only when provider+api+model
 *    match AND the visible blocks were not edited since (compaction safe).
 *    Otherwise the assistant turn is rebuilt from visible blocks and thinking
 *    is dropped - exactly what pi itself does across a model switch.
 *  - Tool-result content is a string (ours) <-> text part (pi). Images inside
 *    tool results are not representable on our side.
 *  - A tool_result whose tool_use id is unknown cannot become a pi
 *    `toolResult` (needs a toolName / matching call); it is demoted to a user
 *    text part so the information survives and the request stays valid.
 *  - `ToolCall.argumentsError` (streamed JSON that never parsed) is kept as
 *    pi's best-effort `arguments`; the error text is returned in
 *    {@link PiConvertResult.argumentErrors} rather than hidden.
 */
import type {
  AssistantMessage,
  Context,
  ImageContent,
  JsonObject,
  Message,
  StopReason,
  TextContent,
  Tool,
  ToolCall,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type {
  NativeContentBlock,
  NativeMessage,
  NativeRuntimeResult,
  NativeToolDef,
  ProviderRawOutput,
} from "../types.js";

/** Identity a provider-raw sidecar is bound to. */
export interface PiTargetIdentity {
  /** pi provider id, e.g. "anthropic". */
  provider: string;
  /** pi wire API, e.g. "anthropic-messages". */
  api: string;
  model: string;
  compactionScope?: string;
  /**
   * Identity the pre-pi-ai runtime stamped on `providerRaw` for this connection (its provider id and wire name). Only
   * a sidecar from exactly this provider + model + wire is converted; never across accounts, models or wires.
   */
  legacy?: { provider: string; wireApi: "responses" | "anthropic_messages" };
}

/** `ProviderRawOutput.provider` prefix so a pi sidecar can never be mistaken for a Responses one. */
export const PI_RAW_PROVIDER_PREFIX = "pi-ai:";

export function piRawIdentity(target: PiTargetIdentity): Pick<ProviderRawOutput, "provider" | "model" | "wireApi"> {
  return { provider: `${PI_RAW_PROVIDER_PREFIX}${target.provider}`, model: target.model, wireApi: target.api };
}

type PiAssistantBlock = AssistantMessage["content"][number];
type ScopedThinking = Extract<PiAssistantBlock, { type: "thinking" }> & { compactionScope?: string };

/** Insert completed compaction items at their provider output positions. Pi skips these opaque items. */
export function retainResponsesCompaction(message: AssistantMessage, output: unknown[], scope: string): AssistantMessage {
  const blocks: PiAssistantBlock[] = [];
  let next = 0;
  for (const value of output) {
    const item = rec(value);
    if (item?.type === "compaction") {
      if (typeof item.id === "string" && item.id && typeof item.encrypted_content === "string" && item.encrypted_content) {
        const block: ScopedThinking = { type: "thinking", thinking: "", compactionScope: scope,
          thinkingSignature: JSON.stringify({ type: "compaction", id: item.id, encrypted_content: item.encrypted_content }) };
        blocks.push(block);
      }
      continue;
    }
    const expected = item?.type === "message" ? "text" : item?.type === "reasoning" ? "thinking"
      : item?.type === "function_call" || item?.type === "custom_tool_call" ? "toolCall" : undefined;
    if (!expected) continue;
    const block = message.content[next++];
    if (block?.type !== expected) return message;
    blocks.push(block);
  }
  return next === message.content.length && blocks.length > next ? { ...message, content: blocks } : message;
}

function zeroUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

export function toPiTools(tools: readonly NativeToolDef[]): Tool[] {
  return tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.input_schema }));
}

function toImage(block: Extract<NativeContentBlock, { type: "image" }>): ImageContent {
  return { type: "image", data: block.data, mimeType: block.mediaType };
}

function visibleText(blocks: readonly NativeContentBlock[]): string {
  return blocks.filter((b): b is Extract<NativeContentBlock, { type: "text" }> => b.type === "text").map((b) => b.text).join("");
}

function toolUseIds(blocks: readonly NativeContentBlock[]): string[] {
  return blocks.flatMap((b) => (b.type === "tool_use" ? [b.id] : []));
}

/** The raw pi blocks, only when bound to `target` and still consistent with the visible blocks. */
function replayableRaw(message: NativeMessage, target: PiTargetIdentity): PiAssistantBlock[] | undefined {
  const raw = message.providerRaw;
  if (!raw) return undefined;
  const id = piRawIdentity(target);
  if (raw.provider !== id.provider || raw.model !== id.model || raw.wireApi !== id.wireApi) return undefined;
  if (!Array.isArray(raw.output)) return undefined;
  const blocks = raw.output.filter((b): b is PiAssistantBlock =>
    typeof b === "object" && b !== null && ["text", "thinking", "toolCall"].includes((b as { type?: unknown }).type as string));
  if (blocks.length !== raw.output.length) return undefined;
  const rawToolIds = blocks.flatMap((b) => (b.type === "toolCall" ? [b.id] : []));
  const nativeIds = toolUseIds(message.content);
  if (rawToolIds.length !== nativeIds.length || rawToolIds.some((x, i) => x !== nativeIds[i])) return undefined;
  const rawText = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  if (rawText !== visibleText(message.content)) return undefined;
  return blocks.filter((block) => {
    const scope = block.type === "thinking" ? (block as ScopedThinking).compactionScope : undefined;
    return scope === undefined || scope === target.compactionScope;
  });
}

const rec = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined);

/**
 * A `providerRaw` written by the pre-pi-ai runtime (`{provider, model, wireApi, output}` with the provider's raw
 * Responses items or Anthropic blocks), converted to pi blocks so saved threads keep their encrypted reasoning /
 * signed thinking. Same provider + model + wire only, and only while the visible blocks still match; otherwise
 * undefined and the turn is rebuilt from visible blocks (reasoning dropped, tool history kept). Google parts are not
 * converted. `idMap` receives native tool id -> pi tool call id where they differ (Responses `call_id|item_id`).
 */
function legacyRaw(message: NativeMessage, target: PiTargetIdentity, idMap: Map<string, string>): PiAssistantBlock[] | undefined {
  const raw = message.providerRaw;
  const legacy = target.legacy;
  if (!raw || !legacy || raw.provider !== legacy.provider || raw.model !== target.model || raw.wireApi !== legacy.wireApi || !Array.isArray(raw.output)) return undefined;
  const blocks: PiAssistantBlock[] = [];
  const mapped = new Map<string, string>();
  for (const value of raw.output) {
    const item = rec(value);
    if (!item) return undefined;
    if (legacy.wireApi === "anthropic_messages") {
      if (item["type"] === "text" && typeof item["text"] === "string") blocks.push({ type: "text", text: item["text"] });
      else if (item["type"] === "thinking" && typeof item["thinking"] === "string") {
        if (typeof item["signature"] === "string" && item["signature"].trim()) blocks.push({ type: "thinking", thinking: item["thinking"], thinkingSignature: item["signature"] });
      } else if (item["type"] === "redacted_thinking" && typeof item["data"] === "string") blocks.push({ type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: item["data"], redacted: true });
      else if (item["type"] === "tool_use" && typeof item["id"] === "string" && typeof item["name"] === "string") blocks.push({ type: "toolCall", id: item["id"], name: item["name"], arguments: (rec(item["input"]) ?? {}) as JsonObject });
      else return undefined;
    } else if (item["type"] === "reasoning" && typeof item["id"] === "string") {
      const summary = Array.isArray(item["summary"]) ? item["summary"].map((p) => (typeof rec(p)?.["text"] === "string" ? rec(p)!["text"] as string : "")).join("\n\n") : "";
      blocks.push({ type: "thinking", thinking: summary, thinkingSignature: JSON.stringify(item) });
    } else if (item["type"] === "message" && Array.isArray(item["content"])) {
      const text = item["content"].map((p) => (rec(p)?.["type"] === "output_text" && typeof rec(p)!["text"] === "string" ? rec(p)!["text"] as string : "")).join("");
      blocks.push({ type: "text", text, ...(typeof item["id"] === "string" ? { textSignature: JSON.stringify({ v: 1, id: item["id"] }) } : {}) });
    } else if (item["type"] === "function_call" && typeof item["call_id"] === "string" && typeof item["name"] === "string" && typeof item["arguments"] === "string") {
      let args: unknown;
      try { args = JSON.parse(item["arguments"] || "{}"); } catch { return undefined; }
      if (!rec(args)) return undefined;
      const full = typeof item["id"] === "string" && item["id"].startsWith("fc_") ? `${item["call_id"]}|${item["id"]}` : item["call_id"];
      mapped.set(item["call_id"], full);
      blocks.push({ type: "toolCall", id: full, name: item["name"], arguments: args as JsonObject });
    } else return undefined;
  }
  const rawText = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  const nativeIds = toolUseIds(message.content);
  const rawIds = blocks.flatMap((b) => (b.type === "toolCall" ? [b.id.split("|")[0]!] : []));
  if (rawText !== visibleText(message.content) || rawIds.length !== nativeIds.length || rawIds.some((x, i) => x !== nativeIds[i])) return undefined;
  for (const [k, v] of mapped) idMap.set(k, v);
  return blocks;
}

function assistantToPi(message: NativeMessage, target: PiTargetIdentity, timestamp: number, idMap: Map<string, string>): AssistantMessage | undefined {
  const raw = replayableRaw(message, target) ?? legacyRaw(message, target, idMap);
  let content: PiAssistantBlock[];
  if (raw) {
    content = raw;
  } else {
    content = [];
    for (const block of message.content) {
      if (block.type === "text") {
        if (block.text.length > 0) content.push({ type: "text", text: block.text });
      } else if (block.type === "tool_use") {
        content.push({ type: "toolCall", id: block.id, name: block.name, arguments: (block.input ?? {}) as JsonObject });
      }
      // Images / tool_result on an assistant turn are not valid; dropped.
    }
  }
  if (content.length === 0) return undefined;
  const hasCalls = content.some((b) => b.type === "toolCall");
  return {
    role: "assistant",
    content,
    api: target.api,
    provider: target.provider,
    model: target.model,
    usage: zeroUsage(),
    stopReason: hasCalls ? "toolUse" : "stop",
    timestamp,
  };
}

/**
 * Our history -> pi `Context`. `timestamp` is stamped monotonically so replays
 * are deterministic (pi only uses it for ordering/diagnostics).
 */
export function toPiContext(
  system: string,
  messages: readonly NativeMessage[],
  tools: readonly NativeToolDef[],
  target: PiTargetIdentity,
  baseTimestamp = 0,
): Context {
  const toolNames = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const b of m.content) if (b.type === "tool_use") toolNames.set(b.id, b.name);
  }
  const out: Message[] = [];
  const idMap = new Map<string, string>();
  let ts = baseTimestamp;
  for (const m of messages) {
    if (m.role === "assistant") {
      const converted = assistantToPi(m, target, ++ts, idMap);
      if (converted) out.push(converted);
      continue;
    }
    const results: ToolResultMessage[] = [];
    const parts: Array<TextContent | ImageContent> = [];
    for (const b of m.content) {
      if (b.type === "tool_result") {
        const name = toolNames.get(b.tool_use_id);
        if (name === undefined) {
          parts.push({ type: "text", text: `[tool result for unknown call ${b.tool_use_id}${b.is_error ? " (error)" : ""}]\n${b.content}` });
        } else {
          results.push({
            role: "toolResult",
            toolCallId: idMap.get(b.tool_use_id) ?? b.tool_use_id,
            toolName: name,
            content: [{ type: "text", text: b.content }],
            isError: b.is_error === true,
            timestamp: ++ts,
          });
        }
      } else if (b.type === "text") {
        if (b.text.length > 0) parts.push({ type: "text", text: b.text });
      } else if (b.type === "image") {
        parts.push(toImage(b));
      }
      // tool_use on a user turn is invalid; dropped.
    }
    // Tool results must directly follow the assistant turn that issued them.
    out.push(...results);
    if (parts.length > 0) {
      const user: UserMessage = { role: "user", content: parts, timestamp: ++ts };
      out.push(user);
    }
  }
  return { systemPrompt: system, messages: out, ...(tools.length > 0 ? { tools: toPiTools(tools) } : {}) };
}

export function mapPiStopReason(reason: StopReason, hasToolCalls: boolean): NativeRuntimeResult["stopReason"] {
  switch (reason) {
    case "toolUse": return "tool_use";
    case "length": return "max_tokens";
    case "stop": return hasToolCalls ? "tool_use" : "end_turn";
    default: return "error"; // error | aborted | pending | deferred
  }
}

/**
 * pi `Usage.input` EXCLUDES cache reads/writes (verified for every api module);
 * our `inputTokens` is the TOTAL prompt (see `readCacheUsage`).
 */
export function mapPiUsage(usage: Usage): NonNullable<NativeRuntimeResult["usage"]> {
  const cacheRead = usage.cacheRead || 0;
  const cacheWrite = usage.cacheWrite || 0;
  return {
    inputTokens: (usage.input || 0) + cacheRead + cacheWrite,
    outputTokens: usage.output || 0,
    ...(cacheRead > 0 ? { cachedInputTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

export interface PiConvertResult {
  content: NativeContentBlock[];
  thinking: string;
  providerRaw?: ProviderRawOutput;
  /** tool_use id -> pi `argumentsError` for calls whose streamed JSON never parsed. */
  argumentErrors: Record<string, string>;
}

function needsRaw(block: PiAssistantBlock): boolean {
  if (block.type === "thinking") return true;
  if (block.type === "text") return block.textSignature !== undefined;
  return block.thoughtSignature !== undefined || block.namespace !== undefined;
}

/** pi assistant message -> our blocks (+ the opaque sidecar when something would otherwise be lost). */
export function fromPiAssistant(message: AssistantMessage, target: PiTargetIdentity): PiConvertResult {
  const content: NativeContentBlock[] = [];
  const argumentErrors: Record<string, string> = {};
  let thinking = "";
  for (const block of message.content) {
    if (block.type === "text") {
      content.push({ type: "text", text: block.text });
    } else if (block.type === "toolCall") {
      const call: ToolCall = block;
      content.push({ type: "tool_use", id: call.id, name: call.name, input: (call.arguments ?? {}) as Record<string, unknown> });
      if (call.argumentsError) argumentErrors[call.id] = call.argumentsError;
    } else if (block.type === "thinking") {
      // Redacted thinking has no readable text; only the raw sidecar keeps it.
      if (!block.redacted) thinking += block.thinking;
    }
  }
  const providerRaw: ProviderRawOutput | undefined = message.content.some(needsRaw)
    ? { ...piRawIdentity(target), output: JSON.parse(JSON.stringify(message.content)) as unknown[] }
    : undefined;
  return { content, thinking: thinking.trim(), argumentErrors, ...(providerRaw ? { providerRaw } : {}) };
}
