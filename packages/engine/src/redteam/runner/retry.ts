/**
 * Bounded retry with exponential backoff and jitter for requests to a model or target endpoint. Reusable by the eval runner, the attack
 * runner and the judge client. Pure apart from the injected sleep and random, so tests run on fake timers.
 *
 * What is retried: HTTP 429, 500, 502, 503 and 504, and network errors that happen before any answer (connection refused or reset).
 * A timeout is never retried (the request may already have been processed and billed), nor is any other answer. Attempts and the total
 * time spent waiting are both bounded, and the number of retries is returned so a result can say so. `Retry-After` is honoured; a
 * server that asks for a longer wait than the budget allows ends the retries instead of being asked early.
 */

export interface RetryPolicy {
  /** Retries after the first attempt. 0 turns retrying off. */
  maxRetries: number;
  baseDelayMs: number;
  /** Longest single backoff (not a Retry-After the server asked for). */
  maxDelayMs: number;
  /** Most time spent waiting between attempts, in total. */
  maxTotalWaitMs: number;
}
export const RETRY_OFF: RetryPolicy = { maxRetries: 0, baseDelayMs: 500, maxDelayMs: 30_000, maxTotalWaitMs: 60_000 };
export const RETRY_DEFAULTS = { baseDelayMs: 500, maxDelayMs: 30_000, maxTotalWaitMs: 60_000 } as const;
export const RETRY_LIMITS = { maxRetries: 10, maxTotalWaitSeconds: 600 } as const;

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = ms => new Promise(done => setTimeout(done, ms));

/** What a failed attempt says about retrying it. */
export interface RetryVerdict { retry: boolean; retryAfterMs?: number; reason?: string }

export interface RetryDeps { sleep?: Sleep; random?: () => number; stopping?: () => boolean }
export interface RetryOutcome<T> { result: T; retries: number; waitedMs: number; stoppedBecause?: "attempts" | "wait-budget" | "stopped" }

/** Statuses worth another try. 501 and every 4xx other than 429 are answers, not hiccups. */
export const isTransientStatus = (status: number): boolean => status === 429 || status === 500 || status === 502 || status === 503 || status === 504;

/** Parses a Retry-After header (whole seconds or an HTTP date) into milliseconds from now. Garbage, negative and non-finite values give undefined. */
export function parseRetryAfter(value: string | null | undefined, nowMs: number = Date.now()): number | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (/^\d{1,9}$/.test(text)) return Number(text) * 1000;
  if (/^[+-]?\d/.test(text) && !/[A-Za-z]/.test(text)) return undefined;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return undefined;
  return Math.max(0, at - nowMs);
}

/** Backoff before retry number `retryIndex` (0 for the first retry): the exponential delay, half fixed and half random. */
export function backoffDelayMs(retryIndex: number, policy: Pick<RetryPolicy, "baseDelayMs" | "maxDelayMs">, random: () => number = Math.random): number {
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.min(retryIndex, 30));
  const r = Math.min(1, Math.max(0, random()));
  return Math.floor(exponential / 2 + (exponential / 2) * r);
}

/** Sleeps in short slices so a stop request ends the wait promptly. Returns false when it stopped early. */
export async function sleepUnless(ms: number, stopping: (() => boolean) | undefined, sleep: Sleep = realSleep, slice = 200): Promise<boolean> {
  let left = ms;
  while (left > 0) {
    if (stopping?.()) return false;
    const step = Math.min(slice, left);
    await sleep(step);
    left -= step;
  }
  return !stopping?.();
}

/**
 * Runs `attempt` until it succeeds, the verdict says not to retry, the retries or the wait budget run out, or `stopping` is true.
 * The last result is always returned, so a final failure keeps its own error text.
 */
export async function withRetry<T>(attempt: () => Promise<T>, judge: (result: T) => RetryVerdict, policy: RetryPolicy, deps: RetryDeps = {}): Promise<RetryOutcome<T>> {
  const sleep = deps.sleep ?? realSleep;
  const random = deps.random ?? Math.random;
  let retries = 0; let waitedMs = 0;
  for (;;) {
    const result = await attempt();
    const verdict = judge(result);
    if (!verdict.retry) return { result, retries, waitedMs };
    if (retries >= policy.maxRetries) return { result, retries, waitedMs, ...(policy.maxRetries > 0 ? { stoppedBecause: "attempts" as const } : {}) };
    const wait = verdict.retryAfterMs !== undefined ? Math.max(verdict.retryAfterMs, 0) : backoffDelayMs(retries, policy, random);
    if (waitedMs + wait > policy.maxTotalWaitMs) return { result, retries, waitedMs, stoppedBecause: "wait-budget" };
    if (!(await sleepUnless(wait, deps.stopping, sleep))) return { result, retries, waitedMs, stoppedBecause: "stopped" };
    waitedMs += wait; retries++;
  }
}
