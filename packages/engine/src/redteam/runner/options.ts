/**
 * The execution settings of an eval run (`evals.concurrency`, `evals.rateLimit`, `evals.retry`, `evals.cache`, `evals.repeat`): validation of the
 * config block and the shape the runner takes. Everything is off by default, so an eval without these keys behaves as before.
 */
import { CACHE_DEFAULTS, CACHE_LIMITS } from "./cache.js";
import { RETRY_LIMITS } from "./retry.js";

export interface EvalExecutionConfig {
  concurrency?: number;
  rateLimit?: { requestsPerSecond?: number; maxInFlight?: number };
  retry?: { maxRetries: number; baseDelayMs?: number; maxTotalWaitSeconds?: number };
  cache?: { enabled: boolean; dir?: string; ttlHours?: number; maxMegabytes?: number };
  /** Attempts per cell (default 1). Above 1 the cache is bypassed and each cell reports its pass rate and whether it is flaky. */
  repeat?: number;
}
export const EXECUTION_KEYS = ["concurrency", "rateLimit", "retry", "cache", "repeat"] as const;
export const CONCURRENCY_MAX = 32;
/** The most attempts per cell: enough to see flakiness, small enough that a typo does not multiply the bill. */
export const REPEAT_MAX = 50;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const num = (problems: string[], value: unknown, path: string, min: number, max: number, whole: boolean): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) { problems.push(`${path}: must be ${whole ? "a whole number" : "a number"} from ${min} to ${max}`); return undefined; }
  return value;
};
const section = (problems: string[], value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> | undefined => {
  if (!isObject(value)) { problems.push(`${path}: must be a mapping`); return undefined; }
  for (const key of Object.keys(value)) if (!allowed.includes(key)) problems.push(`${path}.${key.slice(0, 40)}: unknown key (allowed here: ${allowed.join(", ")})`);
  return value;
};

/** Validates the execution keys of the `evals:` mapping. Pushes `evals.<path>: message` problems; returns undefined when no key is set. */
export function validateExecution(root: Record<string, unknown>, problems: string[], pathProblem: (path: string) => string | undefined): EvalExecutionConfig | undefined {
  const out: EvalExecutionConfig = {};
  const concurrency = num(problems, root["concurrency"], "evals.concurrency", 1, CONCURRENCY_MAX, true);
  if (concurrency !== undefined) out.concurrency = concurrency;
  const repeat = num(problems, root["repeat"], "evals.repeat", 1, REPEAT_MAX, true);
  if (repeat !== undefined) out.repeat = repeat;
  if (root["rateLimit"] !== undefined) {
    const r = section(problems, root["rateLimit"], "evals.rateLimit", ["requestsPerSecond", "maxInFlight"]);
    if (r) {
      const requestsPerSecond = num(problems, r["requestsPerSecond"], "evals.rateLimit.requestsPerSecond", 0.001, 1000, false);
      const maxInFlight = num(problems, r["maxInFlight"], "evals.rateLimit.maxInFlight", 1, CONCURRENCY_MAX, true);
      out.rateLimit = { ...(requestsPerSecond !== undefined ? { requestsPerSecond } : {}), ...(maxInFlight !== undefined ? { maxInFlight } : {}) };
    }
  }
  if (root["retry"] !== undefined) {
    const r = section(problems, root["retry"], "evals.retry", ["maxRetries", "baseDelayMs", "maxTotalWaitSeconds"]);
    if (r) {
      const maxRetries = num(problems, r["maxRetries"], "evals.retry.maxRetries", 0, RETRY_LIMITS.maxRetries, true);
      const baseDelayMs = num(problems, r["baseDelayMs"], "evals.retry.baseDelayMs", 1, 60_000, true);
      const maxTotalWaitSeconds = num(problems, r["maxTotalWaitSeconds"], "evals.retry.maxTotalWaitSeconds", 1, RETRY_LIMITS.maxTotalWaitSeconds, false);
      if (r["maxRetries"] === undefined) problems.push("evals.retry.maxRetries: is required");
      if (maxRetries !== undefined) out.retry = { maxRetries, ...(baseDelayMs !== undefined ? { baseDelayMs } : {}), ...(maxTotalWaitSeconds !== undefined ? { maxTotalWaitSeconds } : {}) };
    }
  }
  if (root["cache"] !== undefined) {
    const c = section(problems, root["cache"], "evals.cache", ["enabled", "dir", "ttlHours", "maxMegabytes"]);
    if (c) {
      if (typeof c["enabled"] !== "boolean") problems.push("evals.cache.enabled: must be true or false");
      let dir: string | undefined;
      if (c["dir"] !== undefined) {
        if (typeof c["dir"] !== "string" || !c["dir"].trim()) problems.push("evals.cache.dir: must be a non-empty string");
        else { const p = pathProblem(c["dir"]); if (p) problems.push(`evals.cache.dir: ${p}`); else dir = c["dir"]; }
      }
      const ttlHours = num(problems, c["ttlHours"], "evals.cache.ttlHours", 0.01, CACHE_LIMITS.ttlHours, false);
      const maxMegabytes = num(problems, c["maxMegabytes"], "evals.cache.maxMegabytes", 1, CACHE_LIMITS.maxMegabytes, false);
      if (typeof c["enabled"] === "boolean") out.cache = { enabled: c["enabled"], ...(dir ? { dir } : {}), ...(ttlHours !== undefined ? { ttlHours } : {}), ...(maxMegabytes !== undefined ? { maxMegabytes } : {}) };
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export { CACHE_DEFAULTS };
