/**
 * The free 0security Cloud account, stored in `~/.0/cloud-account.json` (mode 0600, rewritten atomically). It holds the email address,
 * the bearer token, the monthly limit the service announced and the last usage it reported. Nothing here prints the token.
 *
 * Older versions wrote `~/.0/brain-account.json`; reading moves that file to the new name once (see migrateLegacyAccount).
 * While a sign-in waits for its code, `~/.0/cloud-login.json` remembers only the email address, so `0security login verify <code>`
 * needs no `--email`.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { homeStateDir, writeFileAtomic } from "@0/engine/shared";

export const CLOUD_ACCOUNT_FILENAME = "cloud-account.json";
/** The file name before the rename to 0security Cloud. */
export const LEGACY_ACCOUNT_FILENAME = "brain-account.json";
export const PENDING_LOGIN_FILENAME = "cloud-login.json";

export interface CloudAccount {
  email: string;
  token: string;
  monthlyLimit?: number;
  /** The last usage the service reported (`X-Brain-Usage` header), with when it was seen. */
  usage?: { used: number; limit: number; seenAt: string };
  savedAt: string;
}

export function cloudAccountPath(homeDir?: string): string { return join(homeStateDir(homeDir), CLOUD_ACCOUNT_FILENAME); }
const legacyAccountPath = (homeDir?: string): string => join(homeStateDir(homeDir), LEGACY_ACCOUNT_FILENAME);
const pendingLoginPath = (homeDir?: string): string => join(homeStateDir(homeDir), PENDING_LOGIN_FILENAME);

const exists = (path: string): boolean => { try { readFileSync(path); return true; } catch { return false; } };

/** Moves `brain-account.json` to `cloud-account.json` when only the old file is there, keeping mode 0600. Quiet on failure. */
export function migrateLegacyAccount(homeDir?: string): void {
  const next = cloudAccountPath(homeDir);
  const legacy = legacyAccountPath(homeDir);
  if (exists(next) || !exists(legacy)) return;
  try { renameSync(legacy, next); chmodSync(next, 0o600); } catch { /* read the old file below instead */ }
}

function parseAccount(path: string): CloudAccount | undefined {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
  if (typeof raw !== "object" || raw === null) return undefined;
  const a = raw as Record<string, unknown>;
  if (typeof a["email"] !== "string" || typeof a["token"] !== "string" || !a["token"]) return undefined;
  const usage = a["usage"] as Record<string, unknown> | undefined;
  return {
    email: a["email"], token: a["token"], savedAt: typeof a["savedAt"] === "string" ? a["savedAt"] : "",
    ...(typeof a["monthlyLimit"] === "number" ? { monthlyLimit: a["monthlyLimit"] } : {}),
    ...(usage && typeof usage["used"] === "number" && typeof usage["limit"] === "number" ? { usage: { used: usage["used"], limit: usage["limit"], seenAt: typeof usage["seenAt"] === "string" ? usage["seenAt"] : "" } } : {}),
  };
}

export function loadCloudAccount(homeDir?: string): CloudAccount | undefined {
  migrateLegacyAccount(homeDir);
  return parseAccount(cloudAccountPath(homeDir)) ?? parseAccount(legacyAccountPath(homeDir));
}

function writePrivate(path: string, value: unknown): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, 0o600);
    chmodSync(path, 0o600);
    return true;
  } catch { return false; }
}

/** Writes the account; false when the home directory is not writable. A finished sign-in also clears the pending email. */
export function saveCloudAccount(account: CloudAccount, homeDir?: string): boolean {
  const saved = writePrivate(cloudAccountPath(homeDir), account);
  if (saved) { try { rmSync(legacyAccountPath(homeDir), { force: true }); rmSync(pendingLoginPath(homeDir), { force: true }); } catch { /* best effort */ } }
  return saved;
}

/** Removes the account (and a leftover old-name file); true when one was there. */
export function clearCloudAccount(homeDir?: string): boolean {
  let removed = false;
  for (const path of [cloudAccountPath(homeDir), legacyAccountPath(homeDir), pendingLoginPath(homeDir)]) {
    if (!exists(path)) continue;
    try { rmSync(path, { force: true }); if (path !== pendingLoginPath(homeDir)) removed = true; } catch { /* keep going */ }
  }
  return removed;
}

/** Records the usage the service reported, keeping everything else. */
export function recordCloudUsage(usage: { used: number; limit: number }, now: Date, homeDir?: string): void {
  const account = loadCloudAccount(homeDir);
  if (!account) return;
  saveCloudAccount({ ...account, usage: { ...usage, seenAt: now.toISOString() } }, homeDir);
}

/** Remembers the email a code was sent to, so the verify step can omit it. */
export function savePendingLogin(email: string, homeDir?: string): void { writePrivate(pendingLoginPath(homeDir), { email }); }

export function loadPendingLogin(homeDir?: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(pendingLoginPath(homeDir), "utf8")) as { email?: unknown };
    return typeof raw.email === "string" && raw.email ? raw.email : undefined;
  } catch { return undefined; }
}
