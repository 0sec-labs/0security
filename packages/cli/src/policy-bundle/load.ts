import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fetchScoped, isPrivateAddress } from "@0/engine";
import { acceptPolicyBundle } from "./state.js";
import { MAX_BUNDLE_BYTES, PolicyBundleError, parseTrustedKey, verifyPolicyBundle, type TrustedKey } from "./verify.js";

export interface PolicyBundleOptions { policyBundle?: string; policyBundleKey?: string[]; policyBundleKeyFile?: string[]; scanRoots?: string[] }
export interface LoadedBundle { policyText: string; version: number; keyId: string; source: string }
/** Clock and warning output, injectable for tests. */
export interface PolicyBundleRuntime { now?: () => Date; warn?: (message: string) => void }

/**
 * The hub's old pull URL carries the read token in the path (`/api/policy/pull/<token>`), so proxy and access logs keep it.
 * It works with a deprecation warning until this instant (the hub's `Sunset` header) and is refused from then on.
 */
export const LEGACY_PULL_SUNSET = "2027-03-31T00:00:00Z";
const LEGACY_PULL_PATH = /\/api\/policy\/pull\/[^/]+\/?$/;
const LEGACY_PULL_FIX = "Use https://<hub>/api/policy/pull?format=fix and put the read token in ZERO_POLICY_BUNDLE_TOKEN (sent as an Authorization: Bearer header).";

/** True for the deprecated token-in-path pull URL. The token itself is never echoed. */
export function isLegacyPolicyPullUrl(url: URL): boolean {
  return LEGACY_PULL_PATH.test(url.pathname);
}

/** Warn about the token-in-path URL before the sunset, refuse it from then on. */
export function checkLegacyPolicyPullUrl(url: URL, runtime: PolicyBundleRuntime = {}): void {
  if (!isLegacyPolicyPullUrl(url)) return;
  const now = (runtime.now ?? (() => new Date()))();
  if (now.getTime() >= Date.parse(LEGACY_PULL_SUNSET)) {
    throw new PolicyBundleError(`The policy bundle URL carries the read token in its path (/api/policy/pull/<token>). That form was retired on 2027-03-31. ${LEGACY_PULL_FIX}`);
  }
  (runtime.warn ?? ((m: string) => process.stderr.write(`warning: ${m}\n`)))(`The policy bundle URL carries the read token in its path (/api/policy/pull/<token>), where proxy and access logs keep it. This form is deprecated and stops working on 2027-03-31. ${LEGACY_PULL_FIX}`);
}

const MAX_KEY_BYTES = 16 * 1024;

/** The git working tree (or, without one, the folder) the run is started in. A key file inside it could be planted by the repository being scanned. */
function workingTreeRoot(cwd: string): string {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(cwd);
    dir = parent;
  }
}
const inside = (child: string, root: string): boolean => { const r = relative(root, child); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };

function readKeyFile(file: string, scanRoots: readonly string[]): string {
  if (!isAbsolute(file)) throw new PolicyBundleError(`Policy bundle key file must be an absolute path: ${file}`);
  let info;
  try { info = lstatSync(file); } catch { throw new PolicyBundleError(`Policy bundle key file not found: ${file}`); }
  if (info.isSymbolicLink()) throw new PolicyBundleError(`Policy bundle key file must not be a symlink: ${file}`);
  if (!info.isFile() || info.size > MAX_KEY_BYTES) throw new PolicyBundleError(`Policy bundle key file is not a small regular file: ${file}`);
  const real = realpathSync(file);
  const roots = new Set<string>();
  for (const r of scanRoots) { roots.add(resolve(r)); roots.add(workingTreeRoot(r)); if (existsSync(r)) { const rr = realpathSync(r); roots.add(rr); roots.add(workingTreeRoot(rr)); } }
  for (const root of roots) {
    if (inside(real, root) || inside(resolve(file), root)) throw new PolicyBundleError(`Policy bundle key file must be outside the working tree and every repository the command reads (${root}): ${file}`);
  }
  return readFileSync(file, "utf8");
}

/**
 * Trusted keys come from two separate sources that never fall back to each other.
 * Inline key text (--policy-bundle-key, ZERO_POLICY_BUNDLE_KEY, comma separated) is only ever parsed as a key, never opened as a path.
 * Key files (--policy-bundle-key-file, ZERO_POLICY_BUNDLE_KEY_FILE) must be absolute, not symlinks, and outside every repository the command reads (the current folder, --repo and the repository it resolves to).
 */
