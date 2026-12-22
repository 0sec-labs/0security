import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * Microsoft Entra ID tokens for Azure OpenAI, with no stored key.
 *
 * Opt in with `AZURE_OPENAI_AUTH=entra`. The token comes from the identity of
 * the machine or pod, in this order:
 *  1. Workload identity (`AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`).
 *  2. A managed identity endpoint injected by the host (`IDENTITY_ENDPOINT`, `IDENTITY_HEADER`).
 *  3. The instance metadata service of an Azure VM.
 * With `AZURE_OPENAI_ENTRA_SOURCE=azure-cli` the token comes from the signed-in Azure CLI
 * instead (`az account get-access-token`), for a workstation or a CI job after `az login`.
 *
 * Tokens live in memory only. Errors never include response bodies, token
 * values or the assertion file contents.
 */

export const AZURE_AUTH_ENV = "AZURE_OPENAI_AUTH";
/** Set to `azure-cli` to take the token from the signed-in Azure CLI instead of the machine identity. */
export const AZURE_ENTRA_SOURCE_ENV = "AZURE_OPENAI_ENTRA_SOURCE";
/** Stand-in for the API key so the rest of the runtime sees a configured provider. It is not a secret. */
export const AZURE_ENTRA_PLACEHOLDER = "entra-id";

const SCOPE_RESOURCE = "https://cognitiveservices.azure.com";
const DEFAULT_AUTHORITY = "https://login.microsoftonline.com";
const IMDS_URL = "http://169.254.169.254/metadata/identity/oauth2/token";
const REQUEST_TIMEOUT_MS = 5000;
/** The Azure CLI starts Python and may refresh its own token, so it gets longer than an HTTP request. */
const AZURE_CLI_TIMEOUT_MS = 30_000;
/** Refresh this long before expiry. */
const EXPIRY_SKEW_MS = 5 * 60 * 1000;
const FALLBACK_LIFETIME_MS = 30 * 60 * 1000;

const AZURE_ENDPOINT_SUFFIXES = [
  ".openai.azure.com", ".services.ai.azure.com", ".cognitiveservices.azure.com",
  ".openai.azure.us", ".openai.azure.cn", ".cognitiveservices.azure.us", ".cognitiveservices.azure.cn",
];

/**
 * The Entra token is valid for Azure OpenAI. Send it only to an Azure endpoint over https,
 * never to the public OpenAI API or another host that a base URL variable names.
 */
export function assertAzureEntraEndpoint(baseUrl: string): void {
  let url: URL;
  try { url = new URL(baseUrl); } catch {
    throw new Error("Entra ID sign-in needs AZURE_OPENAI_BASE_URL set to your Azure OpenAI endpoint.");
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || !AZURE_ENDPOINT_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new Error("Entra ID sign-in sends its token only to an Azure OpenAI endpoint. Set AZURE_OPENAI_BASE_URL to https://<resource>.openai.azure.com/openai/v1 or use an API key.");
  }
}

export type AzureEntraSource = "client-secret" | "azure-cli" | "workload-identity" | "managed-identity-endpoint" | "instance-metadata";

export function azureEntraEnabled(env: Readonly<NodeJS.ProcessEnv>): boolean {
  return env[AZURE_AUTH_ENV]?.trim().toLowerCase() === "entra";
}

export function configuredAzureCredential(env: Readonly<NodeJS.ProcessEnv>, explicitKey?: string): string | undefined {
  return azureEntraEnabled(env) ? AZURE_ENTRA_PLACEHOLDER : explicitKey ?? env.AZURE_OPENAI_API_KEY;
}

export function isAzureEntraCredential(apiKey: string, env: Readonly<NodeJS.ProcessEnv>): boolean {
  return apiKey === AZURE_ENTRA_PLACEHOLDER || azureEntraEnabled(env);
}

/** Resolve Azure's endpoint without applying OpenAI endpoint defaults to an Entra connection. */
export function configuredAzureBaseUrl(env: Readonly<NodeJS.ProcessEnv>, apiKey: string, codexBaseUrl?: string): string | undefined {
  const entra = isAzureEntraCredential(apiKey, env);
  return env.AZURE_OPENAI_BASE_URL ?? (entra ? undefined : env.OPENAI_BASE_URL) ?? codexBaseUrl;
}

