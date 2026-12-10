/**
 * Pure converters between 0security native messages/tools/results and the
 * Roder NDJSON / WASM wire payload types.
 *
 * `providerRaw` sidecars carry the `"roder:"` prefix so they are never confused
 * with `"pi-ai:"` or bare `"openai"` sidecars, and are validated for exact
 * `(provider, model, wireApi)` identity plus visible text/tool_use consistency
 * (compaction-safe and model-switch-safe).
 */
import type {
  NativeContentBlock,
  NativeMessage,
  NativeRuntimeResult,
  NativeToolDef,
  ProviderRawOutput,
} from "../types.js";
import type {
  RoderDoneEvent,
  RoderProviderRawOutput,
  RoderUsageSnapshot,
  RoderWireContentBlock,
  RoderWireMessage,
  RoderWireToolDef,
} from "./client.js";

export interface RoderTargetIdentity {
  provider: string;
  api: string;
  model: string;
}

export const RODER_RAW_PROVIDER_PREFIX = "roder:";

export function roderRawIdentity(
  target: RoderTargetIdentity,
): Pick<ProviderRawOutput, "provider" | "model" | "wireApi"> {
  return {
    provider: `${RODER_RAW_PROVIDER_PREFIX}${target.provider}`,
    model: target.model,
    wireApi: target.api,
  };
}

function visibleText(blocks: readonly NativeContentBlock[]): string {
  return blocks
    .filter((b): b is Extract<NativeContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("");
}

function toolUseIds(blocks: readonly NativeContentBlock[]): string[] {
  return blocks.flatMap((b) => (b.type === "tool_use" ? [b.id] : []));
}

function extractRawToolIds(output: readonly unknown[]): string[] {
  const ids: string[] = [];
  let geminiCallCounter = 0;
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const type = typeof obj.type === "string" ? obj.type : undefined;
    if (type === "tool_use" || type === "toolCall") {
      if (typeof obj.id === "string") ids.push(obj.id);
    } else if (type === "function_call" || type === "custom_tool_call") {
      const id =
        typeof obj.call_id === "string"
          ? obj.call_id
          : typeof obj.id === "string"
            ? obj.id
            : undefined;
      if (id) ids.push(id);
    } else if (obj.functionCall && typeof obj.functionCall === "object") {
      const fc = obj.functionCall as Record<string, unknown>;
      if (typeof fc.name === "string") {
        geminiCallCounter += 1;
        const id =
          typeof fc.id === "string" && fc.id.length > 0 ? fc.id : `gemini_call_${geminiCallCounter}`;
        ids.push(id);
      }
    }
  }
  return ids;
}

function extractRawText(output: readonly unknown[]): string {
  let out = "";
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const type = typeof obj.type === "string" ? obj.type : undefined;
    if (type === "text") {
      if (typeof obj.text === "string") out += obj.text;
    } else if (type === "message") {
      if (Array.isArray(obj.content)) {
        for (const part of obj.content) {
          if (!part || typeof part !== "object") continue;
          const p = part as Record<string, unknown>;
          if ((p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
            out += p.text;
          }
        }
      }
    } else if (type === undefined && typeof obj.text === "string") {
      const isThought = obj.thought === true || typeof obj.thought === "string";
      if (!isThought) out += obj.text;
    }
  }
  return out;
}

/**
 * Validate an assistant message's `providerRaw` sidecar against `target` and
 * visible content. Ignores foreign sidecars (`"pi-ai:*"`, bare `"openai"`, etc.),
 * model switches, and compacted/edited assistant turns.
 */
