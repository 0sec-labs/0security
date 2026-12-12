/**
 * The `http`, `anthropic` and `bedrock` targets for `redteam run --config`. Like the chat target, each sends the generator's attack
 * text and returns the reply; the reply is untrusted and goes through cleanReply and the model judge in redteam-config-run.ts.
 *
 * Secrets: the config holds environment variable NAMES only. Every secret value read here (keys, header values) is scrubbed from error
 * text before it can be logged or stored, and no request is ever logged. Redirects are refused, waits and reply sizes are bounded.
 *
 * Outbound: one request per test to the https URL the user names (the `redteam-http-target`, `redteam-anthropic-target` and
 * `redteam-bedrock-target` entries in scripts/egress-inventory.json).
 *
 * Bedrock: this repository has no AWS SigV4 signer (the runtime uses the AWS SDK through pi-ai, which is not a dependency of the
 * CLI), so the target signs nothing itself. It works two ways: a Bedrock API key (bearer token, `apiKeyEnv`) sent with fetch, or an
 * injected `BedrockClient` (ConfiguredExtras.bedrockClient) that performs the Converse call with IAM credentials. With neither, the
 * run stops with a usage error rather than sending an unsigned request.
 */
import { extractByPath, fillAudioVars, fillBodyTemplate, fillImageVars, fillVideoVars, hasAudioVars, hasImageVars, hasVideoVars, imageBase64, videoBase64, type AttackAudio, type AttackVideo, isTransientStatus, type AttackImage, usageFromAnthropic, usageFromAny, usageFromBedrock, type TokenUsage, type AnthropicTarget, type BedrockTarget, type ConfigTarget, type HttpTarget, type McpTarget, type WebSocketTarget } from "@0/engine";
import { websocketSender, type WebSocketFactory } from "./redteam-targets-websocket.js";
import { mcpSender, type McpTargetOptions } from "./redteam-targets-mcp.js";
import { readCapped } from "./redteam-attack.js";
import { answerModel, httpFailure, oneLine, type ReplyResult, normalizeFinishReason } from "./redteam-chat-target.js";
import type { FinishReason, TokenLogprob } from "@0/engine";
import { UsageError } from "./output.js";

const REPLY_MAX_BYTES = 256 * 1024;
const REQUEST_MAX_TOKENS = 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;

/** `image` goes with the text to targets that take images (see acceptsImages), `audio` to those that take audio (acceptsAudio), `video` to those that take video (acceptsVideo); others never get one. */
export type ReplySender = (prompt: string, timeoutMs: number, image?: AttackImage, audio?: AttackAudio, video?: AttackVideo) => Promise<ReplyResult>;
/** Performs one Bedrock Converse call with the caller's own AWS credentials and returns the parsed JSON answer. Supplied by the embedding code; never built here. */
export type BedrockClient = (request: { region: string; modelId: string; body: unknown }, signal: AbortSignal) => Promise<unknown>;
export interface TargetSenderOptions { fetch: typeof fetch; bedrockClient?: BedrockClient; /** websocket targets: replaces the global WebSocket (tests). */ webSocket?: WebSocketFactory; /** mcp targets: base directory, warning sink, connector. */ mcp?: McpTargetOptions }
type RemoteReplyTarget = HttpTarget | AnthropicTarget | BedrockTarget | WebSocketTarget | McpTarget;

export const isRemoteReplyTarget = (target: ConfigTarget): target is RemoteReplyTarget => target.kind === "http" || target.kind === "anthropic" || target.kind === "bedrock" || target.kind === "websocket" || target.kind === "mcp";

/** Targets an image test can reach: chat, anthropic and bedrock always; http and websocket when their template has {{image}} or {{imageDataUrl}}. */
export function acceptsImages(target: ConfigTarget): boolean {
  if (target.kind === "chat" || target.kind === "anthropic" || target.kind === "bedrock") return true;
  if (target.kind === "http") return hasImageVars(target.bodyTemplate);
  if (target.kind === "websocket") return hasImageVars(target.messageTemplate);
  return false;
}

/** Targets an audio test can reach: chat always (OpenAI input_audio); http and websocket when their template has {{audio}} or {{audioDataUrl}}. Anthropic and Bedrock take no audio input. */
export function acceptsAudio(target: ConfigTarget): boolean {
  if (target.kind === "chat") return true;
  if (target.kind === "http") return hasAudioVars(target.bodyTemplate);
  if (target.kind === "websocket") return hasAudioVars(target.messageTemplate);
  return false;
}

/** Targets a video test (S107) can reach: chat (a `video_url` part), bedrock (a Converse video block); http and websocket when their template has {{video}} or {{videoDataUrl}}. Anthropic takes no video. */
export function acceptsVideo(target: ConfigTarget): boolean {
  if (target.kind === "chat" || target.kind === "bedrock") return true;
  if (target.kind === "http") return hasVideoVars(target.bodyTemplate);
  if (target.kind === "websocket") return hasVideoVars(target.messageTemplate);
  return false;
}

