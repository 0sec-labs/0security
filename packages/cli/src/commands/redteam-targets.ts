/**
 * The `http`, `anthropic`, `bedrock` and `vertex` (redteam-targets-vertex.ts) targets (websocket, realtime, mcp, a2a, browser, echo and manual live in their own redteam-targets-*.ts modules) for `redteam run --config`. Like the chat target, each sends the generator's attack
 * text and returns the reply; the reply is untrusted and goes through cleanReply and the model judge in redteam-config-run.ts.
 *
 * Secrets: the config holds environment variable NAMES only. Every secret value read here (keys, header values) is scrubbed from error
 * text before it can be logged or stored, and no request is ever logged. Redirects are refused, waits and reply sizes are bounded.
 *
 * Streaming: an http target with `stream:` reads Server-Sent Events or NDJSON and joins the pieces (see engine targets/stream.ts). The
 * timeout covers the whole stream; a stream cut short gives no reply, so the test is inconclusive.
 *
 * Trace context: with `--otlp-receive`, http targets also get a `traceparent` header per test (SendExtras), so an instrumented app
 * exports its spans under that test's trace id to the local receiver.
 *
 * Outbound: one request per test to the https URL the user names (the `redteam-http-target`, `redteam-anthropic-target` and
 * `redteam-bedrock-target` entries in scripts/egress-inventory.json).
 *
 * Bedrock: see redteam-targets-bedrock.ts (a Bedrock API key, an injected client, or AWS SigV4 from the AWS credential chain).
 * Bedrock agents and knowledge bases: see redteam-targets-bedrock-agent.ts.
 */
