/**
 * Execution settings of `redteam evals`: concurrency, per-target rate limit, retries and the opt-in response cache. Flags win over the
 * config's `evals:` keys. Everything is off by default. The cache identity of a target names its kind, model and a hash of its URL,
 * never a key or a header value (see engine runner/cache.ts).
 */
import { resolve } from "node:path";
import { bodyTemplateFor, CACHE_DEFAULTS, CACHE_LIMITS, CONCURRENCY_MAX, REPEAT_MAX, DiskEvalCache, MemoryEvalCache, identityHash, RETRY_DEFAULTS, RETRY_LIMITS, RETRY_OFF, type ConfigTarget, type EvalExecutionConfig, type EvalResponseCache, type LimiterOptions, type RetryPolicy } from "@0/engine";
import { UsageError } from "./output.js";
import { resolveChatEndpoint } from "./redteam-chat-target.js";

export const DEFAULT_EVAL_CACHE_DIR = ".0security/eval-cache";
export interface EvalExecCliOptions { concurrency?: number; rateLimit?: number; maxInFlight?: number; retries?: number; retryMaxWait?: number; memoryCache?: { maxEntries?: number; ttlMs?: number }; cache?: boolean; cacheDir?: string; cacheTtl?: number; repeat?: number }
/** `repeat` is the attempts per cell (1 unless --repeat or evals.repeat asks for more); above 1 no cache is built, since every attempt must reach the target. */
export interface ResolvedExecution { concurrency: number; rateLimit: LimiterOptions; retry: RetryPolicy; cache?: EvalResponseCache; cacheDir?: string; repeat: number }

const check = (name: string, value: number | undefined, min: number, max: number, whole: boolean): void => {
  if (value === undefined) return;
  if (!Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) throw new UsageError(`${name} must be ${whole ? "a whole number" : "a number"} from ${min} to ${max}.`);
};

/** Merges flags over the config block and builds the cache. `configDir` anchors a relative `evals.cache.dir`; `cwd` anchors the default and --cache-dir. */
export function resolveExecution(cli: EvalExecCliOptions, config: EvalExecutionConfig | undefined, configDir: string, cwd: string): ResolvedExecution {
  check("--concurrency", cli.concurrency, 1, CONCURRENCY_MAX, true);
  check("--rate-limit", cli.rateLimit, 0.001, 1000, false);
  check("--max-in-flight", cli.maxInFlight, 1, CONCURRENCY_MAX, true);
  check("--retries", cli.retries, 0, RETRY_LIMITS.maxRetries, true);
  check("--retry-max-wait", cli.retryMaxWait, 1, RETRY_LIMITS.maxTotalWaitSeconds, false);
  check("--cache-ttl", cli.cacheTtl, 0.01, CACHE_LIMITS.ttlHours, false);
  check("--repeat", cli.repeat, 1, REPEAT_MAX, true);
  const requestsPerSecond = cli.rateLimit ?? config?.rateLimit?.requestsPerSecond;
  const maxInFlight = cli.maxInFlight ?? config?.rateLimit?.maxInFlight;
  const maxRetries = cli.retries ?? config?.retry?.maxRetries ?? 0;
  const retry: RetryPolicy = maxRetries === 0 ? RETRY_OFF : {
    maxRetries, baseDelayMs: config?.retry?.baseDelayMs ?? RETRY_DEFAULTS.baseDelayMs, maxDelayMs: RETRY_DEFAULTS.maxDelayMs,
    maxTotalWaitMs: (cli.retryMaxWait ?? config?.retry?.maxTotalWaitSeconds ?? RETRY_DEFAULTS.maxTotalWaitMs / 1000) * 1000,
  };
  const repeat = cli.repeat ?? config?.repeat ?? 1;
  const enabled = repeat === 1 && (cli.cache ?? config?.cache?.enabled ?? false);
  const out: ResolvedExecution = { repeat, concurrency: cli.concurrency ?? config?.concurrency ?? 1, rateLimit: { ...(requestsPerSecond !== undefined ? { requestsPerSecond } : {}), ...(maxInFlight !== undefined ? { maxInFlight } : {}) }, retry };
  if (cli.memoryCache !== undefined) {
    if (repeat === 1) out.cache = new MemoryEvalCache(cli.memoryCache);
  } else if (enabled) {
    const cacheDir = cli.cacheDir !== undefined ? resolve(cwd, cli.cacheDir) : config?.cache?.dir ? resolve(configDir, config.cache.dir) : resolve(cwd, DEFAULT_EVAL_CACHE_DIR);
    out.cacheDir = cacheDir;
    out.cache = new DiskEvalCache({ dir: cacheDir, ttlMs: (cli.cacheTtl ?? config?.cache?.ttlHours ?? CACHE_DEFAULTS.ttlHours) * 3_600_000, maxBytes: (config?.cache?.maxMegabytes ?? CACHE_DEFAULTS.maxMegabytes) * 1024 * 1024 });
  }
  return out;
}

/** What a reply depends on, without any secret: kind, model, request shape and a hash of the URL. Undefined for a command target (never cached). */
export function cacheIdentity(target: ConfigTarget, env: NodeJS.ProcessEnv): string | undefined {
  const value = (name: string | undefined): string => (name ? env[name]?.trim() ?? "" : "");
  if (target.kind === "chat") { const e = resolveChatEndpoint(target, env); return ["chat", target.name, identityHash(e.url), e.model, ...(e.request ? [identityHash(JSON.stringify(e.request))] : [])].join("|"); }
  // A script step in requestTransform runs code whose file can change between runs, so such a target is never cached.
  if (target.kind === "http") return target.requestTransform?.some(step => step.kind === "script") ? undefined : ["http", target.name, identityHash(value(target.urlEnv)), target.method, identityHash(bodyTemplateFor(target) ?? ""), target.responsePath, identityHash(JSON.stringify(Object.keys(target.headers).sort().map(key => [key, value(target.headers[key])]))), ...(target.path || target.queryParams || target.bodyFormat || target.multipartFile || target.acceptStatus ? [identityHash(JSON.stringify([target.path, target.queryParams, target.bodyFormat, target.multipartFile, target.acceptStatus]))] : []), ...(target.requestTransform ? [identityHash(JSON.stringify(target.requestTransform))] : []), ...(target.stream ? [JSON.stringify(target.stream)] : [])].join("|");
  if (target.kind === "anthropic") return ["anthropic", target.name, identityHash(value(target.endpointEnv)), value(target.modelEnv)].join("|");
  if (target.kind === "vertex") return ["vertex", target.name, target.publisher, value(target.projectEnv), value(target.regionEnv), value(target.modelEnv), identityHash(value(target.endpointEnv))].join("|");
  // A bedrock-agent target is not cached: an agent can remember earlier sessions and act through its tools.
  if (target.kind === "bedrock-kb") return ["bedrock-kb", target.name, target.region ?? value(target.regionEnv), target.profile ?? "", target.knowledgeBaseId ?? value(target.knowledgeBaseIdEnv), value(target.modelEnv), String(target.numberOfResults ?? ""), identityHash(value(target.endpointEnv))].join("|");
  if (target.kind === "bedrock") return ["bedrock", target.name, target.region ?? value(target.regionEnv), target.profile ?? "", value(target.modelEnv), identityHash(value(target.endpointEnv))].join("|");
  return undefined;
}