export function configuredKeys(inline: readonly string[] | undefined, files: readonly string[] | undefined, env: NodeJS.ProcessEnv = process.env, scan: string | readonly string[] = process.cwd()): TrustedKey[] {
  const scanRoots = typeof scan === "string" ? [scan] : scan;
  const clean = (list: readonly string[]) => list.map(v => v.trim()).filter(Boolean);
  const texts = clean([...(inline ?? []), ...(env.ZERO_POLICY_BUNDLE_KEY?.split(",") ?? [])]);
  const paths = clean([...(files ?? []), ...(env.ZERO_POLICY_BUNDLE_KEY_FILE?.split(",") ?? [])]);
  return [...texts.map(parseTrustedKey), ...paths.map(p => parseTrustedKey(readKeyFile(p, scanRoots)))];
}

/** A fixed public base: the destination the user gave must never become the trusted local origin, so loopback and private addresses stay blocked. */
const PUBLIC_BASE = "https://policy-bundle.example.com";

/** Refuse local names and private, loopback, link-local and translated addresses. The URL parser has already turned decimal, hex and octal hosts into dotted form; the engine helper handles mapped, compatible, NAT64 and 6to4 forms. */
export function assertPublicBundleUrl(url: URL): void {
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || isPrivateAddress(host)) throw new PolicyBundleError(`Policy bundle URL points at a local or private address: ${url.hostname}`);
}

async function readSource(source: string, env: NodeJS.ProcessEnv, runtime: PolicyBundleRuntime): Promise<string> {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
    let url: URL;
    try { url = new URL(source); } catch { throw new PolicyBundleError("Policy bundle URL is not valid."); }
    if (url.protocol !== "https:") throw new PolicyBundleError("Policy bundle URLs must use https.");
    assertPublicBundleUrl(url);
    if (url.username || url.password) throw new PolicyBundleError("Policy bundle URLs must not contain credentials. Use ZERO_POLICY_BUNDLE_TOKEN.");
    checkLegacyPolicyPullUrl(url, runtime);
    const token = env.ZERO_POLICY_BUNDLE_TOKEN?.trim();
    if (token && !/^[A-Za-z0-9._~+/=-]+$/.test(token)) throw new PolicyBundleError("ZERO_POLICY_BUNDLE_TOKEN is not a valid bearer token.");
    const headers: Record<string, string> = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    try {
      const res = await fetchScoped(url.href, { method: "GET", headers, redirect: "error" }, { baseUrl: PUBLIC_BASE, allowPublicNetwork: true, maxResponseBytes: MAX_BUNDLE_BYTES, timeoutMs: 15_000, maxRedirects: 0, validateUrl: u => { if (!u.startsWith("https://")) throw new Error("https only"); } });
      if (!res.ok) throw new PolicyBundleError(`Policy bundle fetch failed with HTTP ${res.status}.`);
      return await res.text();
    } catch (error) {
      if (error instanceof PolicyBundleError) throw error;
      if (token) throw new PolicyBundleError("Policy bundle fetch failed. Check the endpoint and ZERO_POLICY_BUNDLE_TOKEN.");
      throw new PolicyBundleError(`Policy bundle fetch failed: ${error instanceof Error ? error.message.split("\n")[0] : "error"}`);
    }
  }
  const path = resolve(source);
  if (!existsSync(path)) throw new PolicyBundleError(`Policy bundle file not found: ${source}`);
  if (statSync(path).size > MAX_BUNDLE_BYTES) throw new PolicyBundleError("Policy bundle is too large.");
  return readFileSync(path, "utf8");
}

/** Fetch, verify against the configured keys, check the version floor, and return the policy text. Nothing is recorded or used on failure. */
export async function loadPolicyBundle(options: PolicyBundleOptions, home?: string, env: NodeJS.ProcessEnv = process.env, runtime: PolicyBundleRuntime = {}): Promise<LoadedBundle | undefined> {
  if (!options.policyBundle) return undefined;
  const keys = configuredKeys(options.policyBundleKey, options.policyBundleKeyFile, env, [process.cwd(), ...(options.scanRoots ?? [])]);
  const verified = verifyPolicyBundle(await readSource(options.policyBundle, env, runtime), keys);
  acceptPolicyBundle(verified, home);
  return { policyText: verified.policyText, version: verified.version, keyId: verified.keyId, source: options.policyBundle };
}
