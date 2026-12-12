/**
 * Opt-in SharePoint dataset source: `sharepoint://<tenant>.sharepoint.com/sites/<site>/<library>/<path/to/file.csv>` names one file in
 * SharePoint Online. It is a remote dataset, so it goes through the same gate and rules as an https:// one (dataset-remote.ts:
 * `evals.datasets.allowRemote: true`, size and time caps, optional sha256 pin, disk cache); this file only turns the name into the
 * SharePoint REST URL of the file's bytes and gets an Entra ID app-only token for that one SharePoint host.
 *
 * Credentials come from the environment, in this order:
 *  1. `SHAREPOINT_ACCESS_TOKEN`: a token you already have (for example from `az account get-access-token --resource https://<tenant>.sharepoint.com`).
 *  2. `SHAREPOINT_TENANT_ID`, `SHAREPOINT_CLIENT_ID`, `SHAREPOINT_CERT_PATH`: an app registration with a certificate (a PEM file holding the
 *     private key and the certificate). SharePoint refuses app-only tokens made with a client secret, so there is no secret option.
 *  3. Workload identity (`AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`), the same variables Azure OpenAI's Entra sign-in reads.
 * The token request goes to login.microsoftonline.com (or AZURE_AUTHORITY_HOST) and the token is sent only to the SharePoint host the
 * source names, never to a redirect target on another host. Tokens live in memory; errors never include response bodies or key material.
 */
import { createHash, createPrivateKey, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatasetError } from "../history/dataset.js";
import { entraTokenUrl } from "../../runtime/providers/azure-entra.js";

const fail = (message: string): never => { throw new DatasetError(message); };
const SHAREPOINT_SUFFIXES = [".sharepoint.com", ".sharepoint.us", ".sharepoint-mil.us", ".sharepoint.cn"];
const TOKEN_TIMEOUT_MS = 15_000;
const PEM_LIMIT = 64 * 1024;

export const isSharePointDataset = (source: string): boolean => /^sharepoint:\/\//i.test(source);

export interface SharePointFile {
  /** The SharePoint host, for example contoso.sharepoint.com. The token is scoped to it and sent only to it. */
  host: string;
  /** The REST URL that returns the file's bytes. */
  url: string;
  /** The file's server-relative path, decoded, for notes. */
  path: string;
}