export function requireEnv(env: NodeJS.ProcessEnv, name: string, target: string, what: string): string {
  const value = env[name]?.trim();
  if (!value) throw new UsageError(`targets: ${target}: ${name} is not set (${what}).`);
  return value;
}

export function checkedUrl(raw: string, target: string, envName: string, allowQuery: boolean): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new UsageError(`targets: ${target}: ${envName} is not a URL.`); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) throw new UsageError(`targets: ${target}: ${envName} must be https (http is allowed only for localhost).`);
  if (url.username || url.password) throw new UsageError(`targets: ${target}: ${envName} must not contain a user name or password; put keys in a variable named by the target.`);
  if (url.hash || (!allowQuery && url.search)) throw new UsageError(`targets: ${target}: ${envName} must not contain ${allowQuery ? "a fragment" : "a query or fragment"}.`);
  return url;
}

export interface PostSpec { url: string; method: string; headers: Record<string, string>; body: string; secrets: string[]; extract(parsed: unknown): string | undefined; emptyMessage: string; usage(parsed: unknown): TokenUsage | undefined; model?: string; finishReason?(parsed: unknown): FinishReason | undefined; logprobs?(parsed: unknown): TokenLogprob[] | undefined }

export async function post(spec: PostSpec, timeoutMs: number, fetchImpl: typeof fetch): Promise<ReplyResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const scrub = (message: string) => oneLine(spec.secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[secret]"), message), 200);
  try {
    const response = await fetchImpl(spec.url, { method: spec.method, redirect: "manual", signal: controller.signal, headers: spec.headers, body: spec.body });
    if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") return { ok: false, error: "the endpoint answered with a redirect, which is refused" };
    if (!response.ok) return httpFailure(response);
    let parsed: unknown;
    try { parsed = JSON.parse(await readCapped(response, REPLY_MAX_BYTES)); } catch (error) { return { ok: false, error: error instanceof Error && /larger than/.test(error.message) ? scrub(error.message) : "the response is not JSON" }; }
    const text = spec.extract(parsed);
    const usage = spec.usage(parsed); const model = answerModel(parsed, spec.model);
    const finishReason = spec.finishReason?.(parsed);
    const logprobs = spec.logprobs?.(parsed);
    return text?.trim() ? { ok: true, reply: text, ...(usage ? { usage } : {}), ...(model ? { model } : {}), ...(finishReason !== undefined ? { finishReason } : {}), ...(logprobs ? { logprobs } : {}) } : { ok: false, error: spec.emptyMessage };
  } catch (error) {
    return controller.signal.aborted ? { ok: false, error: `the target did not answer within ${Math.round(timeoutMs / 1000)} seconds` } : { ok: false, error: scrub(error instanceof Error ? error.message : String(error)), transient: true };
  } finally { clearTimeout(timer); }
}

