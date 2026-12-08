import { features } from "../../config/features.js";
import { MESSAGE_CACHE_BREAKPOINTS, planMessageBreakpoints, providerSupportsPromptCache, readCacheUsage, withCacheControl, type WireBlock } from "../prompt-cache.js";
import { type NativeContentBlock, type NativeMessage, type NativeRuntimeResult, type NativeStreamCallbacks, type NativeToolDef, type RuntimeResult } from "../types.js";
import { type ApiProvider, type WireApi } from "./provider-config.js";
import { isWireBlockArray } from "./usage-parsing.js";

export function buildLegacyAnthropicBody(input: {
  model: string;
  completionLimit: number;
  thinkingField: Record<string, unknown>;
  systemPrompt: string;
  prompt: string;
}): string {
  // Anthropic Messages API format (also serves the z-ai/GLM and
  // kimi/Moonshot providers — see `isAnthropicWire`).
  return JSON.stringify({
    model: input.model,
    max_tokens: input.completionLimit,
    ...input.thinkingField,
    ...(input.systemPrompt ? { system: input.systemPrompt } : {}),
    messages: [{ role: "user", content: input.prompt }],
  });
}

export function parseLegacyAnthropicResponse(json: Record<string, unknown>): { text: string; usage?: RuntimeResult["usage"] } {
  // Anthropic Messages response (also z-ai/GLM + kimi/Moonshot).
  const blocks = json.content as Array<{ type: string; text: string }> | undefined;
  const text =
    blocks
      ?.filter((b: { type: string }) => b.type === "text")
      .map((b: { text: string }) => b.text)
      .join("\n") ?? "";
  const usage = readCacheUsage(json.usage);
  return { text, usage };
}

export function buildNativeAnthropicBody(input: {
  provider: ApiProvider;
  model: string;
  wireApi: WireApi;
  completionLimit: number;
  thinkingField: Record<string, unknown>;
  system: string;
  messages: NativeMessage[];
  tools: NativeToolDef[];
}): Record<string, unknown> {
  // Anthropic Messages API format (also serves the z-ai/GLM and
  // kimi/Moonshot providers — see `isAnthropicWire`).
  const replayedRawMessageIndexes = new Set<number>();
  const apiMessages: Array<{ role: string; content: WireBlock[] }> = input.messages.map((m, index) => {
    // Anthropic requires an assistant turn containing thinking or
    // redacted_thinking to be echoed back EXACTLY as received. Rebuilding
    // it from visible text/tool blocks drops the signature and 400s on the
    // next tool-use turn. The full response content array keeps each
    // thinking block adjacent to the text/tool_use item it produced.
    if (
      features.retainedReasoning
      && m.role === "assistant"
      && m.providerRaw
      && m.providerRaw.provider === input.provider
      && m.providerRaw.model === input.model
      && m.providerRaw.wireApi === input.wireApi
      && m.providerRaw.output.length > 0
      && isWireBlockArray(m.providerRaw.output)
    ) {
      replayedRawMessageIndexes.add(index);
      return { role: m.role, content: m.providerRaw.output };
    }

    return {
      role: m.role,
      content: m.content.map((block): WireBlock => {
        if (block.type === "text") return { type: "text", text: block.text };
        if (block.type === "image") return { type: "image", source: { type: "base64", media_type: block.mediaType, data: block.data } };
        if (block.type === "tool_use") {
          return { type: "tool_use", id: block.id, name: block.name, input: block.input };
        }
        if (block.type === "tool_result") {
          return {
            type: "tool_result",
            tool_use_id: block.tool_use_id,
            content: block.content,
            ...(block.is_error ? { is_error: true } : {}),
          };
        }
        // Unreachable for the current block union (`block` narrows to
        // `never` here); kept as the original passthrough so an added
        // block kind degrades to "sent as-is" rather than being dropped.
        return block;
      }),
    };
  });

  // ── Prompt caching ──
  // Only Anthropic (and explicitly opted-in Anthropic-compatible
  // endpoints) get `cache_control`. This branch is the ONLY one that can
  // emit it: the OpenAI chat-completions and Responses branches above
  // build their bodies independently and never reach this code, so the
  // Azure / OpenAI / Codex / OpenRouter wires are structurally incapable
  // of receiving an Anthropic-shaped field.
  const cacheEnabled =
    features.promptCache && providerSupportsPromptCache(input.provider);

  for (const index of cacheEnabled
    ? planMessageBreakpoints(apiMessages, MESSAGE_CACHE_BREAKPOINTS)
    : []) {
    // `cache_control` would mutate a replayed assistant turn and violate
    // Anthropic's "echo exactly as received" signature contract. Keep the
    // stable system breakpoint and other message breakpoints; skip only
    // the opaque replayed turn.
    if (replayedRawMessageIndexes.has(index)) continue;
    // Mark the message's LAST block so the cached prefix covers it whole.
    // Breakpoints are recomputed from the current array on every call and
    // never carried across turns — which is exactly what makes recovery
    // from `native-loop`'s compaction automatic: compaction rewrites the
    // transcript and voids these entries, and the next call simply plans
    // fresh breakpoints over the rewritten history.
    const blocks = apiMessages[index]?.content;
    const lastBlock = blocks?.length ? blocks[blocks.length - 1] : undefined;
    if (blocks && lastBlock) blocks[blocks.length - 1] = withCacheControl(lastBlock);
  }

  const body: Record<string, unknown> = {
    model: input.model,
    max_tokens: input.completionLimit,
    ...input.thinkingField,
    // The remaining breakpoint goes on the system prompt. Because the
    // wire renders `tools` → `system` → `messages`, one marker here
    // caches the tool schemas AND the system prompt together — the
    // largest, most static span in the request, and the one that never
    // changes for the lifetime of an agent session. Sent as a block array
    // (the only shape that accepts `cache_control`) when caching is on,
    // and left as a plain string otherwise so non-caching providers see a
    // byte-identical body to before this change.
    system: cacheEnabled
      ? [withCacheControl({ type: "text", text: input.system })]
      : input.system,
    messages: apiMessages,
  };

  if (input.tools.length > 0) {
    body.tools = input.tools;
  }

  return body;
}