export function azureEntraSource(env: Readonly<NodeJS.ProcessEnv>): AzureEntraSource {
  const chosen = env[AZURE_ENTRA_SOURCE_ENV]?.trim().toLowerCase();
  if (chosen === "azure-cli") return "azure-cli";
  if (chosen) throw new Error(`${AZURE_ENTRA_SOURCE_ENV} accepts only azure-cli; leave it unset to use the identity of the machine or pod.`);
  if (env.AZURE_FEDERATED_TOKEN_FILE?.trim()) {
    if (!env.AZURE_CLIENT_ID?.trim() || !env.AZURE_TENANT_ID?.trim()) {
      throw new Error("Entra ID workload identity needs AZURE_FEDERATED_TOKEN_FILE, AZURE_CLIENT_ID and AZURE_TENANT_ID.");
    }
    return "workload-identity";
  }
  if (env.IDENTITY_ENDPOINT?.trim() || env.IDENTITY_HEADER?.trim()) {
    if (!env.IDENTITY_ENDPOINT?.trim() || !env.IDENTITY_HEADER?.trim()) {
      throw new Error("Entra ID managed identity needs both IDENTITY_ENDPOINT and IDENTITY_HEADER.");
    }
    return "managed-identity-endpoint";
  }
  return "instance-metadata";
}

interface TokenResponse {
  access_token?: unknown;
  expires_in?: unknown;
  expires_on?: unknown;
}

/** Runs the Azure CLI with these arguments and answers its standard output. Replaceable in tests. */
export type AzureCliRunner = (args: readonly string[], signal: AbortSignal) => Promise<string>;

const runAzureCli: AzureCliRunner = (args, signal) => new Promise((resolve, reject) => {
  // On Windows the CLI is a batch file, which execFile can run only through the shell. The arguments are fixed or validated.
  const windows = process.platform === "win32";
  execFile(windows ? "az.cmd" : "az", [...args], { signal, shell: windows, windowsHide: true, maxBuffer: 1024 * 1024 },
    (error, stdout) => error ? reject(error) : resolve(stdout));
});

