/**
 * Opt-in on-disk response cache for prompt evals. A key is the SHA-256 of the target's identity, the rendered prompt and the case
 * variables; the file holds only the reply text. Secrets are never part of either: the caller builds the identity from the target's
 * kind, name, model and a hash of its URL, and never from a key or a header value. Files are 0600 in a 0700 folder, expire after a
 * time to live, and the folder is trimmed to a size cap, oldest first. Errors are never stored: the caller only calls `set` for a reply.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface EvalCacheOptions { dir: string; ttlMs: number; maxBytes: number; now?: () => number }
export interface CachedReply { reply: string }
export interface EvalResponseCache { get(key: string): CachedReply | undefined; set(key: string, value: CachedReply): void }

export const CACHE_DEFAULTS = { ttlHours: 24, maxMegabytes: 50 } as const;
export const CACHE_LIMITS = { ttlHours: 24 * 365, maxMegabytes: 2048 } as const;
const FORMAT = 1;
const KEY = /^[0-9a-f]{64}$/;
const MAX_REPLY_BYTES = 1024 * 1024;

/** Stable key for one request. Object keys of `vars` are sorted so the same case always gives the same key. */
export function cacheKey(input: { identity: string; prompt: string; vars: Readonly<Record<string, string>> }): string {
  const vars = Object.keys(input.vars).sort().map(name => [name, input.vars[name]]);
  return createHash("sha256").update(JSON.stringify({ v: FORMAT, identity: input.identity, prompt: input.prompt, vars })).digest("hex");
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
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { v?: unknown; createdAt?: unknown; reply?: unknown };
      if (parsed.v !== FORMAT || typeof parsed.reply !== "string" || typeof parsed.createdAt !== "number") return undefined;
      if (this.now() - parsed.createdAt > this.options.ttlMs || parsed.createdAt > this.now() + 60_000) { try { unlinkSync(file); } catch { /* ignore */ } return undefined; }
      return { reply: parsed.reply };
    } catch { return undefined; }
  }

  set(key: string, value: CachedReply): void {
    const file = this.path(key);
    if (!file || !value.reply || Buffer.byteLength(value.reply) > MAX_REPLY_BYTES) return;
    try {
      if (!this.prepared) { mkdirSync(this.options.dir, { recursive: true, mode: 0o700 }); try { chmodSync(this.options.dir, 0o700); } catch { /* ignore */ } this.prepared = true; }
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify({ v: FORMAT, createdAt: this.now(), reply: value.reply }), { mode: 0o600 });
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
