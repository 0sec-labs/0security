import { AsyncLocalStorage } from "node:async_hooks";
import type { RuntimeResult } from "../types.js";

/**
 * Explicit output bound used on every provider route that accepts one.
 * ChatGPT Codex OAuth rejects an explicit Responses cap; callers that require
 * a hard monetary ceiling must reject that route before making a request.
 */
export const NATIVE_COMPLETION_TOKEN_LIMIT = 8192;

/** Hard upper bound for `ZERO_MAX_COMPLETION_TOKENS`; larger values are clamped. */
export const MAX_COMPLETION_TOKEN_LIMIT = 131_072;

const warnedInvalidCompletionLimits = new Set<string>();
const completionCap = new AsyncLocalStorage<number>();

/**
 * Run `fn` (and everything it awaits) with a tighter output cap than the runtime's own: every request it makes asks the
 * provider for at most `cap` tokens. The cap can only lower the limit. For a caller that must bound the cost of one call.
 */
export function withCompletionCap<T>(cap: number, fn: () => T): T {
  if (!Number.isSafeInteger(cap) || cap < 1) throw new Error("A completion cap is a positive whole number of tokens.");
  return completionCap.run(cap, fn);
}

/**
 * Effective completion-token cap. Read per call so `config.env` overrides and
 * late env changes apply. `ZERO_MAX_COMPLETION_TOKENS` must be a plain positive
 * decimal integer; it is clamped to MAX_COMPLETION_TOKEN_LIMIT and, when the
 * model's own output maximum is known, to that. Invalid values fall back to the
 * default with a one-time warning (the raw value is never printed).
 */
export function completionTokenLimit(env: Readonly<Record<string, string | undefined>> = process.env, modelMax?: number): number {
  const raw = env["ZERO_MAX_COMPLETION_TOKENS"];
  let limit = NATIVE_COMPLETION_TOKEN_LIMIT;
  if (raw !== undefined && raw.trim() !== "") {
    const text = raw.trim();
    const parsed = /^\d{1,15}$/.test(text) ? Number(text) : Number.NaN;
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      limit = Math.min(parsed, MAX_COMPLETION_TOKEN_LIMIT);
    } else if (!warnedInvalidCompletionLimits.has("invalid")) {
      warnedInvalidCompletionLimits.add("invalid");
      process.stderr.write(`warning: ignoring invalid ZERO_MAX_COMPLETION_TOKENS (expected a positive integer); using ${NATIVE_COMPLETION_TOKEN_LIMIT}.\n`);
    }
  }
  if (modelMax !== undefined && Number.isSafeInteger(modelMax) && modelMax > 0) limit = Math.min(limit, modelMax);
  const scoped = completionCap.getStore();
  return scoped === undefined ? limit : Math.min(limit, scoped);
}

/** Test hook: forget which warnings were already emitted. */
export function resetCompletionTokenLimitWarnings(): void {
  warnedInvalidCompletionLimits.clear();
}
/** Provider usage must contain genuine, bounded integer token counts. */
export function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Invalid cache metadata cannot earn a discount; retain full-price input. */
function readResponsesCachedTokens(usage: Record<string, unknown>): { cachedInputTokens?: number } {
  const details = usage.input_tokens_details as Record<string, unknown> | undefined;
  const cached = details?.cached_tokens;
  return isTokenCount(cached) && cached > 0 && isTokenCount(usage.input_tokens) && cached <= usage.input_tokens
    ? { cachedInputTokens: cached } : {};
}
export function readResponsesUsage(raw: unknown): RuntimeResult["usage"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const usage = raw as Record<string, unknown>;
  if (!isTokenCount(usage.input_tokens) || !isTokenCount(usage.output_tokens)) return undefined;
  return { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, ...readResponsesCachedTokens(usage) };
}
export function readChatUsage(raw: unknown): RuntimeResult["usage"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const usage = raw as Record<string, unknown>;
  if (!isTokenCount(usage.prompt_tokens) || !isTokenCount(usage.completion_tokens)) return undefined;
  return {
    inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens,
    ...readResponsesCachedTokens({ input_tokens: usage.prompt_tokens, input_tokens_details: usage.prompt_tokens_details }),
  };
}
