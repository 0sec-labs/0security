/**
 * Provider usage receipts for Responses, Chat Completions, and bounded Messages and Gemini. Pi can coerce a
 * missing or malformed `usage` into numbers (zeros, or string concatenation for a string count), which would turn an
 * unknown receipt into a billed-looking one. The raw terminal usage is read off the stream as it passes and validated
 * with the same bounded-integer rules the default client always applied: invalid means unknown, invalid cache
 * metadata earns no discount.
 */
import { calculateCost } from "@earendil-works/pi-ai/models";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isTokenCount, readChatUsage, readResponsesUsage } from "../providers/usage-parsing.js";
import type { NativeRuntimeResult } from "../types.js";
import { observeSseEvents } from "./access-program.js";

export interface UsageObservation {
  usage: NativeRuntimeResult["usage"];
  completedOutput?: unknown[];
  terminal?: true;
}

/** Price a validated terminal receipt when the provider parser stopped before calculating usage cost. */
export function priceTerminalUsage(model: Model<Api>, usage: NonNullable<UsageObservation["usage"]>): number {
  const cacheRead = usage.cachedInputTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  return calculateCost(model, {
    input: usage.inputTokens - cacheRead - cacheWrite,
    output: usage.outputTokens,
    cacheRead,
    cacheWrite,
    totalTokens: usage.inputTokens + usage.outputTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }).total;
}

/** The api modules this applies to: the ones whose usage pi would otherwise coerce. */
export const USAGE_RECEIPT_APIS: ReadonlySet<string> = new Set(["openai-responses", "openai-completions"]);

/** The generic Responses SDK needs an explicit completion type for Codex's done alias. */
export function normalizeCodexSse(response: Response): Response {
  if (!response.ok || !response.body || !response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) return response;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  const line = (value: string): string => {
    if (value.length > 8 * 1024 * 1024) throw new Error("Codex SSE line exceeds response limit");
    if (!value.startsWith("data:") || !value.includes('"response.done"')) return value;
    try {
      const event = JSON.parse(value.slice(5));
      const status = event?.response?.status;
      if (event?.type === "response.done" && (status === "completed" || status === "incomplete" || status === "failed")) {
        return `data: ${JSON.stringify({ ...event, type: `response.${status}` })}${value.endsWith("\r") ? "\r" : ""}`;
      }
    } catch { /* Leave unreadable events for the SDK to reject. */ }
    return value;
  };
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      if (pending.length > 8 * 1024 * 1024) throw new Error("Codex SSE line exceeds response limit");
      if (lines.length) controller.enqueue(encoder.encode(`${lines.map(line).join("\n")}\n`));
    },
    flush(controller) {
      const tail = pending + decoder.decode();
      if (tail) controller.enqueue(encoder.encode(line(tail)));
    },
  }));
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

function readMessagesUsage(usage: Record<string, unknown>): UsageObservation["usage"] {
  const { input_tokens: input, output_tokens: output } = usage;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  if (!isTokenCount(input) || !isTokenCount(output) || !isTokenCount(cacheRead) || !isTokenCount(cacheWrite)) return undefined;
  const totalInput = input + cacheRead + cacheWrite;
  if (!isTokenCount(totalInput)) return undefined;
  return {
    inputTokens: totalInput, outputTokens: output,
    ...(cacheRead > 0 ? { cachedInputTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

function readGeminiUsage(raw: unknown): UsageObservation["usage"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { promptTokenCount: prompt, candidatesTokenCount: candidates, thoughtsTokenCount: thoughts = 0,
    toolUsePromptTokenCount: toolInput = 0, cachedContentTokenCount: cached, totalTokenCount: total } = raw as Record<string, unknown>;
  const candidateTokens = candidates === undefined && isTokenCount(total) ? 0 : candidates;
  if (!isTokenCount(prompt) || !isTokenCount(candidateTokens) || !isTokenCount(thoughts) || !isTokenCount(toolInput)) return undefined;
  const inputTokens = prompt + toolInput;
  const outputTokens = candidateTokens + thoughts;
  const computedTotal = inputTokens + outputTokens;
  if (!isTokenCount(computedTotal) || (total !== undefined && total !== computedTotal)) return undefined;
  return { inputTokens, outputTokens, ...(isTokenCount(cached) && cached > 0 && cached <= prompt ? { cachedInputTokens: cached } : {}) };
}

/** One call's observer: `wrap` the dispatching fetch, then read the last terminal receipt of the final attempt. */
export function createUsageObserver(retainCompaction = false, boundedWire?: "messages" | "gemini", requireChatDone = false): { wrap: (base: typeof fetch) => typeof fetch; observed: () => UsageObservation | undefined } {
  let observed: UsageObservation | undefined;
  const wrap = (base: typeof fetch): typeof fetch => (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await base(input, init);
    if ((init?.method ?? "GET").toUpperCase() !== "POST") return response;
    // A response that never reports usage is unknown, not zero: pi would otherwise coerce it to a billed-looking 0/0.
    observed = { usage: undefined };
    let messageUsage: Record<string, unknown> | undefined;
    let geminiFinished = false;
    let chatUsage: UsageObservation["usage"];
    return observeSseEvents(response, (event) => {
      if (boundedWire === "gemini") {
        const candidate = Array.isArray(event.candidates) && event.candidates.length === 1 ? event.candidates[0] : undefined;
        const finish = candidate?.finishReason;
        geminiFinished ||= typeof finish === "string" && finish.length > 0 && finish !== "FINISH_REASON_UNSPECIFIED";
        if (geminiFinished && (finish || event.usageMetadata !== undefined)) {
          observed = { usage: readGeminiUsage(event.usageMetadata), terminal: true };
        }
        return;
      }
      if (boundedWire === "messages") {
        if (event.type === "message_start") {
          const initial = (event.message as { usage?: Record<string, unknown> } | undefined)?.usage;
          messageUsage = { input_tokens: initial?.input_tokens, cache_read_input_tokens: initial?.cache_read_input_tokens,
            cache_creation_input_tokens: initial?.cache_creation_input_tokens };
        } else if (event.type === "message_delta" && messageUsage) {
          const delta = event.usage as Record<string, unknown> | undefined;
          messageUsage = {
            input_tokens: delta?.input_tokens ?? messageUsage.input_tokens,
            cache_read_input_tokens: delta?.cache_read_input_tokens ?? messageUsage.cache_read_input_tokens,
            cache_creation_input_tokens: delta?.cache_creation_input_tokens ?? messageUsage.cache_creation_input_tokens,
            output_tokens: delta?.output_tokens,
          };
        } else if (event.type === "message_stop") {
          observed = { usage: messageUsage && readMessagesUsage(messageUsage), terminal: true };
        }
        return;
      }
      const envelope = event.response;
      if ((event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed") && envelope && typeof envelope === "object" && !Array.isArray(envelope)) {
        const { usage, output } = envelope as { usage?: unknown; output?: unknown };
        observed = { usage: readResponsesUsage(usage), terminal: true, ...(retainCompaction && event.type === "response.completed" && Array.isArray(output) ? { completedOutput: output } : {}) };
      } else if (Array.isArray(event.choices) && event.usage !== undefined && event.usage !== null) {
        chatUsage = readChatUsage(event.usage);
        if (!requireChatDone) observed = { usage: chatUsage };
      }
    }, requireChatDone ? () => { observed = { usage: chatUsage, terminal: true }; } : undefined);
  }) as typeof fetch;
  return { wrap, observed: () => observed };
}