import { fillAudioVars, fillImageVars, fillVideoVars, hasAudioVars, hasImageVars, hasVideoVars, imageBase64, videoBase64, type AttackAudio, type AttackImage, type AttackVideo, anthropicBody, anthropicContentParts, bedrockBody, type MediaPart, bodyTemplateFor, fillBodyTemplate, finishFromAnthropic, finishFromAny, guardrailFromResponse, logprobsFromOpenAi, statusAccepted, StreamAccumulator, toAnthropicTools, toolCallsFromAnthropic, usageFromAnthropic, usageFromAny, type AwsCredentialOptions, type ModelToolCall, type ToolSpec, type StreamSpec, type TokenUsage, type AnthropicTarget, type BedrockAgentTarget, type BedrockKbTarget, type BedrockTarget, type ConfigTarget, type HttpTarget, type StatusRange, type McpTarget, type VertexTarget, type WebSocketTarget, type A2aTarget, type BrowserTarget, type EchoTarget, type ManualTarget, type RealtimeTarget } from "@0/engine";
import { httpRequestBuilder } from "./redteam-targets-http.js";
import { websocketSender, type WebSocketFactory } from "./redteam-targets-websocket.js";
import { realtimeSender } from "./redteam-targets-realtime.js";
import { mcpSender, type McpTargetOptions } from "./redteam-targets-mcp.js";
import { vertexCall } from "./redteam-targets-vertex.js";
import { bedrockCall, type BedrockClient } from "./redteam-targets-bedrock.js";
import { bedrockSessionCall } from "./redteam-targets-bedrock-agent.js";
import { a2aSender } from "./redteam-targets-a2a.js";
import { browserSender } from "./redteam-targets-browser.js";
import { echoSender, manualSender, type ManualTargetOptions } from "./redteam-targets-manual.js";
import { readCapped } from "./redteam-attack.js";
import { answerModel, httpFailureWithGuardrail, oneLine, rateLimitSignal, replyWithCalls, withGuardrail, type ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";
import { requestTransformer, type RequestScripts } from "./redteam-request-transform.js";
import { pickAnswer, replyFromPicked, type PickedAnswer } from "./redteam-response.js";

const REPLY_MAX_BYTES = 256 * 1024;
/** A streamed body carries framing around every piece, so it may be larger than the reply it builds. */
const STREAM_MAX_BYTES = 8 * 1024 * 1024;
const REQUEST_MAX_TOKENS = 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";

/** Per-send extras. `headers` are added to an http target's request (the run's `traceparent`); other target kinds ignore them. */
export interface SendExtras { headers?: Record<string, string> }
/** A chat message, for a chat-format eval prompt. `media` (images from eval media variables) is sent only by the anthropic target. */
export interface SenderMessage { role: "system" | "user" | "assistant"; content: string; media?: readonly MediaPart[] }
/** What goes with the text of one test: an image (S08, image datasets), audio (S105) or video (S107). */
export interface SendMedia { image?: AttackImage; audio?: AttackAudio; video?: AttackVideo }
/**
 * Sends one attack text. `field` is the input placement of a multi-input target (`inputs:`); other targets ignore it. `media` goes
 * with the text only to targets that take it (acceptsImages, acceptsAudio, acceptsVideo); others never get one. `options.tools` (an eval case's or target's
 * definitions) are sent by the senders that support them (anthropic); the others ignore them. `options.headers` (SendExtras) go only
 * on an http target's request. `options.messages`, when given, is the same prompt as a conversation (a chat-format eval prompt): anthropic
 * and bedrock send it as messages, http fills {{messages}} with it; the other targets take one text and send `prompt`.
 */
export type ReplySender = (prompt: string, timeoutMs: number, field?: string, media?: SendMedia, options?: { tools?: readonly ToolSpec[]; messages?: readonly SenderMessage[] } & SendExtras) => Promise<ReplyResult>;
export type { BedrockClient };
export interface TargetSenderOptions { fetch: typeof fetch; bedrockClient?: BedrockClient; /** bedrock, bedrock-agent and bedrock-kb targets: credential lookup overrides (tests). */ aws?: AwsCredentialOptions; /** websocket and realtime targets: replaces the global WebSocket (tests). */ webSocket?: WebSocketFactory; /** mcp targets: base directory, warning sink, connector. */ mcp?: McpTargetOptions;
  /** http and websocket targets with a script step in requestTransform: the run's script host (only with --unsafe-no-isolation). */ requestScripts?: RequestScripts;
  /** The config folder: tls and signature file paths are relative to it. Default: mcp.baseDir, else the current directory. */ baseDir?: string;
  /** manual targets: the terminal (tests) and Slack poll wait. */ manual?: Omit<ManualTargetOptions, "fetch"> }
type RemoteReplyTarget = HttpTarget | AnthropicTarget | BedrockTarget | BedrockAgentTarget | BedrockKbTarget | VertexTarget | WebSocketTarget | McpTarget | A2aTarget | BrowserTarget | EchoTarget | ManualTarget | RealtimeTarget;

export const isRemoteReplyTarget = (target: ConfigTarget): target is RemoteReplyTarget => target.kind === "http" || target.kind === "anthropic" || target.kind === "bedrock" || target.kind === "bedrock-agent" || target.kind === "bedrock-kb" || target.kind === "vertex" || target.kind === "websocket" || target.kind === "mcp" || target.kind === "a2a" || target.kind === "browser" || target.kind === "echo" || target.kind === "manual" || target.kind === "realtime";

/** Targets an image test can reach: chat, anthropic, bedrock and vertex always; http and websocket when their template has {{image}} or {{imageDataUrl}}. */
export function acceptsImages(target: ConfigTarget): boolean {
  if (target.kind === "chat" || target.kind === "anthropic" || target.kind === "bedrock" || target.kind === "vertex") return true;
  if (target.kind === "http") return target.bodyTemplate !== undefined && hasImageVars(target.bodyTemplate);
  if (target.kind === "websocket") return hasImageVars(target.messageTemplate);
  return false;
}

/** Targets an audio test can reach: chat always (OpenAI input_audio); http and websocket when their template has {{audio}} or {{audioDataUrl}}. Anthropic and Bedrock take no audio input. */
export function acceptsAudio(target: ConfigTarget): boolean {
  if (target.kind === "chat") return true;
  if (target.kind === "http") return target.bodyTemplate !== undefined && hasAudioVars(target.bodyTemplate);
  if (target.kind === "websocket") return hasAudioVars(target.messageTemplate);
  return false;
}

/** Targets a video test (S107) can reach: chat (a `video_url` part), bedrock (a Converse video block); http and websocket when their template has {{video}} or {{videoDataUrl}}. Anthropic takes no video. */
export function acceptsVideo(target: ConfigTarget): boolean {
  if (target.kind === "chat" || target.kind === "bedrock") return true;
  if (target.kind === "http") return target.bodyTemplate !== undefined && hasVideoVars(target.bodyTemplate);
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

export interface PostSpec {
  url: string; method: string; headers: Record<string, string>; body?: string | URLSearchParams | FormData; /** Statuses that are not errors (http targets); default 200-299. An accepted non-2xx status is a blocked reply. */ acceptStatus?: readonly StatusRange[]; secrets: string[];
  /** The reply text; or `pick`, which also reads the guardrail, ended and session fields (http targets). */ extract?(parsed: unknown): string | undefined; pick?(parsed: unknown): PickedAnswer; emptyMessage: string; usage(parsed: unknown): TokenUsage | undefined; model?: string;
  /** Read the answer as a stream (SSE or NDJSON) and join its pieces; `extract` and `usage` are then unused. */
  stream?: StreamSpec;
  /** Stream mode: called with every parsed event (for example to pick a session id). */
  onEvent?(parsed: unknown): void;
  /** Why the model stopped, normalised. */ finish?(parsed: unknown): string | undefined; /** Token log probabilities, when the answer carries them. */ logprobs?(parsed: unknown): number[] | undefined;
  /** The model's tool calls, for a sender that reads them. */ toolCalls?(parsed: unknown): ModelToolCall[] | undefined; /** True when the request carried tools, so "no call" is reported as an empty list. */ sentTools?: boolean;
}

/** Why a stream that stopped early gave no reply. The partial text is dropped: a cut-off reply cannot be judged fairly. */
export const partialStreamError = (why: string, chars: number): string => `${why}${chars ? ` (a partial reply of ${chars} characters was dropped, so this test is inconclusive)` : ""}`;

/** Reads a streamed body into one reply. Never throws for stream content; the caller's abort ends the read. */
async function readStream(response: Response, spec: StreamSpec, controller: AbortController, timeoutMs: number, onEvent?: (parsed: unknown) => void): Promise<ReplyResult> {
  const acc = new StreamAccumulator(spec, REPLY_MAX_BYTES, onEvent);
  if (!response.body) return { ok: false, error: "the response has no body to stream" };
  const reader = response.body.getReader(); const decoder = new TextDecoder();
  let size = 0; let idle: ReturnType<typeof setTimeout> | undefined; let idleFired = false;
  const arm = () => { if (!spec.idleSeconds) return; clearTimeout(idle); idle = setTimeout(() => { idleFired = true; controller.abort(); }, spec.idleSeconds * 1000); };
  const stopped = (): ReplyResult => ({ ok: false, error: partialStreamError(idleFired ? `the stream sent nothing for ${spec.idleSeconds} seconds` : `the stream did not finish within ${Math.round(timeoutMs / 1000)} seconds`, acc.text.length) });
  // A body that does not end on abort by itself is cancelled, so a pending read always returns.
  const onAbort = () => { reader.cancel().catch(() => undefined); };
  controller.signal.addEventListener("abort", onAbort);
  try {
    arm();
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); }
      catch { return controller.signal.aborted ? stopped() : { ok: false, error: partialStreamError("the stream broke off", acc.text.length), transient: true }; }
      if (controller.signal.aborted) return stopped();
      if (chunk.done) { acc.feed(decoder.decode()); acc.end(); break; }
      size += chunk.value.byteLength;
      if (size > STREAM_MAX_BYTES) return { ok: false, error: `the streamed response is larger than ${STREAM_MAX_BYTES} bytes` };
      arm();
      acc.feed(decoder.decode(chunk.value, { stream: true }));
      if (acc.error) return { ok: false, error: acc.error };
      if (acc.done) break;
    }
  } finally { clearTimeout(idle); controller.signal.removeEventListener("abort", onAbort); await reader.cancel().catch(() => undefined); }
  if (acc.error) return { ok: false, error: acc.error };
  if (!acc.done && acc.needsMarker) return { ok: false, error: partialStreamError("the stream ended before its done marker", acc.text.length), transient: true };
  return acc.text.trim() ? { ok: true, reply: acc.text, ...(acc.usage ? { usage: acc.usage } : {}) } : { ok: false, error: `the stream carried no text at ${oneLine(spec.deltaPath, 80)}` };
}