/** `az account get-access-token --output json`: `accessToken`, and `expires_on` (epoch seconds, CLI 2.54 and later) or `expiresOn` (local time). */
function azureCliBody(stdout: string): TokenResponse {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { throw new Error("Entra ID token from the Azure CLI was not JSON. Update the Azure CLI."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Entra ID token from the Azure CLI was not a JSON object.");
  const record = parsed as Record<string, unknown>;
  const localExpiry = typeof record.expiresOn === "string" ? Date.parse(record.expiresOn.replace(" ", "T")) : NaN;
  return {
    access_token: record.accessToken,
    expires_on: record.expires_on ?? (Number.isFinite(localExpiry) ? Math.floor(localExpiry / 1000) : undefined),
  };
}

const TENANT_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;

function expirySeconds(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return;
  const seconds = Number(value);
  return Number.isFinite(seconds) && Number.isFinite(seconds * 1000) ? seconds : undefined;
}

function expiryOf(body: TokenResponse, startedAt: number): number {
  const relative = expirySeconds(body.expires_in);
  const absolute = expirySeconds(body.expires_on);
  const expiresIn = relative === undefined ? Infinity : startedAt + relative * 1000;
  const expiresOn = absolute === undefined || absolute < 1e9 ? Infinity : absolute * 1000;
  const expiresAt = Math.min(expiresIn, expiresOn);
  return Number.isFinite(expiresAt) ? expiresAt : startedAt + FALLBACK_LIFETIME_MS;
}

/** The Entra ID authority origin: login.microsoftonline.com, or the https URL in AZURE_AUTHORITY_HOST (sovereign clouds). */
export function entraAuthority(env: Readonly<NodeJS.ProcessEnv>): string {
  const configured = env.AZURE_AUTHORITY_HOST?.trim();
  const url = new URL(configured || DEFAULT_AUTHORITY);
  if (url.protocol !== "https:") throw new Error("AZURE_AUTHORITY_HOST must be an https URL.");
  return url.origin;
}

/** The v2.0 token endpoint of one tenant under the configured authority. */
export function entraTokenUrl(env: Readonly<NodeJS.ProcessEnv>, tenantId: string): URL {
  return new URL(`${entraAuthority(env)}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`);
}

function localEndpoint(raw: string, name: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${name} must be an http or https URL.`);
  return url;
}

/** An app registration's client secret (the client-credentials grant), given explicitly instead of read from the identity variables. */
export interface AzureClientSecret { tenantId: string; clientId: string; clientSecret: string }

export interface AzureEntraOptions {
  env?: Readonly<NodeJS.ProcessEnv>;
  /** Sign in as this app registration with its client secret. Without it the identity of the machine or pod is used. */
  clientSecret?: AzureClientSecret;
  fetchImpl?: typeof fetch;
  /** Runs `az` for the azure-cli source. Tests replace it. */
  azureCli?: AzureCliRunner;
  now?: () => number;
}

export interface AzureEntraTokenProvider {
  getToken(signal?: AbortSignal): Promise<string>;
  /** Drops the cached token, so the next call fetches a new one (after a 401, for example). */
  invalidate(): void;
}

export function createAzureEntraTokenProvider(options: AzureEntraOptions = {}): AzureEntraTokenProvider {
  const env = options.env ?? process.env;
  const doFetch = options.fetchImpl ?? fetch;
  const azureCli = options.azureCli ?? runAzureCli;
  const now = options.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | undefined;
  let inflight: Promise<{ token: string; expiresAt: number }> | undefined;

  async function request(url: URL, init: RequestInit): Promise<TokenResponse> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const res = await doFetch(url, { ...init, redirect: "error", signal: timeout });
    if (!res.ok) throw new Error(`Entra ID token request failed with HTTP ${res.status}. Check the identity's access to the Azure OpenAI resource.`);
    const payload: unknown = await res.json();
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("Entra ID token response was not a JSON object.");
    }
    return payload;
  }

  async function fetchToken(): Promise<{ token: string; expiresAt: number }> {
    const secret = options.clientSecret;
    const source: AzureEntraSource = secret ? "client-secret" : azureEntraSource(env);
    const startedAt = now();
    let body: TokenResponse;
    try {
      if (secret) {
        const form = new URLSearchParams({
          client_id: secret.clientId,
          scope: `${SCOPE_RESOURCE}/.default`,
          client_secret: secret.clientSecret,
          grant_type: "client_credentials",
        });
        const url = entraTokenUrl(env, secret.tenantId);
        body = await request(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form });
      } else if (source === "azure-cli") {
        const args = ["account", "get-access-token", "--resource", SCOPE_RESOURCE, "--output", "json"];
        const tenant = env.AZURE_TENANT_ID?.trim();
        if (tenant) {
          if (!TENANT_ID.test(tenant)) throw new Error("AZURE_TENANT_ID must be a tenant id or domain.");
          args.push("--tenant", tenant);
        }
        let stdout: string;
        try { stdout = await azureCli(args, AbortSignal.timeout(AZURE_CLI_TIMEOUT_MS)); } catch {
          throw new Error("Entra ID token from the Azure CLI failed. Install the Azure CLI and run az login, or unset AZURE_OPENAI_ENTRA_SOURCE.");
        }
        body = azureCliBody(stdout);
      } else if (source === "workload-identity") {
        const assertion = readFileSync(env.AZURE_FEDERATED_TOKEN_FILE as string, "utf8").trim();
        const form = new URLSearchParams({
          client_id: env.AZURE_CLIENT_ID as string,
          scope: `${SCOPE_RESOURCE}/.default`,
          client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
          client_assertion: assertion,
          grant_type: "client_credentials",
        });
        const url = entraTokenUrl(env, env.AZURE_TENANT_ID as string);
        body = await request(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form });
      } else if (source === "managed-identity-endpoint") {
        const url = localEndpoint(env.IDENTITY_ENDPOINT as string, "IDENTITY_ENDPOINT");
        url.searchParams.set("api-version", "2019-08-01");
        url.searchParams.set("resource", SCOPE_RESOURCE);
        if (env.AZURE_CLIENT_ID) url.searchParams.set("client_id", env.AZURE_CLIENT_ID);
        body = await request(url, { method: "GET", headers: { "X-IDENTITY-HEADER": env.IDENTITY_HEADER as string } });
      } else {
        const url = new URL(IMDS_URL);
        url.searchParams.set("api-version", "2018-02-01");
        url.searchParams.set("resource", SCOPE_RESOURCE);
        if (env.AZURE_CLIENT_ID) url.searchParams.set("client_id", env.AZURE_CLIENT_ID);
        body = await request(url, { method: "GET", headers: { Metadata: "true" } });
      }
    } catch (error) {
      if (error instanceof Error && /^(?:Entra ID|AZURE_|IDENTITY_)/.test(error.message)) throw error;
      throw new Error(`Entra ID token request via ${source} failed. Check the identity setup for Azure OpenAI.`);
    }
    if (typeof body.access_token !== "string" || body.access_token.length === 0) {
      throw new Error("Entra ID token response had no access token.");
    }
    if (/[^!-~]/.test(body.access_token)) throw new Error("Entra ID token response contained an invalid access token.");
    const expiresAt = expiryOf(body, startedAt);
    if (expiresAt <= now()) throw new Error("Entra ID token response contained an expired access token.");
    return { token: body.access_token, expiresAt };
  }

  return {
    async getToken(signal) {
      signal?.throwIfAborted();
      if (cached && cached.expiresAt - EXPIRY_SKEW_MS > now()) return cached.token;
      // The transport deadline owns the shared refresh. Each waiter can cancel independently.
      const refresh = inflight ??= fetchToken().then(
        (value) => { cached = value; inflight = undefined; return value; },
        (error) => { inflight = undefined; throw error; },
      );
      if (!signal) return (await refresh).token;
      return new Promise<string>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        refresh.then(value => resolve(value.token), reject)
          .finally(() => signal.removeEventListener("abort", abort));
      });
    },
    invalidate() { cached = undefined; },
  };
}
