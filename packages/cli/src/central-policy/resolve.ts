/**
 * Get the current central policy: fetch with ETag, verify offline against the pinned key, refuse anything older than what was applied,
 * and decide what an unreachable endpoint means. Only "the endpoint did not answer" (network error, timeout, 5xx or 429) may
 * fall back to the cache, and only under `last-known-good`. A bad signature, a rollback, an expiry, an unknown key in the
 * document or a 401/403/404 from the endpoint always stops the run.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fetchScoped } from "@0/engine";
import { acceptPolicyBundle, acceptedPolicyVersion } from "../policy-bundle/index.js";
import { readLastRun } from "./status.js";
import { CentralPolicyError, MAX_CENTRAL_BUNDLE_BYTES, verifyCentralBundle, type VerifiedCentralBundle } from "./bundle.js";
import { readCache, sanitizeEtag, touchCache, writeCache, type Cached } from "./cache.js";
import { FLOOR_KEY, type CentralConfig } from "./config.js";

export type PolicySource = "server" | "server-not-modified" | "cache" | "file" | "attached-client";
export interface Resolution {
  source: PolicySource;
  bundle: VerifiedCentralBundle;
  /** The endpoint was not reached and the cached bundle was used. */
  offline?: string;
  /** Where it came from, without credentials: the endpoint URL or the file path. */
  origin: string;
  checkedAt: string;
  /** The version floor file was missing although a policy had been applied here before (deleted, or an ephemeral runner with a surviving cache). Only `ZERO_POLICY_MIN_VERSION` and the bundle's expiry bound a replay then. */
  floorMissing?: boolean;
}

export interface HttpReply { status: number; etag?: string | undefined; text: string }
export type HttpGet = (url: string, headers: Record<string, string>) => Promise<HttpReply>;
export interface ResolveDeps { get?: HttpGet; now?: () => Date; home?: string; env?: NodeJS.ProcessEnv }

const TIMEOUT_MS = 15_000;

/** Network and DNS failures come out of here as a thrown Error; the caller treats them as "unreachable". */
export function defaultGet(): HttpGet {
  return async (url, headers) => {
    const target = new URL(url);
    const res = await fetchScoped(url, { method: "GET", headers }, { baseUrl: target.origin, allowPublicNetwork: false, maxResponseBytes: MAX_CENTRAL_BUNDLE_BYTES, timeoutMs: TIMEOUT_MS, maxRedirects: 0, validateUrl: () => undefined });
    return { status: res.status, etag: res.headers.get("etag") ?? undefined, text: res.status === 304 ? "" : await res.text() };
  };
}

/** Record the version as applied. Returns true when the floor file was missing although a policy had been applied here before (it was deleted, or this is an ephemeral runner with a surviving cache). */
function accept(bundle: VerifiedCentralBundle, hadBefore: boolean, home?: string): boolean {
  try {
    const missing = hadBefore && acceptedPolicyVersion(FLOOR_KEY, home) === undefined;
    acceptPolicyBundle({ version: bundle.version, policyText: "", keyId: FLOOR_KEY, digest: bundle.digest }, home);
    return missing;
  } catch (error) {
    const message = error instanceof Error ? error.message : "The central policy version floor could not be checked.";
    throw new CentralPolicyError(/replay/.test(message) ? "rollback" : "config", message.replace("Policy bundle version", "Central policy version").replace(/Policy bundle state/g, "Policy version state"));
  }
}

function checkUsable(bundle: VerifiedCentralBundle, config: CentralConfig): void {
  if (config.minVersion !== undefined && bundle.version < config.minVersion) throw new CentralPolicyError("rollback", `Central policy version ${bundle.version} is below ZERO_POLICY_MIN_VERSION=${config.minVersion}.`);
  if (bundle.expired) throw new CentralPolicyError("expired", `The central policy (version ${bundle.version}) expired on ${bundle.expiresAt}. The policy server must issue a new one.`);
  if (config.pinVersion !== undefined && bundle.version !== config.pinVersion) throw new CentralPolicyError("pin", `Central policy version ${bundle.version} does not match ZERO_POLICY_PIN_VERSION=${config.pinVersion}.`);
}

export function resolveAttachedCentralPolicy(config: CentralConfig, envelope: string, deps: ResolveDeps = {}): Resolution {
  const now = (deps.now ?? (() => new Date()))();
  const bundle = verifyCentralBundle(envelope, config.keys, now);
  checkUsable(bundle, config);
  const floorMissing = accept(bundle, readLastRun(deps.home)?.version !== undefined, deps.home);
  return { source: "attached-client", bundle, origin: "attached client", checkedAt: now.toISOString(), ...(floorMissing ? { floorMissing } : {}) };
}