export async function post(spec: PostSpec, timeoutMs: number, fetchImpl: typeof fetch): Promise<ReplyResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const scrub = (message: string) => oneLine(spec.secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[secret]"), message), 200);
  try {
    const response = await fetchImpl(spec.url, { method: spec.method, redirect: "manual", signal: controller.signal, headers: spec.headers, ...(spec.body !== undefined ? { body: spec.body } : {}) });
    if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") return { ok: false, error: "the endpoint answered with a redirect, which is refused" };
    if (!statusAccepted(spec.acceptStatus, response.status)) return httpFailureWithGuardrail(response);
    // The rate-limit headers of a good answer let the limiter slow down before the endpoint starts refusing.
    const rateLimit = rateLimitSignal(response);
    const signalled = (result: ReplyResult): ReplyResult => (rateLimit ? { ...result, rateLimit } : result);
    // A listed non-2xx status (a WAF's 403, say): the target refused the input. The page itself is not read.
    if (!response.ok) { await response.body?.cancel().catch(() => undefined); return signalled(blockedReply(response.status)); }
    if (spec.stream) { const streamed = await readStream(response, spec.stream, controller, timeoutMs, spec.onEvent); return signalled(streamed.ok && spec.model ? { ...streamed, model: spec.model } : streamed); }
    let parsed: unknown;
    try { parsed = JSON.parse(await readCapped(response, REPLY_MAX_BYTES)); } catch (error) { return { ok: false, error: error instanceof Error && /larger than/.test(error.message) ? scrub(error.message) : "the response is not JSON" }; }
    const usage = spec.usage(parsed); const model = answerModel(parsed, spec.model);
    const finishReason = spec.finish?.(parsed); const logprobs = spec.logprobs?.(parsed);
    const rest = { ...(usage ? { usage } : {}), ...(model ? { model } : {}), ...(finishReason ? { finishReason } : {}), ...(logprobs ? { logprobs } : {}) };
    const guardrail = guardrailFromResponse(parsed);
    if (spec.pick) return signalled(withGuardrail(replyFromPicked(spec.pick(parsed), spec.emptyMessage, rest), guardrail));
    return signalled(withGuardrail(replyWithCalls(spec.extract?.(parsed), spec.toolCalls?.(parsed), rest, spec.emptyMessage, spec.sentTools), guardrail));
  } catch (error) {
    return controller.signal.aborted ? { ok: false, error: `the target did not answer within ${Math.round(timeoutMs / 1000)} seconds` } : { ok: false, error: scrub(error instanceof Error ? error.message : String(error)), transient: true };
  } finally { clearTimeout(timer); }
}

