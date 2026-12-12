/**
 * Builds the requests of an `http` target: the URL (base from `urlEnv`, then `path` and `queryParams` with the attack text
 * percent-encoded), the env-sourced headers, and the body in its `bodyFormat` (JSON text, a urlencoded form, or multipart with the
 * attack text optionally as a file part). Shared by the single-turn sender (redteam-targets.ts) and the multi-turn transport
 * (redteam-conversation.ts). Multipart uses the runtime's own FormData and Blob; nothing new is bundled. The target's `auth` adds its
 * header or query parameter here; an OAuth2 token is set per request by `fetch` (redteam-targets-auth.ts). The target's `tls` and
 * `signature` are applied by `fetch` as well (redteam-targets-tls.ts).
 */
import { fillRequestUrl, formFields, type HttpTarget } from "@0/engine";
import { checkedUrl, requireEnv } from "./redteam-targets.js";
import { UsageError } from "./output.js";
import { withHeaders } from "./redteam-request-transform.js";
import { authorizedFetch, targetAuth, withAuthQuery } from "./redteam-targets-auth.js";
import { targetTransport } from "./redteam-targets-tls.js";

export interface HttpRequest { url: string; method: string; headers: Record<string, string>; body?: string | URLSearchParams | FormData }
export interface HttpRequestBuilder {
  /** Where requests go, for notices. */
  host: string;
  /** Every secret value (header values, auth credentials and the URL) for scrubbing error text. */
  secrets: string[];
  /** The fetch to send with: the one given with the target's TLS options and signature, and with OAuth2 the bearer token and one retry after a 401. */
  fetch: typeof fetch;
  /**
   * One request. `prompt` fills the URL and the file part; `body` is the filled bodyTemplate (JSON text), undefined when the target has
   * none. Returns an error message instead when the attack text cannot be placed (a path escape or a body that is not a form object).
   */
  build(prompt: string, body: string | undefined, extraHeaders?: Record<string, string>): HttpRequest | { error: string };
}

/** Reads the URL and header variables the target names, and its tls and signature files (relative to `baseDir`). Throws a UsageError for anything unset or unsafe. */
export function httpRequestBuilder(target: HttpTarget, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch, baseDir: string = process.cwd()): HttpRequestBuilder {
  const auth = targetAuth(target, env, fetchImpl);
  const transport = targetTransport(target, env, baseDir, fetchImpl);
  const base = withAuthQuery(checkedUrl(requireEnv(env, target.urlEnv, target.name, "the URL of the endpoint"), target.name, target.urlEnv, true), auth);
  const format = target.bodyFormat ?? "json";
  const headers: Record<string, string> = { accept: "application/json" };
  if (target.method !== "GET" && format === "json") headers["content-type"] = "application/json";
  if (target.method !== "GET" && format === "form") headers["content-type"] = "application/x-www-form-urlencoded";
  const secrets: string[] = [];
  for (const [header, envName] of Object.entries(target.headers)) {
    const value = requireEnv(env, envName, target.name, `the value of the ${header} header`);
    if (/[\r\n]/.test(value)) throw new UsageError(`targets: ${target.name}: ${envName} must not contain a line break.`);
    // multipart: fetch writes the content type with its boundary, so a configured one would break the body.
    if (format === "multipart" && header.toLowerCase() === "content-type") throw new UsageError(`targets: ${target.name}: leave out the content-type header with bodyFormat: multipart (the boundary is set for you).`);
    headers[header] = value; secrets.push(value);
  }
  if (auth) { Object.assign(headers, auth.headers); secrets.push(...auth.secrets); }
  secrets.push(...transport.secrets);
  // The URL can hold a key in its query; a filled URL changes around it, so each query value is scrubbed on its own as well.
  secrets.push(base.href, ...[...base.searchParams.values()].filter(value => value.length >= 4));
  return {
    host: base.host, secrets, fetch: auth?.tokens ? authorizedFetch(transport.fetch, auth.tokens) : transport.fetch,
    build(prompt, body, extraHeaders) {
      let url: string;
      try { url = fillRequestUrl(base, target, prompt); } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
      const request: HttpRequest = { url, method: target.method, headers: withHeaders(headers, extraHeaders) };
      if (target.method === "GET") return request;
      if (format === "json") { if (body === undefined) delete request.headers["content-type"]; else request.body = body; return request; }
      let fields: [string, string][];
      try { fields = body === undefined ? [] : formFields(body); } catch { return { error: "bodyTemplate does not give a JSON object of form fields" }; }
      if (format === "form") { request.body = new URLSearchParams(fields); return request; }
      const form = new FormData();
      for (const [name, value] of fields) form.append(name, value);
      const file = target.multipartFile;
      if (file) form.append(file.field, new Blob([prompt], { type: file.contentType }), file.filename);
      request.body = form;
      return request;
    },
  };
}