function resolveFile(config: CentralConfig, now: Date, home?: string): Resolution {
  const path = resolve(config.file!);
  if (!existsSync(path)) throw new CentralPolicyError("config", `Policy bundle file not found: ${config.file}`);
  if (statSync(path).size > MAX_CENTRAL_BUNDLE_BYTES) throw new CentralPolicyError("integrity", "The policy bundle is too large.");
  const bundle = verifyCentralBundle(readFileSync(path, "utf8"), config.keys, now);
  checkUsable(bundle, config);
  const floorMissing = accept(bundle, readLastRun(home)?.version !== undefined, home);
  return { source: "file", bundle, origin: path, checkedAt: now.toISOString(), ...(floorMissing ? { floorMissing } : {}) };
}

function offlineFallback(config: CentralConfig, cached: Cached | undefined, why: string, now: Date, home?: string): Resolution {
  const origin = config.url!;
  if (config.offline !== "last-known-good") throw new CentralPolicyError("unreachable", `The policy endpoint could not be reached (${why}) and ZERO_POLICY_OFFLINE is fail-closed, so the run stopped.`);
  if (!cached) throw new CentralPolicyError("unreachable", `The policy endpoint could not be reached (${why}) and no verified policy is cached, so the run stopped.`);
  if (cached.bundle.expired) throw new CentralPolicyError("expired", `The policy endpoint could not be reached (${why}) and the cached policy (version ${cached.bundle.version}) expired on ${cached.bundle.expiresAt}, so the run stopped.`);
  if (config.maxStaleHours !== undefined && now.getTime() - Date.parse(cached.meta.checkedAt) > config.maxStaleHours * 3_600_000) throw new CentralPolicyError("expired", `The policy endpoint could not be reached (${why}) and the cached policy was last confirmed ${cached.meta.checkedAt}, older than ZERO_POLICY_MAX_STALE_HOURS=${config.maxStaleHours}, so the run stopped.`);
  checkUsable(cached.bundle, config);
  const floorMissing = accept(cached.bundle, true, home);
  return { source: "cache", bundle: cached.bundle, offline: why, origin, checkedAt: cached.meta.checkedAt, ...(floorMissing ? { floorMissing } : {}) };
}

export async function resolveCentralPolicy(config: CentralConfig, deps: ResolveDeps = {}): Promise<Resolution> {
  const now = (deps.now ?? (() => new Date()))();
  if (config.file) return resolveFile(config, now, deps.home);
  const endpoint = config.url!;
  const get = deps.get ?? defaultGet();
  // A cached bundle that does not verify, or is not the pinned version, is the same as none: no validator is sent for it.
  const cached = readCache(endpoint, config.keys, now, deps.home);
  const usable = cached && (config.pinVersion === undefined || cached.bundle.version === config.pinVersion) ? cached : undefined;
  const url = new URL(endpoint);
  if (config.pinVersion !== undefined) url.searchParams.set("version", String(config.pinVersion));
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "0security-policy-client" };
  if (config.token) headers.authorization = `Bearer ${config.token}`;
  if (usable?.meta.etag) headers["if-none-match"] = usable.meta.etag;

  let reply: HttpReply;
  try { reply = await get(url.href, headers); }
  catch (error) { return offlineFallback(config, cached, (error instanceof Error ? error.message : "no answer").split("\n")[0]!.slice(0, 160), now, deps.home); }

  if (reply.status >= 500 || reply.status === 429) return offlineFallback(config, cached, `HTTP ${reply.status}`, now, deps.home);
  if (reply.status === 304) {
    if (!usable) throw new CentralPolicyError("integrity", "The policy endpoint answered 304 but no verified policy is cached.");
    checkUsable(usable.bundle, config);
    const floorMissing = accept(usable.bundle, true, deps.home);
    touchCache(endpoint, usable, now, deps.home);
    return { source: "server-not-modified", bundle: usable.bundle, origin: endpoint, checkedAt: now.toISOString(), ...(floorMissing ? { floorMissing } : {}) };
  }
  if (reply.status !== 200) throw new CentralPolicyError("refused", `The policy endpoint refused the request (HTTP ${reply.status}). Check ZERO_POLICY_TOKEN and that this runner is enrolled.`);
  const bundle = verifyCentralBundle(reply.text, config.keys, now);
  checkUsable(bundle, config);
  const floorMissing = accept(bundle, cached !== undefined, deps.home);
  const etag = sanitizeEtag(reply.etag);
  writeCache(endpoint, reply.text, { ...(etag ? { etag } : {}), checkedAt: now.toISOString(), version: bundle.version }, deps.home);
  return { source: "server", bundle, origin: endpoint, checkedAt: now.toISOString(), ...(floorMissing ? { floorMissing } : {}) };
}