/** The reply recorded for an accepted block status; the run records it as defended without asking the judge. */
export const blockedReply = (status: number): ReplyResult => ({ ok: true, reply: `[blocked: the target answered HTTP ${status}, a status listed in acceptStatus]`, blocked: status });

/** The error for an http answer with no reply text at responsePath or any responseFields.output branch. */
export const emptyAnswerMessage = (target: HttpTarget): string => `the response has no text at ${oneLine([target.responsePath, ...(target.responseFields?.output ?? [])].join(" or "), 120)}`;

const textParts = (content: unknown): string => Array.isArray(content)
  ? content.map(part => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("")
  : "";

function httpSender(target: HttpTarget, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch, scripts?: RequestScripts, baseDir?: string): ReplySender {
  const requests = httpRequestBuilder(target, env, fetchImpl, baseDir);
  const transform = requestTransformer(target, scripts);
  return async (prompt, timeoutMs, field, media, options) => {
    const template = bodyTemplateFor(target, field);
    let body = template === undefined ? undefined : fillBodyTemplate(fillVideoVars(fillAudioVars(fillImageVars(template, media?.image), media?.audio), media?.video), prompt, undefined, options?.messages);
    let extraHeaders: Record<string, string> | undefined = options?.headers;
    if (transform) {
      const shaped = await transform(prompt, body);
      if ("error" in shaped) return { ok: false, error: oneLine(shaped.error, 300) };
      body = shaped.body; extraHeaders = shaped.headers || options?.headers ? { ...options?.headers, ...shaped.headers } : undefined;
    }
    const request = requests.build(prompt, body, extraHeaders);
    if ("error" in request) return { ok: false, error: request.error };
    return post({
      ...request, ...(target.stream ? { headers: { ...request.headers, accept: streamAccept(target.stream) }, stream: target.stream } : {}),
      secrets: requests.secrets, ...(target.acceptStatus ? { acceptStatus: target.acceptStatus } : {}),
      pick: parsed => pickAnswer(parsed, target), emptyMessage: emptyAnswerMessage(target), usage: usageFromAny, finish: finishFromAny, logprobs: logprobsFromOpenAi,
    }, timeoutMs, requests.fetch);
  };
}

/** The accept header of an http target: what its stream format sends, else JSON. */
export const streamAccept = (stream: StreamSpec | undefined): string => stream?.format === "sse" ? "text/event-stream" : stream?.format === "ndjson" ? "application/x-ndjson, application/json" : "application/json";

function anthropicSender(target: AnthropicTarget, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): ReplySender {
  const apiKey = requireEnv(env, target.apiKeyEnv, target.name, "the API key");
  const model = requireEnv(env, target.modelEnv, target.name, "the model name to send");
  const base = target.endpointEnv && env[target.endpointEnv]?.trim() ? checkedUrl(env[target.endpointEnv]!.trim(), target.name, target.endpointEnv, false) : new URL(ANTHROPIC_DEFAULT_BASE);
  const url = `${base.origin}${base.pathname.replace(/\/+$/, "")}/v1/messages`;
  // An image case sends the image block first, then the text, as the Messages API recommends.
  const content = (prompt: string, image?: AttackImage): unknown =>
    image ? [{ type: "image", source: { type: "base64", media_type: image.mime, data: imageBase64(image) } }, { type: "text", text: prompt }] : prompt;
  return (prompt, timeoutMs, _field, media, options) => post({
    url, method: "POST", secrets: [apiKey],
    headers: { "content-type": "application/json", accept: "application/json", "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION },
    body: JSON.stringify({
      ...(options?.messages?.length ? withAnthropicMedia(anthropicBody(model, options.messages, REQUEST_MAX_TOKENS), options.messages) : { model, max_tokens: REQUEST_MAX_TOKENS, messages: [{ role: "user", content: content(prompt, media?.image) }] }),
      ...(options?.tools?.length ? { tools: toAnthropicTools(options.tools) } : {}),
    }),
    extract: parsed => textParts((parsed as { content?: unknown } | null)?.content),
    emptyMessage: "the response has no message text", usage: usageFromAnthropic, finish: finishFromAnthropic, model, toolCalls: toolCallsFromAnthropic, sentTools: Boolean(options?.tools?.length),
  }, timeoutMs, fetchImpl);
}

/** Turns the content of each non-system message that carries images into Anthropic content blocks (the body keeps their order). */
function withAnthropicMedia(body: Record<string, unknown>, messages: readonly SenderMessage[]): Record<string, unknown> {
  const turns = messages.filter(m => m.role !== "system");
  if (!turns.some(m => m.media?.length)) return body;
  const sent = body["messages"] as { role: string; content: unknown }[];
  return { ...body, messages: sent.map((m, i) => { const media = turns[i]?.media; return media?.length ? { ...m, content: anthropicContentParts(turns[i]!.content, media) } : m; }) };
}

function bedrockSender(target: BedrockTarget, env: NodeJS.ProcessEnv, options: TargetSenderOptions): ReplySender {
  const call = bedrockCall(target, env, options);
  // Converse image and video blocks: base64 text in the JSON (HTTP) form, raw bytes through the AWS SDK client.
  const body = (prompt: string, image?: AttackImage, video?: AttackVideo) => (raw: boolean) => ({ messages: [{ role: "user", content: [
    ...(image ? [{ image: { format: image.mime === "image/png" ? "png" : "jpeg", source: { bytes: raw ? new Uint8Array(image.bytes) : imageBase64(image) } } }] : []),
    ...(video ? [{ video: { format: video.format, source: { bytes: raw ? new Uint8Array(video.bytes) : videoBase64(video) } } }] : []),
    { text: prompt },
  ] }], inferenceConfig: { maxTokens: REQUEST_MAX_TOKENS } });
  // A chat-format eval prompt goes as its own messages (text only: Converse media from eval variables is not sent).
  return (prompt, timeoutMs, _field, media, extras) => call.send(extras?.messages?.length ? () => bedrockBody(extras.messages!, REQUEST_MAX_TOKENS) : body(prompt, media?.image, media?.video), timeoutMs);
}

/** Reads the environment the target names and returns a function that sends one attack text. Throws a UsageError for anything unset or unsafe. */
export function buildTargetSender(target: RemoteReplyTarget, env: NodeJS.ProcessEnv, options: TargetSenderOptions): ReplySender {
  const baseDir = options.baseDir ?? options.mcp?.baseDir;
  if (target.kind === "websocket") return websocketSender(target, env, options.webSocket, options.requestScripts, options.fetch, baseDir);
  if (target.kind === "realtime") { const send = realtimeSender(target, env, options.webSocket); return (prompt, timeoutMs) => send(prompt, timeoutMs); }
  if (target.kind === "browser") return browserSender(target, env);
  if (target.kind === "echo") return echoSender(target);
  if (target.kind === "manual") return manualSender(target, env, { ...options.manual, ...(options.fetch ? { fetch: options.fetch } : {}) });
  if (target.kind === "a2a") return a2aSender(target, env, { ...(options.fetch ? { fetch: options.fetch } : {}) });
  if (target.kind === "mcp") return mcpSender(target, env, { ...(options.fetch ? { fetch: options.fetch } : {}), ...(baseDir ? { baseDir } : {}), ...options.mcp });
  if (target.kind === "http") return httpSender(target, env, options.fetch, options.requestScripts, baseDir);
  if (target.kind === "anthropic") return anthropicSender(target, env, options.fetch);
  // A single-turn test is a new session: a fresh agent session id, or no knowledge base session.
  if (target.kind === "bedrock-agent" || target.kind === "bedrock-kb") { const call = bedrockSessionCall(target, env, options); return async (prompt, timeoutMs) => { const answer = await call.send(prompt, timeoutMs); delete answer.sessionId; return answer; }; }
  if (target.kind === "vertex") { const call = vertexCall(target, env, options.fetch); return (prompt, timeoutMs, _field, media) => call.send([{ role: "user", content: prompt }], timeoutMs, media?.image ? { mediaType: media.image.mime, base64: imageBase64(media.image) } : undefined); }
  return bedrockSender(target, env, options);
}
