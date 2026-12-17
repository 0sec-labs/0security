import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { homeStateDir } from "../shared/paths.js";
import { DEFAULT_LIFETIME_MS, HOSTED_SANDBOX_PROVIDERS, MAX_LIFETIME_MS, type HostedSandboxProviderId } from "./types.js";

/**
 * Operator choices only. The file lives in the operator's own state folder and is never read from a workspace or
 * repository, so a repository cannot enable or select a hosted sandbox. It names the environment variable that holds
 * the vendor API key; it never holds the key.
 */
export interface HostedSandboxConfig {
  schemaVersion: 1;
  provider: HostedSandboxProviderId;
  apiKeyEnv: string;
  lifetimeMs: number;
  /** Vendor template (E2B), image (Vercel) or snapshot (boxd). Unset uses the vendor default. */
  image?: string;
  /** Test and proxy override for the vendor API. HTTPS, or HTTP on loopback only. */
  apiUrl?: string;
}

const HAS_POSIX_PERMISSIONS = process.platform !== "win32";

export function hostedSandboxConfigPath(home: string = process.env.HOME || homedir()): string {
  return join(homeStateDir(home), "hosted-sandbox.json");
}

function isSafeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    return url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  } catch { return false; }
}

export function normalizeHostedSandboxConfig(raw: unknown): HostedSandboxConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Invalid hosted sandbox configuration.");
  const c = raw as Record<string, unknown>;
  if (c.schemaVersion !== 1 || !HOSTED_SANDBOX_PROVIDERS.includes(c.provider as HostedSandboxProviderId)
    || typeof c.apiKeyEnv !== "string" || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(c.apiKeyEnv)) throw new Error("Invalid hosted sandbox configuration.");
  const lifetimeMs = c.lifetimeMs === undefined ? DEFAULT_LIFETIME_MS : c.lifetimeMs;
  if (typeof lifetimeMs !== "number" || !Number.isInteger(lifetimeMs) || lifetimeMs < 30_000 || lifetimeMs > MAX_LIFETIME_MS) throw new Error(`The hosted sandbox lifetime must be 30 seconds to ${MAX_LIFETIME_MS / 60_000} minutes.`);
  if (c.image !== undefined && (typeof c.image !== "string" || !/^[\w./:@-]{1,200}$/.test(c.image))) throw new Error("Invalid hosted sandbox image.");
  if (c.apiUrl !== undefined && (typeof c.apiUrl !== "string" || !isSafeUrl(c.apiUrl))) throw new Error("The hosted sandbox API URL must be HTTPS, or HTTP on loopback.");
  return { schemaVersion: 1, provider: c.provider as HostedSandboxProviderId, apiKeyEnv: c.apiKeyEnv, lifetimeMs,
    ...(c.image === undefined ? {} : { image: c.image as string }), ...(c.apiUrl === undefined ? {} : { apiUrl: c.apiUrl as string }) };
}

/** Undefined when the operator has not configured a hosted sandbox. */
export function loadHostedSandboxConfig(home?: string): HostedSandboxConfig | undefined {
  const file = hostedSandboxConfigPath(home);
  if (!existsSync(file)) return undefined;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (HAS_POSIX_PERMISSIONS && (stat.mode & 0o077) !== 0) || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("The hosted sandbox configuration must be an operator-owned, private regular file (mode 0600).");
  }
  return normalizeHostedSandboxConfig(JSON.parse(readFileSync(file, "utf8")));
}

export function saveHostedSandboxConfig(config: HostedSandboxConfig, home?: string): void {
  const path = hostedSandboxConfigPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(normalizeHostedSandboxConfig(config), null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

export interface HostedSandboxAdmission { config: HostedSandboxConfig; apiKey: string }

/**
 * The only way to a provider. Refuses unless the operator configured a provider AND this run passed an
 * acknowledgement naming that same provider. Nothing is read from a repository.
 */
export function admitHostedSandbox(input: { config: HostedSandboxConfig | undefined; acknowledged: string | undefined; env?: Readonly<NodeJS.ProcessEnv> }): HostedSandboxAdmission {
  const { config, acknowledged } = input;
  if (!config) throw new Error("No hosted sandbox is configured. An operator opts in with `0security computers sandbox setup --provider <e2b|vercel|boxd>`; a repository cannot.");
  if (!acknowledged) throw new Error(`A hosted sandbox sends the code and workspace files to ${config.provider}. Re-run with --allow-hosted-sandbox ${config.provider} to accept that for this run. Nothing was sent.`);
  if (acknowledged !== config.provider) throw new Error(`--allow-hosted-sandbox ${acknowledged} does not match the configured provider ${config.provider}. Nothing was sent.`);
  const apiKey = (input.env ?? process.env)[config.apiKeyEnv];
  if (!apiKey?.trim()) throw new Error(`Set ${config.apiKeyEnv} to the ${config.provider} API key. Nothing was sent.`);
  return { config, apiKey: apiKey.trim() };
}
