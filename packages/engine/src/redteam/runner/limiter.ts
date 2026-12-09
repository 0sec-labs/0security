/**
 * A small limiter for requests to one endpoint: at most `maxInFlight` at once and at most `requestsPerSecond` starting per second,
 * first come first served. Reusable by the eval runner, the attack runner and the judge client. Time and sleeping are injected.
 */
import { realSleep, sleepUnless, type Sleep } from "./retry.js";

export interface LimiterOptions { requestsPerSecond?: number; maxInFlight?: number }
export interface LimiterDeps { now?: () => number; sleep?: Sleep }

/** Thrown by `run` when the stop hook fired while waiting for a turn; the work was not started. */
export class LimiterStopped extends Error { constructor() { super("stopped while waiting for a request slot"); this.name = "LimiterStopped"; } }

export class Limiter {
  private readonly intervalMs: number;
  private readonly maxInFlight: number;
  private readonly now: () => number;
  private readonly sleep: Sleep;
  private nextStart = 0;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(options: LimiterOptions = {}, deps: LimiterDeps = {}) {
    this.intervalMs = options.requestsPerSecond && options.requestsPerSecond > 0 ? 1000 / options.requestsPerSecond : 0;
    this.maxInFlight = options.maxInFlight && options.maxInFlight > 0 ? options.maxInFlight : Number.POSITIVE_INFINITY;
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? realSleep;
  }

  /** True when this limiter never delays anything. */
  get unlimited(): boolean { return this.intervalMs === 0 && this.maxInFlight === Number.POSITIVE_INFINITY; }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next(); else this.active--;
  }

  async run<T>(work: () => Promise<T>, stopping?: () => boolean): Promise<T> {
    if (this.active >= this.maxInFlight) await new Promise<void>(go => this.waiting.push(go));
    else this.active++;
    // The slot is ours from here; every exit below gives it back.
    try {
      if (this.intervalMs > 0) {
        const at = Math.max(this.now(), this.nextStart);
        this.nextStart = at + this.intervalMs;
        const wait = at - this.now();
        if (wait > 0 && !(await sleepUnless(wait, stopping, this.sleep))) throw new LimiterStopped();
      }
      return await work();
    } finally { this.release(); }
  }
}