function replayableRaw(
  message: NativeMessage,
  target: RoderTargetIdentity,
): RoderProviderRawOutput | undefined {
  if (message.role !== "assistant") return undefined;
  const raw = message.providerRaw;
  if (!raw) return undefined;
  const id = roderRawIdentity(target);
  if (raw.provider !== id.provider || raw.model !== id.model || raw.wireApi !== id.wireApi) {
    return undefined;
  }
  if (!Array.isArray(raw.output)) return undefined;
  const rawIds = extractRawToolIds(raw.output);
  const nativeIds = toolUseIds(message.content);
  if (rawIds.length !== nativeIds.length || rawIds.some((x, i) => x !== nativeIds[i])) {
    return undefined;
  }
  const rawText = extractRawText(raw.output);
  if (rawText !== visibleText(message.content)) {
    return undefined;
  }
  return {
    provider: target.provider,
    model: target.model,
    wire_api: target.api,
    output: raw.output,
  };
}

export function toRoderTools(tools: readonly NativeToolDef[]): RoderWireToolDef[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.input_schema,
  }));
}

function toWireBlock(block: NativeContentBlock): RoderWireContentBlock {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "image":
      return {
        type: "image",
        media_type: block.mediaType,
        data: block.data,
        ...(block.name !== undefined ? { name: block.name } : {}),
      };
    case "tool_use":
      return { type: "tool_use", id: block.id, name: block.name, input: block.input ?? {} };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: block.tool_use_id,
        content: block.content,
        is_error: block.is_error === true,
      };
  }
}

export function toRoderMessages(
  messages: readonly NativeMessage[],
  target: RoderTargetIdentity,
): RoderWireMessage[] {
  return messages.map((msg) => {
    const raw = replayableRaw(msg, target);
    return {
      role: msg.role,
      content: msg.content.map(toWireBlock),
      ...(raw ? { provider_raw: raw } : {}),
    };
  });
}

export function mapRoderStopReason(
  raw: string | undefined,
  hasToolCalls: boolean,
): NativeRuntimeResult["stopReason"] {
  switch (raw) {
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "max_tokens";
    case "end_turn":
      return hasToolCalls ? "tool_use" : "end_turn";
    case "error":
      return "error";
    default:
      return hasToolCalls ? "tool_use" : "end_turn";
  }
}

/**
 * Roder normalizes `UsageSnapshot.input_tokens` to equal total prompt tokens
 * (uncached + cache reads + cache writes).
 */
export function mapRoderUsage(
  usage: RoderUsageSnapshot,
): NonNullable<NativeRuntimeResult["usage"]> {
  const cached = usage.cached_input_tokens || 0;
  const cacheWrite = usage.cache_write_tokens || 0;
  return {
    inputTokens: usage.input_tokens || 0,
    outputTokens: usage.output_tokens || 0,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

function fromWireBlock(block: RoderWireContentBlock): NativeContentBlock {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "image":
      return {
        type: "image",
        mediaType: block.media_type,
        data: block.data,
        ...(block.name !== undefined ? { name: block.name } : {}),
      };
    case "tool_use":
      return { type: "tool_use", id: block.id, name: block.name, input: block.input ?? {} };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: block.tool_use_id,
        content: block.content,
        ...(block.is_error ? { is_error: true } : {}),
      };
  }
}

export interface RoderConvertResult {
  content: NativeContentBlock[];
  stopReason: NativeRuntimeResult["stopReason"];
  usage?: NonNullable<NativeRuntimeResult["usage"]>;
  providerRaw?: ProviderRawOutput;
}

export function fromRoderResult(
  done: RoderDoneEvent,
  target: RoderTargetIdentity,
): RoderConvertResult {
  const content = done.content.map(fromWireBlock);
  const hasToolCalls = content.some((b) => b.type === "tool_use");
  const stopReason = mapRoderStopReason(done.stop_reason, hasToolCalls);
  const usage = done.usage ? mapRoderUsage(done.usage) : undefined;
  const providerRaw: ProviderRawOutput | undefined = done.provider_raw
    ? {
        ...roderRawIdentity(target),
        output: done.provider_raw.output,
      }
    : undefined;
  return {
    content,
    stopReason,
    ...(usage ? { usage } : {}),
    ...(providerRaw ? { providerRaw } : {}),
  };
}
