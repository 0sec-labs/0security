/**
 * Rate limiting for every Bitbucket REST call (pull request review, Code Insights and fix pull requests).
 *
 * Two parts:
 * - A token bucket per workspace (Cloud) or per server (Data Center), shared by every client in the process, so a
 *   sentinel watching many repositories of one workspace paces itself instead of tripping the API limit.
 * - A retry on 429 Too Many Requests (and on 503 when the server names a Retry-After), honouring `Retry-After`
 *   (seconds or an HTTP date) and otherwise backing off exponentially with full jitter.
 *
 * A request is retried only when Bitbucket refused it before doing anything (429, or 503 with Retry-After), so a
 * retried POST or PUT never runs twice.
 */

export interface RateLimitOptions {
  /** Burst size of the bucket. Default 10. */
  capacity?: number;
  /** Requests per second the bucket refills. Default ZERO_BITBUCKET_MAX_RPS or 5. */
  refillPerSecond?: number;
  /** Retries after a 429 before giving up. Default 5. */
  maxRetries?: number;
  /** Longest single wait, in milliseconds; a longer Retry-After gives up instead. Default 120 s. */
  maxWaitMs?: number;
  /** First backoff step without a Retry-After, in milliseconds. Default 1 s. */
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

interface Answer { status: number; headers?: { get(name: string): string | null } | undefined; text?: () => Promise<string> }

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function envRate(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const value = Number(env.ZERO_BITBUCKET_MAX_RPS);
  return Number.isFinite(value) && value > 0 && value <= 1000 ? value : undefined;
}

export class TokenBucket {
  #tokens: number;
  #last: number;
  readonly #capacity: number;
  readonly #rate: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  /** Callers waiting for a token, in order, so a burst is served first come, first served. */
  #queue: Promise<void> = Promise.resolve();

  constructor(options: Pick<RateLimitOptions, "capacity" | "refillPerSecond" | "now" | "sleep"> = {}) {
    this.#capacity = Math.max(1, options.capacity ?? 10);
    this.#rate = Math.max(0.001, options.refillPerSecond ?? envRate() ?? 5);
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#tokens = this.#capacity;
    this.#last = this.#now();
  }

  #refill(): void {
    const now = this.#now();
    this.#tokens = Math.min(this.#capacity, this.#tokens + ((now - this.#last) / 1000) * this.#rate);
    this.#last = now;
  }

  /** Wait until a token is free and take it. */
  take(): Promise<void> {
    const turn = this.#queue.then(async () => {
      this.#refill();
      while (this.#tokens < 1) {
        await this.#sleep(Math.ceil(((1 - this.#tokens) / this.#rate) * 1000));
        this.#refill();
      }
      this.#tokens -= 1;
    });
    this.#queue = turn.catch(() => undefined);
    return turn;
  }

  /** Empty the bucket, after the server said it is over its limit, so other callers slow down too. */
  drain(): void { this.#refill(); this.#tokens = Math.min(this.#tokens, 0); }
}

const buckets = new Map<string, TokenBucket>();

/** The bucket key of a request: the Cloud workspace in the path, or the Data Center server's origin. */
export function bucketKey(url: string): string {
  const parsed = new URL(url);
  const workspace = /\/repositories\/([^/]+)\//.exec(parsed.pathname)?.[1];
  return workspace ? `${parsed.origin}|${decodeURIComponent(workspace).toLowerCase()}` : parsed.origin;
}

/** The process-wide bucket for one key. */
export function bucketFor(key: string, options: RateLimitOptions = {}): TokenBucket {
  let bucket = buckets.get(key);
  if (!bucket) { bucket = new TokenBucket(options); buckets.set(key, bucket); }
  return bucket;
}

/** For tests: forget every bucket. */
export function resetBuckets(): void { buckets.clear(); }

/** Milliseconds a Retry-After header asks for: delta seconds or an HTTP date. Undefined when absent or unreadable. */
export function retryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const date = Date.parse(text);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export class RateLimitedError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/**
 * Run `attempt` under the bucket for `url`, retrying while Bitbucket answers 429 (or 503 with Retry-After).
 * `attempt` is called fresh each time so it can make a new timeout signal. The last 429 is returned as is when the
 * retries run out, so the caller reports it with its usual message.
 */
export async function withRateLimit<T extends Answer>(url: string, attempt: () => Promise<T>, options: RateLimitOptions & { bucket?: TokenBucket } = {}): Promise<T> {
  const bucket = options.bucket ?? bucketFor(bucketKey(url), options);
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const maxRetries = options.maxRetries ?? 5;
  const maxWait = options.maxWaitMs ?? 120_000;
  const base = options.baseDelayMs ?? 1000;
  for (let retry = 0; ; retry++) {
    await bucket.take();
    const response = await attempt();
    const asked = retryAfterMs(response.headers?.get("retry-after"), now());
    const limited = response.status === 429 || (response.status === 503 && asked !== undefined);
    if (!limited || retry >= maxRetries) return response;
    // Full jitter keeps many workers that were refused together from coming back together.
    const backoff = Math.min(maxWait, base * 2 ** retry);
    const wait = asked !== undefined ? asked + Math.floor(random() * Math.min(1000, base)) : Math.floor(random() * backoff) + 1;
    if (wait > maxWait) return response;
    bucket.drain();
    await response.text?.().catch(() => "");
    await sleep(wait);
  }
}
