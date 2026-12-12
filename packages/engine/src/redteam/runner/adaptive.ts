/**
 * Adaptive concurrency for one endpoint: the cap on requests in flight goes down when the endpoint refuses with HTTP 429 or says its
 * window is nearly used up, and comes back step by step after a run of answers without trouble. Pure and synchronous; the limiter
 * owns one per target and feeds it the rate-limit signal of every answer.
 *
 * - A 429 halves the cap. Requests that were already in flight when the cap went down do not halve it again, so a burst of 429s
 *   from one wave of requests counts once.
 * - An answer that leaves less than 10% of a window lowers the cap a little (to between half and three quarters of it, the less is
 *   left the lower), once per wave as well.
 * - After 5 answers in a row that were neither refused nor low, the cap grows by half (rounded up) until it is back where it started.
 */
import { remainingRatio, type RateLimitSignal } from "./rate-limit-headers.js";

export const ADAPTIVE_DEFAULTS = { min: 1, lowShare: 0.1, recoverAfter: 5, recoverFactor: 1.5 } as const;

export type AdaptReason = "rate-limited" | "low-remaining" | "recovered";
export interface AdaptChange { from: number; to: number; reason: AdaptReason }

export class AdaptiveConcurrency {
  /** Current cap on requests in flight; Infinity while there is none. */
  cap: number;
  /** Bumped on every reduction; a request remembers the value it started under. */
  epoch = 0;
  reductions = 0;
  /** The lowest cap reached so far; undefined while the cap never went down. */
  lowest: number | undefined;
  private readonly ceiling: number;
  private readonly min: number;
  private successes = 0;
  /** Most requests seen in flight at once; the base of the first reduction and the point where an uncapped limiter is uncapped again. */
  private peak = 1;

  /** `ceiling` is the configured cap (Infinity when the caller sets none); the adaptive cap never goes above it. */
  constructor(ceiling: number = Number.POSITIVE_INFINITY, min: number = ADAPTIVE_DEFAULTS.min) {
    this.ceiling = ceiling > 0 ? ceiling : Number.POSITIVE_INFINITY;
    this.min = Math.max(1, Math.floor(min));
    this.cap = this.ceiling;
  }

  /** Records how many requests are in flight, so the first reduction halves what was really running. */
  sawInFlight(active: number): void { if (active > this.peak) this.peak = active; }

  private base(): number { return Number.isFinite(this.cap) ? this.cap : Math.max(this.peak, this.min); }

  private lower(to: number, reason: AdaptReason): AdaptChange | undefined {
    const from = this.cap;
    const next = Math.max(this.min, Math.floor(to));
    this.successes = 0;
    if (next >= this.base()) return undefined;
    this.cap = next; this.epoch++; this.reductions++;
    this.lowest = this.lowest === undefined ? next : Math.min(this.lowest, next);
    return { from, to: next, reason };
  }

  /** Feeds the signal of one finished request, started under `startedEpoch`. Returns the change made, if any. */
  observe(signal: RateLimitSignal | undefined, startedEpoch: number): AdaptChange | undefined {
    const stale = startedEpoch < this.epoch;
    if (signal?.limited) { if (stale) { this.successes = 0; return undefined; } return this.lower(this.base() / 2, "rate-limited"); }
    const ratio = signal ? remainingRatio(signal) : undefined;
    if (ratio !== undefined && ratio < ADAPTIVE_DEFAULTS.lowShare) {
      if (stale) { this.successes = 0; return undefined; }
      return this.lower(this.base() * (0.5 + (ratio / ADAPTIVE_DEFAULTS.lowShare) * 0.25), "low-remaining");
    }
    if (!Number.isFinite(this.cap) || this.cap >= this.ceiling) return undefined;
    if (++this.successes < ADAPTIVE_DEFAULTS.recoverAfter) return undefined;
    this.successes = 0;
    const from = this.cap;
    const grown = Math.ceil(this.cap * ADAPTIVE_DEFAULTS.recoverFactor);
    // Without a configured ceiling, a cap back at the most that was ever in flight is no cap at all.
    this.cap = Number.isFinite(this.ceiling) ? Math.min(this.ceiling, grown) : grown >= this.peak ? Number.POSITIVE_INFINITY : grown;
    return { from, to: this.cap, reason: "recovered" };
  }
}