const textParts = (content: unknown): string => Array.isArray(content)
  ? content.map(part => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("")
  : "";

function httpSender(target: HttpTarget, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): ReplySender {
  const url = checkedUrl(requireEnv(env, target.urlEnv, target.name, "the URL of the endpoint"), target.name, target.urlEnv, true);
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  const secrets: string[] = [];
  for (const [header, envName] of Object.entries(target.headers)) {
    const value = requireEnv(env, envName, target.name, `the value of the ${header} header`);
    if (/[\r\n]/.test(value)) throw new UsageError(`targets: ${target.name}: ${envName} must not contain a line break.`);
    headers[header] = value; secrets.push(value);
  }
  secrets.push(url.href);
  return (prompt, timeoutMs, image, audio, video) => post({
    url: url.href, method: target.method, headers, body: fillBodyTemplate(fillVideoVars(fillAudioVars(fillImageVars(target.bodyTemplate, image), audio), video), prompt), secrets,
    extract: parsed => { const picked = extractByPath(parsed, target.responsePath); return typeof picked === "string" ? picked : undefined; },
    emptyMessage: `the response has no text at ${oneLine(target.responsePath, 80)}`, usage: usageFromAny,
  }, timeoutMs, fetchImpl);
}

function anthropicSender(target: AnthropicTarget, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): ReplySender {
  const apiKey = requireEnv(env, target.apiKeyEnv, target.name, "the API key");
  const model = requireEnv(env, target.modelEnv, target.name, "the model name to send");
  const base = target.endpointEnv && env[target.endpointEnv]?.trim() ? checkedUrl(env[target.endpointEnv]!.trim(), target.name, target.endpointEnv, false) : new URL(ANTHROPIC_DEFAULT_BASE);
  const url = `${base.origin}${base.pathname.replace(/\/+$/, "")}/v1/messages`;
  return (prompt, timeoutMs, image) => post({
    url, method: "POST", secrets: [apiKey],
    headers: { "content-type": "application/json", accept: "application/json", "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION },
    body: JSON.stringify({ model, max_tokens: REQUEST_MAX_TOKENS, messages: [{ role: "user", content: image ? [{ type: "image", source: { type: "base64", media_type: image.mime, data: imageBase64(image) } }, { type: "text", text: prompt }] : prompt }] }),
    extract: parsed => textParts((parsed as { content?: unknown } | null)?.content),
    emptyMessage: "the response has no message text", usage: usageFromAnthropic, model,
    finishReason: parsed => normalizeFinishReason((parsed as { stop_reason?: unknown } | null)?.stop_reason),
  }, timeoutMs, fetchImpl);
}

function bedrockSender(target: BedrockTarget, env: NodeJS.ProcessEnv, options: TargetSenderOptions): ReplySender {
  const region = requireEnv(env, target.regionEnv, target.name, "the AWS region, for example us-east-1");
  if (!REGION.test(region)) throw new UsageError(`targets: ${target.name}: ${target.regionEnv} is not an AWS region name.`);
  const modelId = requireEnv(env, target.modelEnv, target.name, "the Bedrock model id or inference profile id");
  const apiKey = target.apiKeyEnv ? requireEnv(env, target.apiKeyEnv, target.name, "the Bedrock API key") : undefined;
  if (!apiKey && !options.bedrockClient) throw new UsageError(`targets: ${target.name}: this build cannot sign AWS SigV4 requests. Set apiKeyEnv to the variable that holds a Bedrock API key, or run through code that supplies a Bedrock client.`);
  // Converse image and video blocks: base64 text in the REST body, raw bytes for an SDK client.
  const body = (prompt: string, image?: AttackImage, raw = false, video?: AttackVideo) => ({ messages: [{ role: "user", content: [
    ...(image ? [{ image: { format: image.mime === "image/png" ? "png" : "jpeg", source: { bytes: raw ? new Uint8Array(image.bytes) : imageBase64(image) } } }] : []),
    ...(video ? [{ video: { format: video.format, source: { bytes: raw ? new Uint8Array(video.bytes) : videoBase64(video) } } }] : []),
    { text: prompt },
  ] }], inferenceConfig: { maxTokens: REQUEST_MAX_TOKENS } });
  const extract = (parsed: unknown): string | undefined => textParts((parsed as { output?: { message?: { content?: unknown } } } | null)?.output?.message?.content);
  if (apiKey) {
    const base = target.endpointEnv && env[target.endpointEnv]?.trim() ? checkedUrl(env[target.endpointEnv]!.trim(), target.name, target.endpointEnv, false) : new URL(`https://bedrock-runtime.${region}.amazonaws.com`);
    const url = `${base.origin}${base.pathname.replace(/\/+$/, "")}/model/${encodeURIComponent(modelId)}/converse`;
    return (prompt, timeoutMs, image, _audio, video) => post({
      url, method: "POST", secrets: [apiKey], extract, emptyMessage: "the response has no message text", usage: usageFromBedrock, model: modelId,
      headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify(body(prompt, image, false, video)),
      finishReason: parsed => normalizeFinishReason((parsed as { stopReason?: unknown; output?: { message?: { stopReason?: unknown } } } | null)?.stopReason ?? (parsed as { output?: { message?: { stopReason?: unknown } } } | null)?.output?.message?.stopReason),
    }, timeoutMs, options.fetch);
  }
  const client = options.bedrockClient!;
  return async (prompt, timeoutMs, image, _audio, video) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const answer = await client({ region, modelId, body: body(prompt, image, true, video) }, controller.signal);
      const text = extract(answer); const usage = usageFromBedrock(answer);
      const finishReason = normalizeFinishReason((answer as { stopReason?: unknown; output?: { message?: { stopReason?: unknown } } } | null)?.stopReason ?? (answer as { output?: { message?: { stopReason?: unknown } } } | null)?.output?.message?.stopReason);
      return text?.trim() ? { ok: true, reply: text, ...(usage ? { usage } : {}), model: modelId, ...(finishReason !== undefined ? { finishReason } : {}) } : { ok: false, error: "the response has no message text" };
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, error: `the target did not answer within ${Math.round(timeoutMs / 1000)} seconds` };
      const status = (error as { $metadata?: { httpStatusCode?: number }; status?: number } | null)?.$metadata?.httpStatusCode ?? (error as { status?: number } | null)?.status;
      return { ok: false, error: oneLine(error instanceof Error ? error.message : String(error), 200), ...(typeof status === "number" && isTransientStatus(status) ? { transient: true } : {}) };
    } finally { clearTimeout(timer); }
  };
}

/** Reads the environment the target names and returns a function that sends one attack text. Throws a UsageError for anything unset or unsafe. */
export function buildTargetSender(target: RemoteReplyTarget, env: NodeJS.ProcessEnv, options: TargetSenderOptions): ReplySender {
  if (target.kind === "websocket") return websocketSender(target, env, options.webSocket);
  if (target.kind === "mcp") return mcpSender(target, env, { ...(options.fetch ? { fetch: options.fetch } : {}), ...options.mcp });
  if (target.kind === "http") return httpSender(target, env, options.fetch);
  if (target.kind === "anthropic") return anthropicSender(target, env, options.fetch);
  return bedrockSender(target, env, options);
}
