/** The cached bundle and its HTTP validators, kept per endpoint in ~/.0/central-policy/. The cache is never trusted by itself: it is verified again on every read. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homeStateDir, writeFileAtomic } from "@0/engine/shared";
import { verifyCentralBundle, type TrustedKey, type VerifiedCentralBundle } from "./bundle.js";

export interface CacheMeta { etag?: string; /** Last time the endpoint confirmed this bundle (ISO). */ checkedAt: string; version: number }
export interface Cached { raw: string; meta: CacheMeta; bundle: VerifiedCentralBundle }

export const centralPolicyDir = (home?: string): string => join(homeStateDir(home), "central-policy");
/** One cache per endpoint (a hash of the URL, which holds no secret) or per file path. */
export const cacheKey = (endpoint: string): string => createHash("sha256").update(endpoint).digest("hex").slice(0, 16);
const paths = (endpoint: string, home?: string) => { const base = join(centralPolicyDir(home), cacheKey(endpoint)); return { bundle: `${base}.bundle.json`, meta: `${base}.meta.json` }; };

/** The cached bundle, or undefined when there is none or it no longer verifies against the pinned keys (a bad cache is the same as no cache). */
export function readCache(endpoint: string, keys: readonly TrustedKey[], now: Date, home?: string): Cached | undefined {
  const p = paths(endpoint, home);
  if (!existsSync(p.bundle) || !existsSync(p.meta)) return undefined;
  try {
    const raw = readFileSync(p.bundle, "utf8");
    const meta = JSON.parse(readFileSync(p.meta, "utf8")) as CacheMeta;
    if (typeof meta.checkedAt !== "string" || Number.isNaN(Date.parse(meta.checkedAt))) return undefined;
    const bundle = verifyCentralBundle(raw, keys, now);
    return { raw, meta: { ...meta, version: bundle.version }, bundle };
  } catch { return undefined; }
}

export function writeCache(endpoint: string, raw: string, meta: CacheMeta, home?: string): void {
  const p = paths(endpoint, home);
  mkdirSync(centralPolicyDir(home), { recursive: true, mode: 0o700 });
  writeFileAtomic(p.bundle, raw);
  writeFileAtomic(p.meta, `${JSON.stringify(meta)}\n`);
}

/** After the endpoint answered 304: same bundle, new check time. */
export function touchCache(endpoint: string, cached: Cached, now: Date, home?: string): void {
  writeFileAtomic(paths(endpoint, home).meta, `${JSON.stringify({ ...cached.meta, checkedAt: now.toISOString() })}\n`);
}
