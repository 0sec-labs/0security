/** What `0security policy status` shows: the configuration, the cached bundle checked offline right now, and what the last run applied or refused. */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "@0/engine/shared";
import { acceptedPolicyVersion } from "../policy-bundle/index.js";
import { CentralPolicyError, verifyCentralBundle } from "./bundle.js";
import { readCache, centralPolicyDir } from "./cache.js";
import { centralPolicyRequested, FLOOR_KEY, readCentralConfig, type CentralConfig } from "./config.js";
import type { Decision } from "./precedence.js";

export interface LastRun {
  at: string;
  command: "scan" | "fix";
  result: "applied" | "blocked" | "failed";
  source?: string;
  origin?: string;
  version?: number;
  keyId?: string;
  expiresAt?: string;
  offline?: string;
  repo?: string;
  businessUnit?: string;
  scopes?: string[];
  decisions?: Decision[];
  error?: string;
}

const lastRunPath = (home?: string): string => join(centralPolicyDir(home), "last-run.json");

export function writeLastRun(run: LastRun, home?: string): void {
  try { mkdirSync(centralPolicyDir(home), { recursive: true, mode: 0o700 }); writeFileAtomic(lastRunPath(home), `${JSON.stringify(run, null, 2)}\n`); } catch { /* a status record must never break a run */ }
}

export function readLastRun(home?: string): LastRun | undefined {
  try { return existsSync(lastRunPath(home)) ? (JSON.parse(readFileSync(lastRunPath(home), "utf8")) as LastRun) : undefined; } catch { return undefined; }
}

export type SignatureState = "valid" | "invalid" | "no-key" | "none";
export interface PolicyStatus {
  configured: boolean;
  /** The reason a configured policy cannot be used for the next run, in words; absent when it can. */
  problem?: string;
  licensed: boolean;
  licenseMessage?: string;
  source?: "url" | "file";
  origin?: string;
  offlineMode?: string;
  pinVersion?: number;
  keysPinned: number;
  /** The signature check of what is cached (or of the file) just now. `invalid`: the file does not verify; `no-key`: no key pinned; `none`: nothing to check. */
  signature: SignatureState;
  cached?: { version: number; issuedAt: string; expiresAt: string; expired: boolean; checkedAt: string; keyId: string; signature: SignatureState };
  /** The lowest version a run will still accept (the last one applied on this machine). */
  versionFloor?: number;
  /** A policy was applied here before (or is cached) but the version floor file is missing: only `minVersion` and the expiry bound a replay. */
  floorMissing?: boolean;
  minVersion?: number;
  lastRun?: LastRun;
  note: string;
}

const NOTE = "A central policy binds only runs that fetch it with credentials (CI runners, managed machines). A person running the free CLI without ZERO_POLICY_URL or ZERO_POLICY_FILE is not bound.";

export function policyStatus(env: NodeJS.ProcessEnv, licensed: { ok: boolean; message?: string }, now: Date = new Date(), home?: string): PolicyStatus {
  const status: PolicyStatus = { configured: centralPolicyRequested(env), licensed: licensed.ok, keysPinned: 0, signature: "none", note: NOTE, ...(licensed.message ? { licenseMessage: licensed.message } : {}) };
  const last = readLastRun(home);
  if (last) status.lastRun = last;
  if (!status.configured) return status;
  let config: CentralConfig;
  try { config = readCentralConfig(env); } catch (error) { status.problem = error instanceof Error ? error.message : "The configuration could not be read."; return status; }
  status.source = config.url ? "url" : "file";
  status.origin = config.url ?? config.file!;
  status.offlineMode = config.offline;
  if (config.pinVersion !== undefined) status.pinVersion = config.pinVersion;
  if (config.minVersion !== undefined) status.minVersion = config.minVersion;
  status.keysPinned = config.keys.length;
  if (!config.keys.length) status.signature = "no-key";
  if (!licensed.ok) status.problem = licensed.message ?? "Central policy needs the policy-distribution entitlement.";
  const describe = (bundle: { version: number; issuedAt: string; expiresAt: string; expired: boolean; keyId: string }, checkedAt: string): void => {
    status.signature = "valid";
    status.cached = { version: bundle.version, issuedAt: bundle.issuedAt, expiresAt: bundle.expiresAt, expired: bundle.expired, checkedAt, keyId: bundle.keyId, signature: "valid" };
    const floor = acceptedPolicyVersion(FLOOR_KEY, home);
    if (floor !== undefined) status.versionFloor = floor;
    else status.floorMissing = true;
    if (bundle.expired) status.problem ??= `The policy (version ${bundle.version}) expired on ${bundle.expiresAt}; runs are refused until the policy server issues a new one.`;
  };
  if (!config.keys.length) status.problem ??= "No policy key is pinned (ZERO_POLICY_KEY or ZERO_POLICY_KEY_FILE).";
  else if (config.url) {
    const cached = readCache(config.url, config.keys, now, home);
    if (cached) describe(cached.bundle, cached.meta.checkedAt);
  } else {
    try { describe(verifyCentralBundle(readFileSync(config.file!, "utf8"), config.keys, now), now.toISOString()); }
    catch (error) { status.problem ??= error instanceof CentralPolicyError ? error.message : "The policy file could not be read."; status.signature = error instanceof CentralPolicyError && error.kind === "integrity" ? "invalid" : "none"; }
  }
  return status;
}

