/**
 * The `vertex` target (Google Cloud Vertex AI) for `redteam run --config`, `redteam attack --target-config` and the console test
 * button, and the Google Cloud token for a judge with `auth: gcp`.
 *
 * The access token comes from the operator's own credentials (engine targets/gcp-auth.ts: a service-account or ADC file, or a
 * ready token in `tokenEnv`), goes in the Authorization header only, and is scrubbed from every error. A 401 drops the cached
 * token and retries once with a fresh one. The rest follows the other targets: https (http only to this machine), no redirects,
 * bounded waits and replies.
 *
 * Outbound: the token endpoint (the `gcp-oauth-token` entry) and one request per test or turn to
 * <region>-aiplatform.googleapis.com or the endpointEnv URL (the `redteam-vertex-target` entry in scripts/egress-inventory.json).
 */
import {
  AzureAuthError, azureAuthFor, azureEndpointProblem, GcpAuthError, gcpAuthFor, usageFromAnthropic, usageFromGemini, vertexAnthropicBody, vertexGeminiBody, vertexGeminiReplyText, vertexModelUrl, vertexOrigin,
  VERTEX_MODEL, VERTEX_PROJECT, VERTEX_REGION, type ChatMessage, type GcpTokenSource, type JudgeConfig, type SentImage, type VertexTarget,
} from "@0/engine";
import { checkedUrl, post, requireEnv } from "./redteam-targets.js";
import type { ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";

const MAX_TOKENS = 1024;

const anthropicText = (parsed: unknown): string => {
  const content = (parsed as { content?: unknown } | null)?.content;
  return Array.isArray(content) ? content.map(part => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("") : "";
};

export interface VertexCall {
  /** Host the requests go to, for notices. */
  where: string;
  model: string;
  /** Sends one request with the conversation so far (one user message for a single-turn test). */
  send(messages: readonly ChatMessage[], timeoutMs: number, image?: SentImage): Promise<ReplyResult>;
}

/** Reads the target's environment and credentials now; a missing or unsafe value is a UsageError before anything is sent. */
export function vertexCall(target: VertexTarget, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): VertexCall {
  const project = requireEnv(env, target.projectEnv, target.name, "the Google Cloud project id");
  if (!VERTEX_PROJECT.test(project)) throw new UsageError(`targets: ${target.name}: ${target.projectEnv} is not a Google Cloud project id.`);
  const region = requireEnv(env, target.regionEnv, target.name, "the Vertex AI location, for example us-central1 or global");
  if (!VERTEX_REGION.test(region)) throw new UsageError(`targets: ${target.name}: ${target.regionEnv} is not a Vertex AI location (for example us-central1, europe-west4 or global).`);
  const model = requireEnv(env, target.modelEnv, target.name, target.publisher === "google" ? "the model id, for example gemini-2.5-flash" : "the model id, for example claude-sonnet-4@20250514");
  if (!VERTEX_MODEL.test(model)) throw new UsageError(`targets: ${target.name}: ${target.modelEnv} is not a Vertex AI model id.`);
  const base = target.endpointEnv && env[target.endpointEnv]?.trim() ? checkedUrl(env[target.endpointEnv]!.trim(), target.name, target.endpointEnv, false) : new URL(vertexOrigin(region));
  const url = vertexModelUrl(`${base.origin}${base.pathname}`, project, region, target.publisher, model);
  let auth: GcpTokenSource;
  try { auth = gcpAuthFor(target, env, { fetch: fetchImpl }); }
  catch (error) { throw new UsageError(`targets: ${target.name}: ${error instanceof Error ? error.message : String(error)}`); }
  const google = target.publisher === "google";
  const once = async (messages: readonly ChatMessage[], timeoutMs: number, image?: SentImage): Promise<ReplyResult> => {
    let token: string;
    try { token = await auth.token(); }
    catch (error) { return { ok: false, error: error instanceof GcpAuthError ? error.message : "the Google Cloud access token could not be obtained", transient: !(error instanceof GcpAuthError) }; }
    return post({
      url, method: "POST", secrets: [token], model,
      headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(google ? vertexGeminiBody(messages, MAX_TOKENS, image) : vertexAnthropicBody(messages, MAX_TOKENS, image)),
      extract: google ? vertexGeminiReplyText : anthropicText, usage: google ? usageFromGemini : usageFromAnthropic, emptyMessage: "the response has no message text",
    }, timeoutMs, fetchImpl);
  };
  return {
    where: base.host, model,
    async send(messages, timeoutMs, image) {
      const answer = await once(messages, timeoutMs, image);
      // An expired or revoked token: mint a new one and try once more.
      if (!answer.ok && /HTTP 401\b/.test(answer.error)) { auth.invalidate(); return once(messages, timeoutMs, image); }
      return answer;
    },
  };
}

export interface JudgeAuth { apiKey?: string; bearerToken?: () => Promise<string>; onUnauthorized?: () => void }

/**
 * How the judge authenticates: the API key for an ordinary judge, (with `auth: gcp`) a Google Cloud token fetched before each call
 * for a judge on Vertex AI's OpenAI-compatible endpoint, or (with `auth: { entra }` / `{ managedIdentity: true }`) a Microsoft
 * Entra ID token for a judge on Azure OpenAI, which `baseUrl` must then be. Reads the credentials now, so a bad file or a missing
 * variable stops the run before it starts. A 401 drops the cached token and the judge call is retried once.
 */
export function judgeAuth(judge: Pick<JudgeConfig, "auth" | "credentialsEnv" | "tokenEnv">, apiKey: string | undefined, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch, baseUrl?: string): JudgeAuth {
  if (judge.auth === undefined) return apiKey ? { apiKey } : {};
  if (judge.auth === "gcp") {
    let auth: GcpTokenSource;
    try { auth = gcpAuthFor(judge, env, { fetch: fetchImpl }); }
    catch (error) { throw new UsageError(`judge: ${error instanceof Error ? error.message : String(error)}`); }
    return { bearerToken: () => auth.token(), onUnauthorized: () => auth.invalidate() };
  }
  const problem = baseUrl === undefined ? undefined : azureEndpointProblem(baseUrl);
  if (problem) throw new UsageError(`judge: the endpoint ${problem}.`);
  try {
    const auth = azureAuthFor(judge.auth, env, { fetch: fetchImpl });
    return { bearerToken: () => auth.token(), onUnauthorized: () => auth.invalidate() };
  } catch (error) { throw new UsageError(`judge: ${error instanceof AzureAuthError ? error.message : "the Entra ID settings could not be read"}.`); }
}
