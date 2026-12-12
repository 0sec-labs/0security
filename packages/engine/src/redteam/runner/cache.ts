/**
 * Opt-in on-disk response cache for prompt evals. A key is the SHA-256 of the target's identity, the rendered prompt and the case
 * variables (and the tool definitions, when the case sends any); the file holds only the reply text, its finish reason, its guardrail signal and its tool calls. Secrets are never part of either: the caller builds the identity from the target's
 * kind, name, model and a hash of its URL, and never from a key or a header value. Files are 0600 in a 0700 folder, expire after a
 * time to live, and the folder is trimmed to a size cap, oldest first. Errors are never stored: the caller only calls `set` for a reply.
 * `redteam run` uses the same cache for target replies (with the tool calls a chat model answered with); `clearCacheDir` empties it.
 */
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normaliseFinishReason } from "./finish.js";
import { parseGuardrailSignal, type GuardrailSignal } from "./guardrail-signal.js";
import { parseToolCalls, TOOL_LIMITS, type ModelToolCall, type ToolSpec } from "./tool-calls.js";

export interface EvalCacheOptions { dir: string; ttlMs: number; maxBytes: number; now?: () => number }
/** `finishReason`, `guardrail` and `toolCalls` are kept so those checks still work on a cache hit; log probabilities are never cached. */
export interface CachedReply { reply: string; finishReason?: string; guardrail?: GuardrailSignal; toolCalls?: ModelToolCall[] }
export interface EvalResponseCache { get(key: string): CachedReply | undefined; set(key: string, value: CachedReply): void }

export const CACHE_DEFAULTS = { ttlHours: 24, maxMegabytes: 50 } as const;
export const CACHE_LIMITS = { ttlHours: 24 * 365, maxMegabytes: 2048 } as const;
const FORMAT = 1;
const KEY = /^[0-9a-f]{64}$/;
const MAX_REPLY_BYTES = 1024 * 1024;
/** File names the cache writes: entries, and the temporary file of an interrupted write. */
const ENTRY_FILE = /^[0-9a-f]{64}\.json$/;
const TEMP_FILE = /^[0-9a-f]{64}\.json\.\d+\.tmp$/;

/** Stable key for one request. Object keys of `vars` are sorted so the same case always gives the same key. */
export function cacheKey(input: { identity: string; prompt: string; vars: Readonly<Record<string, string>>; tools?: readonly ToolSpec[] }): string {
  const vars = Object.keys(input.vars).sort().map(name => [name, input.vars[name]]);
  // Tools change the answer, so they are part of the key; a request without tools keeps the key it always had.
  return createHash("sha256").update(JSON.stringify({ v: FORMAT, identity: input.identity, prompt: input.prompt, vars, ...(input.tools?.length ? { tools: input.tools } : {}) })).digest("hex");
}

/** A hash to put into a target identity in place of a value that may hold a secret, such as a URL with a query. */
export const identityHash = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 16);

export class DiskEvalCache implements EvalResponseCache {
  private readonly now: () => number;
  private prepared = false;
  constructor(private readonly options: EvalCacheOptions) { this.now = options.now ?? (() => Date.now()); }

  private path(key: string): string | undefined { return KEY.test(key) ? join(this.options.dir, `${key}.json`) : undefined; }

  get(key: string): CachedReply | undefined {
    const file = this.path(key);
    if (!file) return undefined;
    try {
      const info = statSync(file);
      if (!info.isFile() || info.size > MAX_REPLY_BYTES * 2) return undefined;
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { v?: unknown; createdAt?: unknown; reply?: unknown; finishReason?: unknown; guardrail?: unknown; toolCalls?: unknown };
      if (parsed.v !== FORMAT || typeof parsed.reply !== "string" || typeof parsed.createdAt !== "number") return undefined;
      if (this.now() - parsed.createdAt > this.options.ttlMs || parsed.createdAt > this.now() + 60_000) { try { unlinkSync(file); } catch { /* ignore */ } return undefined; }
      const finishReason = normaliseFinishReason(parsed.finishReason);
      const guardrail = parseGuardrailSignal(parsed.guardrail);
      const toolCalls = parsed.toolCalls === undefined ? undefined : parseToolCalls(parsed.toolCalls);
      return { reply: parsed.reply, ...(finishReason ? { finishReason } : {}), ...(guardrail ? { guardrail } : {}), ...(toolCalls ? { toolCalls } : {}) };
    } catch { return undefined; }
  }

  set(key: string, value: CachedReply): void {
    const file = this.path(key);
    // Malformed calls are dropped one by one (an empty list stays: "no call" is an answer). A reply of tool calls and no text is kept.
    const toolCalls = value.toolCalls?.filter(call => typeof call === "object" && call !== null && typeof call.name === "string" && call.name.length <= TOOL_LIMITS.name).slice(0, TOOL_LIMITS.calls);
    if (!file || (!value.reply && !toolCalls?.length) || Buffer.byteLength(value.reply) + Buffer.byteLength(JSON.stringify(toolCalls ?? [])) > MAX_REPLY_BYTES) return;
    try {
      if (!this.prepared) { mkdirSync(this.options.dir, { recursive: true, mode: 0o700 }); try { chmodSync(this.options.dir, 0o700); } catch { /* ignore */ } this.prepared = true; }
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify({ v: FORMAT, createdAt: this.now(), reply: value.reply, ...(value.finishReason ? { finishReason: value.finishReason } : {}), ...(value.guardrail ? { guardrail: value.guardrail } : {}), ...(toolCalls ? { toolCalls } : {}) }), { mode: 0o600 });
      renameSync(temp, file);
      this.trim();
    } catch { /* a cache that cannot write is just a miss */ }
  }

  /** Removes the oldest files until the folder is within the size cap. */
  private trim(): void {
    const files = readdirSync(this.options.dir).filter(name => name.endsWith(".json")).flatMap(name => {
      try { const info = statSync(join(this.options.dir, name)); return [{ name, size: info.size, at: info.mtimeMs }]; } catch { return []; }
    }).sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
    let total = files.reduce((sum, f) => sum + f.size, 0);
    for (const f of files) {
      if (total <= this.options.maxBytes) break;
      try { unlinkSync(join(this.options.dir, f.name)); total -= f.size; } catch { /* ignore */ }
    }
  }
}

/**
 * Empties a cache folder: removes only the files the cache writes (64 hex characters and `.json`, plus leftover temporary files),
 * never a subfolder or another file, then removes the folder when nothing else is left in it. A missing folder is not an error.
 * Refuses a path that is a symbolic link, so a link cannot point the delete elsewhere. Returns how many entries were removed.
 */
export function clearCacheDir(dir: string): number {
  let info;
  try { info = lstatSync(dir); } catch { return 0; }
  if (info.isSymbolicLink()) throw new Error(`${dir} is a symbolic link; refusing to clear it`);
  if (!info.isDirectory()) throw new Error(`${dir} is not a folder`);
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const entry = ENTRY_FILE.test(name);
    if (!entry && !TEMP_FILE.test(name)) continue;
    const path = join(dir, name);
    try { if (!lstatSync(path).isFile()) continue; unlinkSync(path); if (entry) removed++; } catch { /* gone already */ }
  }
  try { if (!readdirSync(dir).length) rmdirSync(dir); } catch { /* keep it */ }
  return removed;
}