/** sharepoint://host/sites/site/Shared%20Documents/evals.csv -> the GetFileByServerRelativeUrl REST URL of that file. */
export function sharePointFile(source: string): SharePointFile {
  const m = /^sharepoint:\/\/([A-Za-z0-9.-]+)(\/[^?#]+)$/i.exec(source);
  if (!m) return fail("dataset: use sharepoint://<tenant>.sharepoint.com/sites/<site>/<library>/<path/to/file>");
  const host = m[1]!.toLowerCase();
  if (!SHAREPOINT_SUFFIXES.some(suffix => host.endsWith(suffix) && host.length > suffix.length)) return fail(`dataset: a sharepoint:// source must name a SharePoint Online host (${SHAREPOINT_SUFFIXES.map(s => `*${s}`).join(", ")})`);
  let parts: string[];
  try { parts = m[2]!.slice(1).split("/").map(part => decodeURIComponent(part)); } catch { return fail("dataset: the sharepoint:// path is not valid percent-encoding"); }
  // eslint-disable-next-line no-control-regex
  if (parts.some(part => part === "" || part === "." || part === ".." || /[\u0000-\u001f\u007f\\]/.test(part))) return fail("dataset: the sharepoint:// path must not contain empty, '.' or '..' segments or control characters");
  const path = `/${parts.join("/")}`;
  // An OData string literal doubles its single quotes; each segment is percent-encoded so the literal stays one path.
  const literal = `/${parts.map(part => encodeURIComponent(part).replace(/'/g, "''")).join("/")}`;
  return { host, path, url: `https://${host}/_api/web/GetFileByServerRelativeUrl('${literal}')/$value` };
}

export type SharePointCredentialSource = "access-token" | "certificate" | "workload-identity";

export function sharePointCredentialSource(env: Readonly<NodeJS.ProcessEnv>): SharePointCredentialSource | undefined {
  if (env.SHAREPOINT_ACCESS_TOKEN?.trim()) return "access-token";
  if (env.SHAREPOINT_TENANT_ID?.trim() && env.SHAREPOINT_CLIENT_ID?.trim() && env.SHAREPOINT_CERT_PATH?.trim()) return "certificate";
  if (env.AZURE_FEDERATED_TOKEN_FILE?.trim() && env.AZURE_CLIENT_ID?.trim() && env.AZURE_TENANT_ID?.trim()) return "workload-identity";
  return undefined;
}

const b64url = (data: Buffer | string): string => Buffer.from(data).toString("base64url");

/** A client assertion JWT (RS256) signed with the certificate's private key, with the certificate's SHA-1 thumbprint as `x5t`. */
export function certificateAssertion(pem: string, clientId: string, audience: string, nowMs: number): string {
  const certificate = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(pem);
  if (!certificate) return fail("dataset: SHAREPOINT_CERT_PATH must be a PEM file holding both the private key and the certificate");
  const der = Buffer.from(certificate[1]!.replace(/\s+/g, ""), "base64");
  let key: ReturnType<typeof createPrivateKey>;
  try { key = createPrivateKey(pem); } catch { return fail("dataset: SHAREPOINT_CERT_PATH has no readable unencrypted private key"); }
  const now = Math.floor(nowMs / 1000);
  const header = { alg: "RS256", typ: "JWT", x5t: b64url(createHash("sha1").update(der).digest()) };
  const claims = { aud: audience, iss: clientId, sub: clientId, jti: randomUUID(), nbf: now - 60, iat: now, exp: now + 600 };
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  return `${unsigned}.${b64url(sign("RSA-SHA256", Buffer.from(unsigned), key))}`;
}

export interface SharePointTokenOptions {
  env: Readonly<NodeJS.ProcessEnv>;
  fetch?: typeof fetch;
  readFile?: (path: string) => string;
  now?: () => number;
}
/** Returns a bearer token for one SharePoint host. Asked only when a sharepoint:// file is actually fetched (not on a pinned cache hit). */
export type SharePointTokenFn = (host: string) => Promise<string>;

/** Builds the token function. Each host's token is cached in memory until five minutes before it expires. */
export function createSharePointTokenProvider(options: SharePointTokenOptions): SharePointTokenFn {
  const env = options.env;
  const doFetch = options.fetch ?? fetch;
  const read = options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const now = options.now ?? Date.now;
  const cache = new Map<string, { token: string; expiresAt: number }>();
  return async (host: string): Promise<string> => {
    const source = sharePointCredentialSource(env);
    if (!source) return fail("dataset: a sharepoint:// dataset needs credentials: set SHAREPOINT_ACCESS_TOKEN, or SHAREPOINT_TENANT_ID, SHAREPOINT_CLIENT_ID and SHAREPOINT_CERT_PATH, or workload identity (AZURE_FEDERATED_TOKEN_FILE, AZURE_CLIENT_ID, AZURE_TENANT_ID)");
    if (source === "access-token") return env.SHAREPOINT_ACCESS_TOKEN!.trim();
    const hit = cache.get(host);
    if (hit && hit.expiresAt - 5 * 60_000 > now()) return hit.token;
    const tenant = (source === "certificate" ? env.SHAREPOINT_TENANT_ID : env.AZURE_TENANT_ID)!.trim();
    const clientId = (source === "certificate" ? env.SHAREPOINT_CLIENT_ID : env.AZURE_CLIENT_ID)!.trim();
    let tokenUrl: URL;
    try { tokenUrl = entraTokenUrl(env, tenant); } catch { return fail("dataset: AZURE_AUTHORITY_HOST must be an https URL"); }
    let assertion: string;
    try {
      const file = (source === "certificate" ? env.SHAREPOINT_CERT_PATH : env.AZURE_FEDERATED_TOKEN_FILE)!.trim();
      const text = read(file);
      if (text.length > PEM_LIMIT) return fail(`dataset: ${source === "certificate" ? "SHAREPOINT_CERT_PATH" : "AZURE_FEDERATED_TOKEN_FILE"} is larger than ${PEM_LIMIT} bytes`);
      assertion = source === "certificate" ? certificateAssertion(text, clientId, tokenUrl.toString(), now()) : text.trim();
    } catch (error) {
      if (error instanceof DatasetError) throw error;
      return fail(`dataset: cannot read ${source === "certificate" ? "SHAREPOINT_CERT_PATH" : "AZURE_FEDERATED_TOKEN_FILE"}`);
    }
    const form = new URLSearchParams({ client_id: clientId, scope: `https://${host}/.default`, client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: assertion, grant_type: "client_credentials" });
    let body: { access_token?: unknown; expires_in?: unknown };
    try {
      const response = await doFetch(tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form, redirect: "error", signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS) });
      if (!response.ok) return fail(`dataset: the Entra ID token request for ${host} failed with HTTP ${response.status}; check the app registration's SharePoint permission (Sites.Selected or Sites.Read.All) and admin consent`);
      body = await response.json() as typeof body;
    } catch (error) {
      if (error instanceof DatasetError) throw error;
      return fail(`dataset: the Entra ID token request for ${host} failed (network error or timeout)`);
    }
    if (typeof body.access_token !== "string" || !body.access_token) return fail("dataset: the Entra ID token response had no access token");
    const seconds = Number(body.expires_in);
    cache.set(host, { token: body.access_token, expiresAt: now() + (Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 30 * 60_000) });
    return body.access_token;
  };
}
