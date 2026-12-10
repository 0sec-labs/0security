/**
 * Provider usage receipts for the OpenAI wires pi streams natively (Responses and chat completions). pi coerces a
 * missing or malformed `usage` into numbers (zeros, or string concatenation for a string count), which would turn an
 * unknown receipt into a billed-looking one. The raw terminal usage is read off the stream as it passes and validated
 * with the same bounded-integer rules the default client always applied: invalid means unknown, invalid cache
 * metadata earns no discount.
 */
import { calculateCost } from "@earendil-works/pi-ai/models";
import type { Api, Model } from "@earendil-works/pi-ai";
import { readChatUsage, readResponsesUsage } from "../providers/usage-parsing.js";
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

/** One call's observer: `wrap` the dispatching fetch, then read the last terminal receipt of the final attempt. */
export function createUsageObserver(retainCompaction = false): { wrap: (base: typeof fetch) => typeof fetch; observed: () => UsageObservation | undefined } {
  let observed: UsageObservation | undefined;
  const wrap = (base: typeof fetch): typeof fetch => (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await base(input, init);
    if ((init?.method ?? "GET").toUpperCase() !== "POST") return response;
    // A response that never reports usage is unknown, not zero: pi would otherwise coerce it to a billed-looking 0/0.
    observed = { usage: undefined };
    return observeSseEvents(response, (event) => {
      const envelope = event.response;
      if ((event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed") && envelope && typeof envelope === "object" && !Array.isArray(envelope)) {
        const { usage, output } = envelope as { usage?: unknown; output?: unknown };
        observed = { usage: readResponsesUsage(usage), terminal: true, ...(retainCompaction && event.type === "response.completed" && Array.isArray(output) ? { completedOutput: output } : {}) };
      } else if (Array.isArray(event.choices) && event.usage !== undefined && event.usage !== null) {
        observed = { usage: readChatUsage(event.usage) };
      }
    });
  }) as typeof fetch;
  return { wrap, observed: () => observed };
}
