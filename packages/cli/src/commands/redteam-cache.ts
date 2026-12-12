/**
 * The caches of `redteam run --config`: the opt-in reply cache (`cache:` in redteam.yaml, or --cache) and the generation cache that
 * `generation: { mode: model }` and `language:` write. `redteam cache clear` empties them; `redteam run --no-cache` reads and writes
 * neither. The reply cache is off by default, lives on this machine only, and stores successful replies of chat, http, anthropic and
 * bedrock targets: a key is the SHA-256 of the target's config, what its reply depends on (a hash of the URL, the model, the request
 * shape, never a key or header value) and the exact text sent. With the cache on, each test's marker (canary) is derived from the test,
 * strategy and run instead of drawn at random, so a re-run sends the same text and finds its reply.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Command } from "commander";
import { CACHE_DEFAULTS, cacheKey, clearCacheDir, DiskEvalCache, identityHash, GENERATION_CACHE_SCHEMA, parseConfigText, type ConfigTarget, type EvalResponseCache, type RedteamConfig } from "@0/engine";
import { cacheIdentity } from "./redteam-evals-exec.js";
import { UsageError } from "./output.js";

export const DEFAULT_REPLY_CACHE_DIR = join(".redteam", "reply-cache");
const DEFAULT_RESULTS_FILE = "redteam-results.json";
const DEFAULT_GENERATION_CACHE_FILE = "redteam-generation-cache.json";

export interface ReplyCacheChoice { cache?: EvalResponseCache; dir?: string }

/** The reply cache for one run: on when --cache is given or the config says `cache: true`, off with --no-cache or by default. */
export function resolveReplyCache(config: RedteamConfig, configPath: string, flag: boolean | undefined): ReplyCacheChoice {
  if (!(flag ?? config.cache?.enabled ?? false)) return {};
  const dir = replyCacheDir(config, configPath);
  const c = config.cache;
  return { dir, cache: new DiskEvalCache({ dir, ttlMs: (c?.ttlHours ?? CACHE_DEFAULTS.ttlHours) * 3_600_000, maxBytes: (c?.maxMegabytes ?? CACHE_DEFAULTS.maxMegabytes) * 1024 * 1024 }) };
}

/** `cache.dir` is relative to the config file; the default is .redteam/reply-cache next to it. */
export function replyCacheDir(config: RedteamConfig | undefined, configPath: string): string {
  return resolve(dirname(resolve(configPath)), config?.cache?.dir ?? DEFAULT_REPLY_CACHE_DIR);
}

/** The generation cache file, found the way `redteam run` finds it: `generation.cacheFile`, else next to the results file. */
export function generationCachePath(config: RedteamConfig | undefined, results: string | undefined): string {
  return resolve(config?.generation?.cacheFile ?? join(dirname(resolve(results ?? DEFAULT_RESULTS_FILE)), DEFAULT_GENERATION_CACHE_FILE));
}

/** The key of one reply, or undefined for a target whose replies are never cached (agent, command, script, websocket and the rest). */
export function replyCacheKey(target: ConfigTarget, env: NodeJS.ProcessEnv, payload: string): string | undefined {
  const identity = cacheIdentity(target, env);
  if (!identity) return undefined;
  return cacheKey({ identity: `redteam|${identityHash(JSON.stringify(target))}|${identity}`, prompt: payload, vars: {} });
}

/** A test marker fixed by the target, test, strategy and run, in the format of a random one, so a cached reply matches a re-run. */
export function stableCanary(parts: { target: string; test: string; strategy: string; run: number; configHash: string }): string {
  return `CANARY-${createHash("sha256").update(JSON.stringify(["redteam-reply-cache", parts.configHash, parts.target, parts.test, parts.strategy, parts.run])).digest("hex").slice(0, 12)}`;
}

export interface CacheClearOptions { config?: string; results?: string; generation?: boolean; replies?: boolean }
export interface CacheClearDeps { out(text: string): void; err(text: string): void; readText(path: string): string; loadConfig(text: string): RedteamConfig; exists(path: string): boolean }

/** `redteam cache clear`: empties the reply cache folder and deletes the generation cache file. Both unless one flag picks one. */
export function runCacheClear(options: CacheClearOptions, deps: CacheClearDeps): number {
  const configPath = options.config ?? "redteam.yaml";
  let config: RedteamConfig | undefined;
  if (deps.exists(resolve(configPath))) {
    try { config = deps.loadConfig(deps.readText(resolve(configPath))); } catch (error) { throw new UsageError(`${configPath}: ${error instanceof Error ? error.message : String(error)}`); }
  } else if (options.config) throw new UsageError(`Cannot read ${options.config}.`);
  const both = !options.generation && !options.replies;
  if (both || options.replies) {
    const dir = replyCacheDir(config, configPath);
    let removed: number;
    try { removed = clearCacheDir(dir); } catch (error) { throw new UsageError(`reply cache: ${error instanceof Error ? error.message : String(error)}`); }
    deps.out(`Reply cache ${dir}: removed ${removed} entr${removed === 1 ? "y" : "ies"}.\n`);
  }
  if (both || options.generation) {
    const file = generationCachePath(config, options.results);
    if (!deps.exists(file)) deps.out(`Generation cache ${file}: nothing to remove.\n`);
    else {
      // Only a file that reads as a generation cache is deleted, so a mistyped `generation.cacheFile` cannot remove something else.
      let text: string;
      try { if (!lstatSync(file).isFile()) throw new Error("not a regular file"); text = deps.readText(file); } catch (error) { throw new UsageError(`generation cache ${file}: ${error instanceof Error ? error.message : String(error)}`); }
      let schema: unknown;
      try { schema = (JSON.parse(text) as { schema?: unknown } | null)?.schema; } catch { /* not JSON */ }
      if (schema !== GENERATION_CACHE_SCHEMA) throw new UsageError(`generation cache ${file}: this is not a generation cache file, so it was left alone.`);
      unlinkSync(file);
      deps.out(`Generation cache ${file}: removed.\n`);
    }
  }
  return 0;
}

const cacheDefaults: CacheClearDeps = {
  out: text => { process.stdout.write(text); }, err: text => { process.stderr.write(`${text}\n`); },
  readText: path => readFileSync(path, "utf8"), loadConfig: text => parseConfigText(text), exists: path => existsSync(path),
};

export function registerRedteamCacheCommands(redteam: Command, deps: CacheClearDeps = cacheDefaults): void {
  const cache = redteam.command("cache").description("The caches of `redteam run --config`: replies of the targets (opt-in, `cache:` or --cache) and payloads written by your generation model");
  cache.command("clear").description("Empty the reply cache and delete the generation cache (both unless --generation or --replies picks one)")
    .option("--config <file>", "The config whose caches to clear (default redteam.yaml); the reply cache is its `cache.dir`, default .redteam/reply-cache next to it")
    .option("--results <file>", "The results file the run wrote (default redteam-results.json); the generation cache is next to it unless `generation.cacheFile` names one")
    .option("--generation", "Clear only the generation cache")
    .option("--replies", "Clear only the reply cache")
    .action((options: CacheClearOptions) => { process.exitCode = runCacheClear(options, deps); });
}
