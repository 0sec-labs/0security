/**
 * Microsoft Entra ID tokens for a `kind: chat` target on Azure OpenAI and for a judge there, instead of an API key.
 *
 *   auth:
 *     entra: { tenantIdEnv: AZURE_TENANT_ID, clientIdEnv: AZURE_CLIENT_ID, clientSecretEnv: AZURE_CLIENT_SECRET }
 *   # or
 *   auth: { managedIdentity: true }
 *
 * `entra` signs in as an app registration with its client secret (the client-credentials grant at login.microsoftonline.com, or
 * the authority in AZURE_AUTHORITY_HOST). `managedIdentity` uses the identity of the machine or pod: workload identity, the
 * host-injected managed identity endpoint, or the Azure instance metadata service (see runtime/providers/azure-entra.ts).
 *
 * The file holds only variable NAMES. Tokens stay in memory, are refreshed five minutes before they expire, are shared by every
 * sender of a run that uses the same identity, and are dropped after a 401 so the next call fetches a new one. The token goes
 * only to an Azure OpenAI host over https; neither it nor the secret appears in an error.
 *
 * Outbound: the token request only (the `azure-entra-token` entry in scripts/egress-inventory.json).
 */
import { createHash } from "node:crypto";
import { createAzureEntraTokenProvider, type AzureClientSecret } from "../../runtime/providers/azure-entra.js";

export type AzureAuth = { entra: { tenantIdEnv: string; clientIdEnv: string; clientSecretEnv: string } } | { managedIdentity: true };
export const AZURE_ENTRA_KEYS = ["tenantIdEnv", "clientIdEnv", "clientSecretEnv"] as const;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Validates an `auth` block from redteam.yaml. Reports problems through `add` and returns undefined for a bad block. */
export function readAzureAuth(raw: unknown, path: string, add: (at: string, message: string) => void): AzureAuth | undefined {
  const shape = "must be { entra: { tenantIdEnv, clientIdEnv, clientSecretEnv } } or { managedIdentity: true }";
  if (!isObject(raw)) { add(path, shape); return undefined; }
  const keys = Object.keys(raw);
  if (keys.length !== 1 || (keys[0] !== "entra" && keys[0] !== "managedIdentity")) { add(path, shape); return undefined; }
  if (keys[0] === "managedIdentity") {
    if (raw["managedIdentity"] !== true) { add(`${path}.managedIdentity`, "must be true"); return undefined; }
    return { managedIdentity: true };
  }
  const entra = raw["entra"];
  if (!isObject(entra)) { add(`${path}.entra`, "must be an object with tenantIdEnv, clientIdEnv and clientSecretEnv"); return undefined; }
  for (const key of Object.keys(entra)) if (!(AZURE_ENTRA_KEYS as readonly string[]).includes(key)) add(`${path}.entra.${key}`, `is not a known field; use ${AZURE_ENTRA_KEYS.join(", ")}`);
  const out: Partial<Record<(typeof AZURE_ENTRA_KEYS)[number], string>> = {};
  let ok = true;
  for (const key of AZURE_ENTRA_KEYS) {
    const value = entra[key];
    if (typeof value !== "string" || !value.trim()) { add(`${path}.entra.${key}`, "is required"); ok = false; continue; }
    if (value.length > 64 || !ENV_NAME.test(value)) { add(`${path}.entra.${key}`, "must be the NAME of an environment variable, never the value (no secret belongs in this file)"); ok = false; continue; }
    out[key] = value;
  }
  return ok && Object.keys(entra).length === AZURE_ENTRA_KEYS.length ? { entra: out as { tenantIdEnv: string; clientIdEnv: string; clientSecretEnv: string } } : undefined;
}

export class AzureAuthError extends Error {}

/** Host suffixes of Azure OpenAI and Azure AI Foundry endpoints (public, US Government and China clouds). */
export const AZURE_OPENAI_HOST_SUFFIXES = [
  ".openai.azure.com", ".services.ai.azure.com", ".cognitiveservices.azure.com",
  ".openai.azure.us", ".openai.azure.cn", ".cognitiveservices.azure.us", ".cognitiveservices.azure.cn",
] as const;

/** Why an Entra token must not be sent to this URL, or undefined when it may. Only https Azure OpenAI hosts take the token. */
export function azureEndpointProblem(raw: string): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return "is not a URL"; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || !AZURE_OPENAI_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) {
    return `must be an https Azure OpenAI endpoint (a host ending in ${AZURE_OPENAI_HOST_SUFFIXES[0]} or another Azure AI host) to receive an Entra ID token`;
  }
  return undefined;
}

export interface AzureTokenSource {
  token(): Promise<string>;
  /** Drops the cached token, so the next call fetches a new one. */
  invalidate(): void;
}

export interface AzureAuthOptions { fetch: typeof fetch; now?(): number }

/** One token source per identity and fetch function, so the target and the judge of a run share one token when they use the same identity. */
const shared = new WeakMap<typeof fetch, Map<string, AzureTokenSource>>();

/**
 * The token source for an `auth` block. Reads the variables now, so a missing one stops the run before anything is sent.
 * `env` also supplies AZURE_AUTHORITY_HOST and the managed identity variables (AZURE_CLIENT_ID for a user-assigned identity).
 */
export function azureAuthFor(auth: AzureAuth, env: Readonly<Record<string, string | undefined>>, options: AzureAuthOptions): AzureTokenSource {
  let clientSecret: AzureClientSecret | undefined;
  if ("entra" in auth) {
    const read = (name: string, what: string): string => {
      const value = env[name]?.trim();
      if (!value) throw new AzureAuthError(`${name} is not set (${what})`);
      return value;
    };
    clientSecret = {
      tenantId: read(auth.entra.tenantIdEnv, "the Entra tenant id"),
      clientId: read(auth.entra.clientIdEnv, "the app registration's client id"),
      clientSecret: read(auth.entra.clientSecretEnv, "the app registration's client secret"),
    };
  }
  const authority = env["AZURE_AUTHORITY_HOST"] ?? "";
  const id = createHash("sha256").update(clientSecret
    ? `secret\u0000${authority}\u0000${clientSecret.tenantId}\u0000${clientSecret.clientId}\u0000${clientSecret.clientSecret}`
    : `managed\u0000${authority}\u0000${env["AZURE_CLIENT_ID"] ?? ""}\u0000${env["AZURE_TENANT_ID"] ?? ""}\u0000${env["AZURE_FEDERATED_TOKEN_FILE"] ?? ""}\u0000${env["IDENTITY_ENDPOINT"] ?? ""}`).digest("hex");
  let byId = shared.get(options.fetch);
  if (!byId) { byId = new Map(); shared.set(options.fetch, byId); }
  const existing = byId.get(id);
  if (existing) return existing;
  const provider = createAzureEntraTokenProvider({ env, fetchImpl: options.fetch, ...(options.now ? { now: options.now } : {}), ...(clientSecret ? { clientSecret } : {}) });
  const source: AzureTokenSource = { token: () => provider.getToken(), invalidate: () => provider.invalidate() };
  byId.set(id, source);
  return source;
}
