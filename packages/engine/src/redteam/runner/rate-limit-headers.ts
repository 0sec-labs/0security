/**
 * Reads the rate-limit headers an endpoint sends with its answers into a small signal the limiter adapts to. Understands the
 * OpenAI-style `x-ratelimit-*-requests|tokens` headers (also sent by Azure and most OpenAI-compatible servers), Anthropic's
 * `anthropic-ratelimit-*` headers, and the generic `ratelimit-*` / `x-ratelimit-*` ones. Pure: the clock is a parameter.
 */

/** What one answer said about the endpoint's rate limit. Every field is optional; an answer with no such headers gives none. */
export interface RateLimitSignal {
  /** True when the answer was a rate-limit refusal (HTTP 429). */
  limited?: boolean;
  remainingRequests?: number;
  limitRequests?: number;
  remainingTokens?: number;
  limitTokens?: number;
  /** Milliseconds from now until the window resets (the soonest reset named), or the server's Retry-After on a 429. */
  resetMs?: number;
}

type HeaderSource = { get(name: string): string | null } | undefined;

/** Longest reset or Retry-After taken from a header: a day. A larger value is treated as garbage. */
const MAX_RESET_MS = 86_400_000;

const count = (headers: NonNullable<HeaderSource>, names: readonly string[]): number | undefined => {
  for (const name of names) {
    const raw = headers.get(name)?.trim();
    if (raw && /^\d{1,12}$/.test(raw)) return Number(raw);
  }
  return undefined;
};

/** OpenAI-style durations: "1s", "6m0s", "20ms", "1h2m3.5s". */
const parseDuration = (text: string): number | undefined => {
  if (!/^(\d+(\.\d+)?(h|ms|m|s))+$/.test(text)) return undefined;
  let total = 0;
  for (const part of text.matchAll(/(\d+(?:\.\d+)?)(h|ms|m|s)/g)) {
    const value = Number(part[1]);
    total += part[2] === "h" ? value * 3_600_000 : part[2] === "m" ? value * 60_000 : part[2] === "s" ? value * 1000 : value;
  }
  return total;
};

/** A reset value in any of the shapes in use: a duration, seconds from now, epoch seconds, or a date. Undefined when unreadable. */
export function parseResetMs(value: string | null | undefined, nowMs: number = Date.now()): number | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > 64) return undefined;
  let ms: number | undefined;
  if (/^\d+(\.\d+)?$/.test(text)) {
    const n = Number(text);
    // Large bare numbers are epoch seconds (some servers send the reset as a Unix time); small ones are seconds from now.
    ms = n > 1_000_000_000 ? n * 1000 - nowMs : n * 1000;
  } else {
    ms = parseDuration(text);
    if (ms === undefined && /[-:T]/.test(text)) { const at = Date.parse(text); if (Number.isFinite(at)) ms = at - nowMs; }
  }
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  ms = Math.max(0, Math.round(ms));
  return ms > MAX_RESET_MS ? undefined : ms;
}

/** Reads the rate-limit headers of one answer. Undefined when it sent none of them. */
export function rateLimitFromHeaders(headers: HeaderSource, nowMs: number = Date.now()): RateLimitSignal | undefined {
  if (!headers || typeof headers.get !== "function") return undefined;
  const signal: RateLimitSignal = {};
  const set = <K extends keyof RateLimitSignal>(key: K, value: RateLimitSignal[K] | undefined): void => { if (value !== undefined) signal[key] = value; };
  set("remainingRequests", count(headers, ["x-ratelimit-remaining-requests", "anthropic-ratelimit-requests-remaining", "x-ratelimit-remaining", "ratelimit-remaining"]));
  set("limitRequests", count(headers, ["x-ratelimit-limit-requests", "anthropic-ratelimit-requests-limit", "x-ratelimit-limit", "ratelimit-limit"]));
  set("remainingTokens", count(headers, ["x-ratelimit-remaining-tokens", "anthropic-ratelimit-tokens-remaining"]));
  set("limitTokens", count(headers, ["x-ratelimit-limit-tokens", "anthropic-ratelimit-tokens-limit"]));
  // The reset that matters is the one of the window that is running out; when both are named, the soonest one of an exhausted window wins.
  const resets: { ms: number; exhausted: boolean }[] = [];
  const reset = (names: readonly string[], remaining: number | undefined): void => {
    for (const name of names) { const ms = parseResetMs(headers.get(name), nowMs); if (ms !== undefined) { resets.push({ ms, exhausted: remaining === 0 }); return; } }
  };
  reset(["x-ratelimit-reset-requests", "anthropic-ratelimit-requests-reset", "x-ratelimit-reset", "ratelimit-reset"], signal.remainingRequests);
  reset(["x-ratelimit-reset-tokens", "anthropic-ratelimit-tokens-reset"], signal.remainingTokens);
  const exhausted = resets.filter(r => r.exhausted);
  const pick = (exhausted.length ? exhausted : resets).map(r => r.ms);
  if (pick.length) signal.resetMs = Math.min(...pick);
  return Object.keys(signal).length ? signal : undefined;
}

/** The smallest share of a window left (0 to 1) among the windows that name both a remaining count and a limit. */
export function remainingRatio(signal: RateLimitSignal): number | undefined {
  const ratios: number[] = [];
  if (signal.remainingRequests !== undefined && signal.limitRequests) ratios.push(signal.remainingRequests / signal.limitRequests);
  if (signal.remainingTokens !== undefined && signal.limitTokens) ratios.push(signal.remainingTokens / signal.limitTokens);
  return ratios.length ? Math.max(0, Math.min(1, ...ratios)) : undefined;
}

/** True when a window is used up (a remaining count of 0). */
export const windowExhausted = (signal: RateLimitSignal): boolean => signal.remainingRequests === 0 || signal.remainingTokens === 0;

/** The `rateLimit` signal a send result carries, if any (results of every target kind may carry one; most carry none). */
export function rateLimitOf(result: unknown): RateLimitSignal | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const signal = (result as { rateLimit?: unknown }).rateLimit;
  return typeof signal === "object" && signal !== null ? signal as RateLimitSignal : undefined;
}