export function parseNativeAnthropicResponse(
  json: Record<string, unknown>,
  input: {
    provider: ApiProvider;
    model: string;
    wireApi: WireApi;
    callbacks?: NativeStreamCallbacks;
    logCacheUsage: (usage: NativeRuntimeResult["usage"]) => void;
  },
): {
  content: NativeContentBlock[];
  stopReason: "end_turn" | "tool_use" | "max_tokens";
  usage?: NativeRuntimeResult["usage"];
  providerRaw?: NativeRuntimeResult["providerRaw"];
} {
  // Anthropic format (also serves the z-ai/GLM and kimi/Moonshot
  // providers — see `isAnthropicWire`).
  const rawBlocks = (json.content ?? []) as Array<Record<string, unknown>>;
  const hasAnthropicThinking = rawBlocks.some(
    (block) => block.type === "thinking" || block.type === "redacted_thinking",
  );
  let providerRaw: NativeRuntimeResult["providerRaw"];
  // Claude signs its thinking blocks and requires the complete assistant
  // content array to return untouched on the next turn. Keep that opaque
  // sidecar only for the real Anthropic provider; GLM's documented
  // contract does not require echoing its thinking blocks.
  if (
    features.retainedReasoning
    && input.provider === "anthropic"
    && hasAnthropicThinking
  ) {
    providerRaw = {
      provider: input.provider,
      model: input.model,
      wireApi: input.wireApi,
      output: rawBlocks,
    };
  }
  // Surface visible thinking to the UI, then keep it out of
  // NativeContentBlock. Claude's opaque raw assistant turn stays in
  // providerRaw; GLM's thinking is intentionally not retained.
  if (input.callbacks?.onThinking) {
    const thinkingText = rawBlocks
      .filter((b) => b.type === "thinking")
      .map((b) => (typeof b.thinking === "string" ? b.thinking : ""))
      .join("")
      .trim();
    if (thinkingText) input.callbacks.onThinking(thinkingText);
  }
  const content: NativeContentBlock[] = rawBlocks
    .filter((block) => block.type !== "thinking" && block.type !== "redacted_thinking")
    .map((block: Record<string, unknown>) => {
      if (block.type === "text") {
        return { type: "text", text: block.text as string };
      }
      if (block.type === "tool_use") {
        return {
          type: "tool_use",
          id: block.id as string,
          name: block.name as string,
          input: block.input as Record<string, unknown>,
        };
      }
      return { type: "text", text: JSON.stringify(block) };
    });

  const stopReason = json.stop_reason === "tool_use" ? "tool_use" as const
    : json.stop_reason === "max_tokens" ? "max_tokens" as const
    : "end_turn" as const;

  let usage: NativeRuntimeResult["usage"];
  // `readCacheUsage` re-adds the cached spans that Anthropic subtracts
  // out of `input_tokens`, so `inputTokens` keeps meaning "total prompt
  // tokens" whether or not caching is active — see prompt-cache.ts.
  if (json.usage) {
    usage = readCacheUsage(json.usage);
    input.logCacheUsage(usage);
  }

  return { content, stopReason, usage, providerRaw };
}
