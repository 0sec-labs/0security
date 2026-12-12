/**
 * A small limiter for requests to one endpoint: at most `maxInFlight` at once and at most `requestsPerSecond` starting per second,
 * first come first served. Reusable by the eval runner, the attack runner and the judge client. Time and sleeping are injected.
 *
 * It also adapts to the endpoint (see adaptive.ts): when a result carries a `rateLimit` signal (rate-limit-headers.ts), a 429 or a
 * nearly used-up window lowers the number of requests let through at once, and a run of good answers restores it. A 429 with a
 * Retry-After, or a used-up window with a known reset, also holds back new requests until then (at most a minute). Nothing changes
 * for endpoints that send no such signal. `adaptive: false` turns this off.
 */
import { AdaptiveConcurrency, type AdaptChange } from "./adaptive.js";
import { rateLimitOf, windowExhausted } from "./rate-limit-headers.js";
import { realSleep, sleepUnless, type Sleep } from "./retry.js";

export interface LimiterOptions { requestsPerSecond?: number; maxInFlight?: number; adaptive?: boolean }
export interface LimiterDeps { now?: () => number; sleep?: Sleep }
/** What adapting did over the limiter's life; `lowest` is undefined while it never lowered the cap. */
export interface LimiterAdaptation { reductions: number; lowest?: number; changes: AdaptChange[] }

/** Longest pause a rate-limit reset or Retry-After imposes on new requests. */
export const MAX_HOLD_MS = 60_000;
const MAX_CHANGES_KEPT = 50;

/** Thrown by `run` when the stop hook fired while waiting for a turn; the work was not started. */
export class LimiterStopped extends Error { constructor() { super("stopped while waiting for a request slot"); this.name = "LimiterStopped"; } }

export class Limiter {
  private readonly intervalMs: number;
  private readonly maxInFlight: number;
  private readonly now: () => number;
  private readonly sleep: Sleep;
  private readonly adaptive: AdaptiveConcurrency | undefined;
  private readonly changes: AdaptChange[] = [];
  private nextStart = 0;
  private holdUntil = 0;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(options: LimiterOptions = {}, deps: LimiterDeps = {}) {
    this.intervalMs = options.requestsPerSecond && options.requestsPerSecond > 0 ? 1000 / options.requestsPerSecond : 0;
    this.maxInFlight = options.maxInFlight && options.maxInFlight > 0 ? options.maxInFlight : Number.POSITIVE_INFINITY;
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? realSleep;
    this.adaptive = options.adaptive === false ? undefined : new AdaptiveConcurrency(this.maxInFlight);
  }

  /** True when this limiter delays nothing right now (no pace, no cap, and adapting has not lowered or paused anything). */
  get unlimited(): boolean {
    return this.intervalMs === 0 && this.maxInFlight === Number.POSITIVE_INFINITY && (!this.adaptive || !Number.isFinite(this.adaptive.cap)) && this.holdUntil <= this.now();
  }

  /** The cap on requests in flight right now: the configured one, or lower while adapting to the endpoint. */
  get inFlightCap(): number { return Math.min(this.maxInFlight, this.adaptive?.cap ?? Number.POSITIVE_INFINITY); }

  adaptation(): LimiterAdaptation {
    return { reductions: this.adaptive?.reductions ?? 0, ...(this.adaptive?.lowest !== undefined ? { lowest: this.adaptive.lowest } : {}), changes: [...this.changes] };
  }

  /** Hands free slots to waiting requests in arrival order. */
  private pump(): void {
    while (this.waiting.length && this.active < this.inFlightCap) { this.active++; this.waiting.shift()!(); }
  }

  private release(): void { this.active--; this.pump(); }

  private observe(result: unknown, epoch: number): void {
    if (!this.adaptive) return;
    const signal = rateLimitOf(result);
    const change = this.adaptive.observe(signal, epoch);
    if (change) { this.changes.push(change); if (this.changes.length > MAX_CHANGES_KEPT) this.changes.shift(); }
    if (signal?.resetMs !== undefined && (signal.limited || windowExhausted(signal))) this.holdUntil = Math.max(this.holdUntil, this.now() + Math.min(signal.resetMs, MAX_HOLD_MS));
    if (change?.reason === "recovered") this.pump();
  }

  async run<T>(work: () => Promise<T>, stopping?: () => boolean): Promise<T> {
    if (this.waiting.length || this.active >= this.inFlightCap) await new Promise<void>(go => this.waiting.push(go));
    else this.active++;
    // The slot is ours from here; every exit below gives it back.
    try {
      this.adaptive?.sawInFlight(this.active);
      const at = Math.max(this.now(), this.nextStart, this.holdUntil);
      if (this.intervalMs > 0) this.nextStart = at + this.intervalMs;
      const wait = at - this.now();
      if (wait > 0 && !(await sleepUnless(wait, stopping, this.sleep))) throw new LimiterStopped();
      const epoch = this.adaptive?.epoch ?? 0;
      const result = await work();
      this.observe(result, epoch);
      return result;
    } finally { this.release(); }
  }
}