export function statusLines(status: PolicyStatus): string[] {
  const out: string[] = [];
  if (!status.configured) {
    out.push("Central policy: not configured. Runs are not bound by one.");
    out.push("Set ZERO_POLICY_URL (or ZERO_POLICY_FILE) and ZERO_POLICY_KEY to fetch and apply one.");
  } else {
    out.push(`Central policy: ${status.source === "url" ? "endpoint" : "file"} ${status.origin}`);
    out.push(`License: ${status.licensed ? "policy-distribution entitlement present" : status.licenseMessage ?? "policy-distribution entitlement missing"}`);
    out.push(`Pinned keys: ${status.keysPinned}   When unreachable: ${status.offlineMode}${status.pinVersion !== undefined ? `   Pinned version: ${status.pinVersion}` : ""}`);
    if (status.cached) {
      const c = status.cached;
      out.push(`Source: ${status.source === "url" ? "cache of the last fetch" : "file"}   Version: ${c.version}   Signature: ${status.signature} (key ${c.keyId})`);
      out.push(`Issued: ${c.issuedAt}   Expires: ${c.expiresAt}${c.expired ? "   EXPIRED" : ""}   Last confirmed: ${c.checkedAt}`);
      if (status.versionFloor !== undefined) out.push(`Rollback floor: ${status.versionFloor} (an older version is refused)${status.minVersion !== undefined ? `   ZERO_POLICY_MIN_VERSION: ${status.minVersion}` : ""}`);
      else out.push(`Rollback floor: MISSING. A policy is cached but no version floor is recorded (state file deleted, or a runner that keeps none). Replay is bounded only by the expiry${status.minVersion !== undefined ? ` and ZERO_POLICY_MIN_VERSION=${status.minVersion}` : "; set ZERO_POLICY_MIN_VERSION"}.`);
    } else out.push(`Cached policy: none that verifies yet${status.source === "url" ? "; the next run fetches one" : ""} (signature: ${status.signature})`);
    if (status.problem) out.push(`Problem: ${status.problem}`);
  }
  const run = status.lastRun;
  if (run) {
    out.push("", `Last run: ${run.command} at ${run.at}: ${run.result}${run.version !== undefined ? `, version ${run.version} (${run.source}${run.offline ? `, endpoint unreachable: ${run.offline}` : ""})` : ""}`);
    if (run.repo || run.businessUnit || run.scopes?.length) out.push(`  Scope: repo ${run.repo ?? "unknown"}${run.businessUnit ? `, business unit ${run.businessUnit}` : ""}; matched ${run.scopes?.length ? run.scopes.join(", ") : "no scope (defaults only)"}`);
    if (run.error) out.push(`  ${run.error}`);
    for (const d of run.decisions ?? []) if (d.outcome !== "applied") out.push(`  ${d.outcome.toUpperCase()} ${d.key}: ${d.detail}`);
    const applied = (run.decisions ?? []).filter(d => d.outcome === "applied").length;
    if (applied) out.push(`  ${applied} central value${applied === 1 ? "" : "s"} applied unchanged`);
  }
  out.push("", status.note);
  return out;
}
