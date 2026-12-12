/**
 * Where a run gets its central policy from. Everything comes from the operator's environment, never from a repository:
 *   ZERO_POLICY_URL              https endpoint that serves the signed bundle (see docs/design/central-policy.md)
 *   ZERO_POLICY_FILE             a bundle file instead of a URL (air-gapped machines, or a file a CI job fetched itself)
 *   ZERO_POLICY_TOKEN            credential sent to the endpoint as a bearer token; never printed, never written to the audit log
 *   ZERO_POLICY_KEY[_FILE]       the Ed25519 public key(s) the bundle must be signed with (same rules as the fix policy bundle keys)
 *   ZERO_POLICY_OFFLINE          fail-closed (default) or last-known-good, for when the endpoint does not answer
 *   ZERO_POLICY_MAX_STALE_HOURS  with last-known-good: also stop using the cached bundle this long after the last contact
 *   ZERO_POLICY_PIN_VERSION      only this exact bundle version is accepted (a rollback below the applied floor is still refused)
 *   ZERO_POLICY_MIN_VERSION      refuse any bundle below this version; kept by you, so it holds on a runner that keeps no state
 *   ZERO_POLICY_REPOSITORY       `owner/name` (the full path on GitLab) this run belongs to; default: the CI system's own variable, then the git remote of the scanned folder
 *   ZERO_POLICY_BUSINESS_UNIT    the business unit this runner belongs to
 */
import { configuredKeys } from "../policy-bundle/index.js";
import { CentralPolicyError, type TrustedKey } from "./bundle.js";

/** One version floor for every signing key: versions are one lineage, so a bundle from an older key cannot be replayed after a newer one was applied. Key in ~/.0/policy-bundle-state.json. */
export const FLOOR_KEY = "central";

export type OfflineMode = "fail-closed" | "last-known-good";
export interface CentralConfig {
  url?: string;
  file?: string;
  token?: string;
  keys: TrustedKey[];
  offline: OfflineMode;
  maxStaleHours?: number;
  pinVersion?: number;
  minVersion?: number;
  repo?: string;
  businessUnit?: string;
}

const clean = (value: string | undefined): string | undefined => { const v = value?.trim(); return v ? v : undefined; };

/** True when the environment asks for a central policy at all. Without it a run is not bound by one. */
export function centralPolicyRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(clean(env.ZERO_POLICY_URL) || clean(env.ZERO_POLICY_FILE));
}

export function engineCentralPolicyRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ZERO_SOURCE_REVIEW_POLICY_FROM_CLIENT === "1" || centralPolicyRequested(env);
}

function positiveInt(name: string, value: string | undefined, max: number): number | undefined {
  const v = clean(value);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < 1 || n > max) throw new CentralPolicyError("config", `${name} must be a whole number from 1 to ${max}.`);
  return n;
}

/** Read the configuration. `scanRoots` are the folders the command reads: a key file inside one is refused, because the repository could have planted it. */
export function readCentralConfig(env: NodeJS.ProcessEnv = process.env, scanRoots: readonly string[] = [process.cwd()]): CentralConfig {
  const url = clean(env.ZERO_POLICY_URL);
  const file = clean(env.ZERO_POLICY_FILE);
  if (url && file) throw new CentralPolicyError("config", "Set ZERO_POLICY_URL or ZERO_POLICY_FILE, not both.");
  if (url) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new CentralPolicyError("config", "ZERO_POLICY_URL is not a valid URL."); }
    if (parsed.username || parsed.password) throw new CentralPolicyError("config", "ZERO_POLICY_URL must not contain a user name or password; use ZERO_POLICY_TOKEN.");
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))) throw new CentralPolicyError("config", "ZERO_POLICY_URL must use https (http only for localhost).");
  }
  const offline = clean(env.ZERO_POLICY_OFFLINE) ?? "fail-closed";
  if (offline !== "fail-closed" && offline !== "last-known-good") throw new CentralPolicyError("config", "ZERO_POLICY_OFFLINE must be fail-closed or last-known-good.");
  let keys: TrustedKey[];
  try { keys = configuredKeys(undefined, undefined, { ZERO_POLICY_BUNDLE_KEY: env.ZERO_POLICY_KEY, ZERO_POLICY_BUNDLE_KEY_FILE: env.ZERO_POLICY_KEY_FILE }, scanRoots); }
  catch (error) { throw new CentralPolicyError("config", (error instanceof Error ? error.message : "The policy key could not be read.").replace(/Policy bundle key/g, "Policy key").replace(/--policy-bundle-key(-file)?/g, "ZERO_POLICY_KEY")); }
  const maxStaleHours = positiveInt("ZERO_POLICY_MAX_STALE_HOURS", env.ZERO_POLICY_MAX_STALE_HOURS, 24 * 365);
  const pinVersion = positiveInt("ZERO_POLICY_PIN_VERSION", env.ZERO_POLICY_PIN_VERSION, Number.MAX_SAFE_INTEGER);
  const minVersion = positiveInt("ZERO_POLICY_MIN_VERSION", env.ZERO_POLICY_MIN_VERSION, Number.MAX_SAFE_INTEGER);
  const repo = clean(env.ZERO_POLICY_REPOSITORY)?.toLowerCase();
  if (repo && !/^[a-z0-9._-]+(?:\/[a-z0-9._-]+)+$/.test(repo)) throw new CentralPolicyError("config", "ZERO_POLICY_REPOSITORY must look like owner/name.");
  const businessUnit = clean(env.ZERO_POLICY_BUSINESS_UNIT);
  const token = clean(env.ZERO_POLICY_TOKEN);
  return { ...(url ? { url } : {}), ...(file ? { file } : {}), ...(token ? { token } : {}), keys, offline, ...(maxStaleHours !== undefined ? { maxStaleHours } : {}), ...(pinVersion !== undefined ? { pinVersion } : {}), ...(minVersion !== undefined ? { minVersion } : {}), ...(repo ? { repo } : {}), ...(businessUnit ? { businessUnit } : {}) };
}
