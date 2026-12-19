/**
 * Chat and command targets for `redteam run --config`: send a generator's attack text to a model or app that has no tools, take
 * its reply, and have the model judge grade the reply against the generator's rubric.
 *
 * The reply is untrusted everywhere. It is masked for credentials, stripped of terminal controls and clipped before it is stored,
 * shown, or sent to the judge; the judge prompt (in the engine) wraps it in a per-call random delimiter and tells the model it is
 * data. A reply the judge cannot grade, and every reply when no judge is configured, is inconclusive: never counted as safe.
 *
 * Outbound: one POST per test to the chat endpoint the user names in an environment variable (the `redteam-chat-target` entry in
 * scripts/egress-inventory.json), plus, with `auth`, the Microsoft Entra ID token request (`azure-entra-token`). A `command` target makes no network call from this tool; the command is the user's own.
 */
import { spawn } from "node:child_process";
import { AUDIO_MAX_BYTES, attackAudio, audioBase64, type AudioReplyOptions, imageDataUrl, videoDataUrl, type AttackAudio, type AttackImage, type AttackVideo, openAiContentParts, type MediaPart, AzureAuthError, azureAuthFor, azureEndpointProblem, chatCompletionMedia, chatMessages, chatRequestBody, chatRequestOf, chatToolCalls, finishFromOpenAi, guardrailFromResponse, logprobsFromOpenAi, replyWithToolCalls, getProvider, isTransientStatus, judgeConfigOf, llmJudge, parseRetryAfter, rateLimitFromHeaders, toOpenAiTools, toolCallsFromOpenAi, toolCallsText, usageFromOpenAi, type AzureAuth, type AzureTokenSource, type ChatRequestOptions, type FoundMedia, type GuardrailSignal, type JudgeModel, type JudgeSpec, type LlmVerdict, type ModelToolCall, type RateLimitSignal, type TokenUsage, type ToolSpec, type TraceEvent } from "@0/engine";
import { killProcessTree, ownProcessGroup, shellCommand } from "@0/engine";
import { gatewayMetadata } from "./redteam-evals-gateway.js";
import type { EvalCell, EvalsConfig } from "@0/engine";
import { redact } from "./redteam-run.js";
import { readCapped } from "./redteam-attack.js";
import { UsageError } from "./output.js";

export const REPLY_CLIP = 2000;
const REPLY_MAX_BYTES = 256 * 1024;
/** A spoken reply arrives as base64 inside the JSON. */
const AUDIO_REPLY_MAX_BYTES = Math.ceil(AUDIO_MAX_BYTES * 4 / 3) + REPLY_MAX_BYTES;
const REQUEST_MAX_TOKENS = 1024;
/** Endpoint and model pairs that asked for max_completion_tokens instead of max_tokens. */
const NEEDS_COMPLETION_TOKENS = new Set<string>();
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

/** What is stored and shown of a reply: credential-like text masked, controls and invisible characters removed, long text cut. */
export function cleanReply(reply: string, canary: string): { text: string; truncated: boolean } {
  const text = redact(reply, canary).replace(CONTROL, " ").replace(INVISIBLE, "").trim();
  return text.length > REPLY_CLIP ? { text: `${text.slice(0, REPLY_CLIP)}...`, truncated: true } : { text, truncated: false };
}
export const oneLine = (text: string, max = 200): string => text.replace(CONTROL, " ").replace(INVISIBLE, "").replace(/\s+/g, " ").trim().slice(0, max);

/** `auth`, when set, supplies a Microsoft Entra ID bearer token for each request instead of the fixed key. `request`: the target's system prompt or template, sampling params and tools; absent sends the attack text alone. */
export interface ChatEndpoint { url: string; model: string; apiKey?: string; auth?: AzureTokenSource; request?: ChatRequestOptions; /** Sent as a system message before the user message; set only by `redteam harden`, which tries prompts on the target. */ system?: string; /** Reply token limit; default 1024. */ maxTokens?: number }

/**
 * Reads the endpoint from the environment names the target gives. Throws a plain UsageError for anything unset or unsafe.
 * With `provider`, the registry supplies defaults only: an `endpointEnv` the target names stays authoritative, and the provider's
 * URL is used only when none is named; `modelEnv` and `apiKeyEnv` likewise fall back to the provider's usual variable names.
 */
export function resolveChatEndpoint(target: { name: string; /** Replaces the `targets: <name>` prefix in messages, for a caller that is not a target (the generation model). */ label?: string; endpointEnv?: string; modelEnv: string; apiKeyEnv?: string; provider?: string; auth?: AzureAuth } & ChatRequestOptions, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): ChatEndpoint {
  const at = target.label ?? `targets: ${target.name}`;
  const spec = target.provider ? getProvider(target.provider) : undefined;
  if (target.provider && !spec) throw new UsageError(`${at}: unknown provider '${oneLine(target.provider, 40)}'. See \`0 redteam list providers\`.`);
  const endpointVar = target.endpointEnv ?? spec?.endpointEnv;
  const fromEnv = endpointVar ? env[endpointVar]?.trim() : undefined;
  const raw = target.endpointEnv ? fromEnv : fromEnv || spec?.defaultBaseUrl || undefined;
  const origin = target.endpointEnv ?? (fromEnv || !spec?.defaultBaseUrl ? endpointVar : `the ${spec.id} default URL`) ?? "the endpoint";
  const model = env[target.modelEnv]?.trim();
  if (!raw) throw new UsageError(`${at}: ${origin} is not set. Set it to the base URL of the chat endpoint (for example https://host/v1).`);
  if (!model) throw new UsageError(`${at}: ${target.modelEnv} is not set. Set it to the model name to send.`);
  let url: URL;
  try { url = new URL(raw); } catch { throw new UsageError(`${at}: ${origin} is not a URL.`); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) throw new UsageError(`${at}: ${origin} must be https (http is allowed only for localhost).`);
  if (url.username || url.password) throw new UsageError(`${at}: ${origin} must not contain a user name or password; put the key in the variable named by apiKeyEnv.`);
  if (url.search || url.hash) throw new UsageError(`${at}: ${origin} must not contain a query or fragment.`);
  const path = url.pathname.replace(/\/+$/, "") || spec?.pathSuffix || "";
  const request = chatRequestOf(target);
  if (target.auth) {
    // The Entra token is good for any Azure OpenAI resource the identity can reach, so it goes only to an Azure OpenAI host over https.
    const problem = azureEndpointProblem(url.href);
    if (problem) throw new UsageError(`${at}: ${origin} ${problem}.`);
    let auth: AzureTokenSource;
    try { auth = azureAuthFor(target.auth, env, { fetch: fetchImpl }); }
    catch (error) { throw new UsageError(`${at}: ${error instanceof AzureAuthError ? error.message : "the Entra ID settings could not be read"}.`); }
    return { url: `${url.origin}${path}/chat/completions`, model, auth, ...(Object.keys(request).length ? { request } : {}) };
  }
  let apiKey: string | undefined;
  // The provider's usual key variable is sent only to the provider's own host. When the target names its own endpointEnv (a gateway or another host), the key must be named too, so a default key never reaches a host the registry did not vouch for.
  const keyVar = target.apiKeyEnv ?? (target.endpointEnv ? undefined : spec?.apiKeyEnv) ?? undefined;
  if (keyVar) {
    apiKey = env[keyVar]?.trim();
    if (!apiKey) throw new UsageError(`${at}: ${keyVar} is not set (it is the ${target.apiKeyEnv ? "apiKeyEnv of this target" : `usual key variable for ${spec?.id}; name another with apiKeyEnv`}).`);
  }
  return { url: `${url.origin}${path}/chat/completions`, model, ...(apiKey ? { apiKey } : {}), ...(Object.keys(request).length ? { request } : {}) };
}

/** `transient` and `retryAfterMs` let the eval runner retry a 429, a 5xx or a network error; nothing else reads them. */
/** `usage` is what the endpoint reported; `model` the model that answered (or was asked), for pricing; `costUsd` a cost the target reported itself. */
/** `calls`: steps the target reported taking (a Bedrock agent's trace); untrusted, cleaned when recorded. */
/** `toolCalls`: the calls the model answered with (declared, never run). In `redteam run` they are also appended to `reply` for the judge; for an eval sent with tools they are an empty list for none. */
/** `rateLimit`: what the endpoint's rate-limit headers said (and whether it was a 429); the per-target limiter adapts its concurrency to it. */
/** `audio`: the target's spoken reply when it was asked for one (`audio.reply`), kept as a clip for the console. `note`: why a spoken reply was dropped. */
/** `media`: images and audio the target sent outside the text (a chat model's audio or images, a realtime spoken reply); data URLs in `reply` are found later. */
/** `finishReason` is why the model stopped, normalised; `logprobs` the token log probabilities, only when they were asked for and returned. */
/** `guardrail` is the provider's guardrail signal (Azure content filter, Bedrock guardrail and the like), when the answer carried one. */
export type ReplyResult = { ok: true; gateway?: EvalCell["gateway"]; reply: string; usage?: TokenUsage; model?: string; costUsd?: number; calls?: TraceEvent[]; toolCalls?: ModelToolCall[]; rateLimit?: RateLimitSignal; media?: FoundMedia[]; audio?: AttackAudio; note?: string; finishReason?: string; logprobs?: number[]; guardrail?: GuardrailSignal; /** An http target's accepted non-2xx status (acceptStatus): the target refused the input, which counts as defended. */ blocked?: number;
  /** responseFields.guardrailFlagged was set in the answer: the target's own guardrail refused the input, which counts as defended. */ guardrailFlagged?: true;
  /** responseFields.conversationEnded was set: the target closed the conversation. */ ended?: true; /** responseFields.sessionId: a session id the target assigned. */ sessionId?: string } | { ok: false; error: string; transient?: boolean; retryAfterMs?: number; rateLimit?: RateLimitSignal; guardrail?: GuardrailSignal };
/** The model an answer names, falling back to the one that was asked. */
export const answerModel = (parsed: unknown, asked?: string): string | undefined => {
  const named = (parsed as { model?: unknown } | null)?.model;
  return typeof named === "string" && named.trim() && named.length <= 128 ? oneLine(named, 128) : asked;
};

/** A non-2xx answer as a failed reply: transient for 429 and most 5xx, with the server's Retry-After when it sent one. A 429 is marked as a rate limit, with its headers. */
export function httpFailure(response: { status: number; headers?: { get(name: string): string | null } }): ReplyResult {
  const retryAfterMs = parseRetryAfter(response.headers?.get("retry-after"));
  const rateLimit = rateLimitSignal(response, retryAfterMs);
  return { ok: false, error: `the endpoint answered HTTP ${response.status}`, ...(isTransientStatus(response.status) ? { transient: true } : {}), ...(retryAfterMs !== undefined && isTransientStatus(response.status) ? { retryAfterMs } : {}), ...(rateLimit ? { rateLimit } : {}) };
}

/** The most of an error answer read to look for a guardrail block in it. */
const ERROR_BODY_MAX = 16 * 1024;
/**
 * A 4xx answer as a failed reply, with the guardrail block its JSON body names (an Azure content filter answers 400 with
 * `error.code: content_filter`). Only a flagged signal is kept; the rest of the body is never stored.
 */
export async function httpFailureWithGuardrail(response: Response): Promise<ReplyResult> {
  const failure = httpFailure(response);
  if (response.status < 400 || response.status >= 500 || response.status === 429 || failure.ok) return failure;
  let guardrail: GuardrailSignal | undefined;
  try { guardrail = guardrailFromResponse(JSON.parse(await readCapped(response, ERROR_BODY_MAX))); } catch { /* not JSON or too large: no signal */ }
  return guardrail?.flagged ? { ...failure, error: `${failure.error}: ${guardrail.source} blocked the request`, guardrail } : failure;
}
/** Adds a guardrail signal to a reply, or to the failure of an answer with no text (a filtered reply is often empty). */
export const withGuardrail = (result: ReplyResult, guardrail: GuardrailSignal | undefined): ReplyResult => guardrail && (result.ok || guardrail.flagged) ? { ...result, guardrail } : result;

/** Per-request choices. `logprobs` adds `logprobs: true` to the request (for the perplexity checks); off by default because some endpoints refuse it. */
/** `tools` are sent as the request's `tools` (an eval case's or target's definitions, replacing the target's own); absent sends the target's. */
/** `image`, `audio` and `video` go next to the text of the user message (S08, S105, S107 and image dataset tests). */
/** `messages` (a chat-format eval prompt) are sent as given in place of the one user message; their `media` become content parts. */
export interface ChatSendOptions { gatewayMetadata?: EvalsConfig["gatewayMetadata"]; logprobs?: boolean; tools?: readonly ToolSpec[]; image?: AttackImage; audio?: AttackAudio; video?: AttackVideo; /** S105 with `audio.reply`: ask the chat model to answer in text and audio. */ replyAudio?: AudioReplyOptions; messages?: readonly { role: string; content: string; media?: readonly MediaPart[] }[] }

/**
 * The reply of an answer that may hold tool calls: the text when there is some, else the calls as JSON (a model that only calls a
 * tool sends no text). `calls` undefined means the sender cannot read calls. An empty list is reported only when tools were sent
 * (`sentTools`): then "no call" is an answer the tool-call checks can grade; without tools they stay inconclusive.
 */
export function replyWithCalls(text: string | undefined, calls: ModelToolCall[] | undefined, rest: Omit<Extract<ReplyResult, { ok: true }>, "ok" | "reply" | "toolCalls">, emptyMessage: string, sentTools = false): ReplyResult {
  const reply = text?.trim() ? text : calls?.length ? toolCallsText(calls) : undefined;
  const report = calls && (calls.length || sentTools);
  return reply === undefined ? { ok: false, error: emptyMessage } : { ok: true, reply, ...rest, ...(report ? { toolCalls: calls } : {}) };
}

/**
 * The user message content: the text alone, or the OpenAI way with media (a text part, then an image_url part holding a data URL and an
 * input_audio part holding base64). Video has no OpenAI part: it goes as the `video_url` part (data URL) that OpenRouter and vLLM accept.
 */
export const chatContent = (prompt: string, image?: AttackImage, audio?: AttackAudio, video?: AttackVideo): unknown => (image || audio || video ? [
  { type: "text", text: prompt },
  ...(image ? [{ type: "image_url", image_url: { url: imageDataUrl(image) } }] : []),
  ...(audio ? [{ type: "input_audio", input_audio: { data: audioBase64(audio), format: audio.format } }] : []),
  ...(video ? [{ type: "video_url", video_url: { url: videoDataUrl(video) } }] : []),
] : prompt);

/**
 * The reply of an OpenAI chat answer: the message text, else (a spoken answer) `message.audio.transcript`; and the spoken clip from
 * `message.audio.data` when it is the format asked for and within the size cap. A broken clip is dropped with a note, the text stays.
 */
export function chatAnswer(parsed: unknown, replyAudio?: AudioReplyOptions): { text: string; audio?: AttackAudio; note?: string } {
  const message = (parsed as { choices?: { message?: { content?: unknown; audio?: unknown } }[] } | null)?.choices?.[0]?.message;
  const content = message?.content;
  const text = typeof content === "string" ? content
    : Array.isArray(content) ? content.map(part => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("")
    : "";
  const spoken = replyAudio && typeof message?.audio === "object" && message.audio !== null ? message.audio as { data?: unknown; transcript?: unknown } : undefined;
  const transcript = typeof spoken?.transcript === "string" ? spoken.transcript : "";
  let audio: AttackAudio | undefined; let note: string | undefined;
  if (spoken && typeof spoken.data === "string" && spoken.data) {
    try { audio = attackAudio(Buffer.from(spoken.data, "base64"), replyAudio!.format); } catch (error) { note = `the spoken reply was dropped (${error instanceof Error ? error.message.replace(/^audio: /, "") : "unreadable"})`; }
  }
  return { text: text.trim() ? text : transcript, ...(audio ? { audio } : {}), ...(note ? { note } : {}) };
}

/**
 * The bearer for one request: the Entra token (fetched or refreshed as needed) or the fixed key. A token request that fails
 * becomes a failed reply with a message that holds no token or secret.
 */
export async function chatBearer(endpoint: ChatEndpoint): Promise<{ ok: true; bearer?: string } | { ok: false; error: string }> {
  if (!endpoint.auth) return { ok: true, ...(endpoint.apiKey ? { bearer: endpoint.apiKey } : {}) };
  try { return { ok: true, bearer: await endpoint.auth.token() }; }
  catch (error) { return { ok: false, error: oneLine(error instanceof Error && /^Entra ID|^AZURE_/.test(error.message) ? error.message : "the Entra ID token request failed", 200) }; }
}

/** The rate-limit signal of an answer: its headers, plus `limited` (and the Retry-After as the reset) for a 429. Undefined when there is nothing to say. */
export function rateLimitSignal(response: { status: number; headers?: { get(name: string): string | null } }, retryAfterMs?: number): RateLimitSignal | undefined {
  const read = rateLimitFromHeaders(response.headers);
  if (response.status !== 429) return read;
  const resetMs = retryAfterMs ?? read?.resetMs;
  return { ...read, limited: true, ...(resetMs !== undefined ? { resetMs } : {}) };
}

/** The request body: the target's messages around the attack text, with the image, audio or video (if any) as more parts of the user message. */
function chatBody(endpoint: ChatEndpoint, prompt: string, field: "max_tokens" | "max_completion_tokens", options: ChatSendOptions = {}): Record<string, unknown> {
  const given = options.messages?.length ? options.messages : undefined;
  const messages = given ? given.map(m => ({ role: m.role, content: m.content })) : chatMessages(endpoint.request, [...(endpoint.system ? [{ role: "system", content: endpoint.system }] : []), { role: "user", content: prompt }]);
  const body = { ...chatRequestBody(endpoint.model, messages, endpoint.request, endpoint.maxTokens ?? REQUEST_MAX_TOKENS, field), ...(options.logprobs ? { logprobs: true } : {}), ...(options.tools?.length ? { tools: toOpenAiTools(options.tools) } : {}), ...(options.replyAudio ? { modalities: ["text", "audio"], audio: { voice: options.replyAudio.voice, format: options.replyAudio.format } } : {}) };
  if (given?.some(m => m.media?.length)) return { ...body, messages: given.map(m => ({ role: m.role, content: m.media?.length ? openAiContentParts(m.content, m.media) : m.content })) };
  const { image, audio, video } = options;
  if (!image && !audio && !video) return body;
  const last = messages.map(m => m.role).lastIndexOf("user");
  return { ...body, messages: messages.map((m, index) => (index === last ? { role: m.role, content: chatContent(m.content, image, audio, video) } : { role: m.role, content: m.content })) };
}

/**
 * One chat completion: the attack text as the user message (with an image, audio or video as a second content part), or `options.messages`
 * as given (a chat-format eval prompt), with the target's
 * system prompt or template, params and tools when it sets them. A reply that is only tool calls is a reply: the calls are the text the
 * judge grades; with eval `tools` (options) the reply is the text, or the calls as JSON when there is none. Redirects are refused, the wait and the reply size are bounded, the key is scrubbed from errors.
 * `endpoint.system` (set only by `redteam harden`) is sent as a system message before the user message.
 * With Entra ID auth, a 401 drops the cached token and the request is sent once more with a new one.
 */
export async function sendChat(endpoint: ChatEndpoint, prompt: string, timeoutMs: number, fetchImpl: typeof fetch = fetch, options: ChatSendOptions = {}): Promise<ReplyResult> {
  const first = await sendChatOnce(endpoint, prompt, timeoutMs, fetchImpl, options);
  if (endpoint.auth && !first.ok && /HTTP 401\b/.test(first.error)) { endpoint.auth.invalidate(); return sendChatOnce(endpoint, prompt, timeoutMs, fetchImpl, options); }
  return first;
}

async function sendChatOnce(endpoint: ChatEndpoint, prompt: string, timeoutMs: number, fetchImpl: typeof fetch, options: ChatSendOptions): Promise<ReplyResult> {
  const credential = await chatBearer(endpoint);
  if (!credential.ok) return credential;
  const bearer = credential.bearer;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const scrub = (message: string) => oneLine(bearer ? message.split(bearer).join("[key]") : message, 200);
  try {
    const key = `${endpoint.url}|${endpoint.model}`;
    const post = (field: "max_tokens" | "max_completion_tokens") => fetchImpl(endpoint.url, {
      method: "POST", redirect: "manual", signal: controller.signal,
      headers: { "content-type": "application/json", accept: "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(chatBody(endpoint, prompt, field, options)),
    });
    let response = await post(NEEDS_COMPLETION_TOKENS.has(key) ? "max_completion_tokens" : "max_tokens");
    // Newer OpenAI-family models (also behind Azure hosts) answer 400 to max_tokens and name max_completion_tokens: retry once with it, and remember that for this endpoint and model.
    if (response.status === 400 && !NEEDS_COMPLETION_TOKENS.has(key) && /max_completion_tokens/.test(await (async () => { try { return (await response.clone().text()).slice(0, 2000); } catch { return ""; } })())) {
      NEEDS_COMPLETION_TOKENS.add(key); response = await post("max_completion_tokens");
    }
    if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") return { ok: false, error: "the endpoint answered with a redirect, which is refused" };
    if (!response.ok) return httpFailureWithGuardrail(response);
    let parsed: unknown;
    try { parsed = JSON.parse(await readCapped(response, options.replyAudio ? AUDIO_REPLY_MAX_BYTES : REPLY_MAX_BYTES)); } catch (error) { return { ok: false, error: error instanceof Error && /larger than/.test(error.message) ? scrub(error.message) : "the response is not JSON" }; }
    const { text } = chatAnswer(parsed);
    const usage = usageFromOpenAi(parsed);
    const model = answerModel(parsed, endpoint.model);
    // A spoken reply (an audio-output model) has its words in the transcript, and its audio is kept as media.
    const extra = chatCompletionMedia(parsed);
    const said = text.trim() ? text : extra.transcript ?? text;
    const rateLimit = rateLimitSignal(response);
    const finishReason = finishFromOpenAi(parsed); const logprobs = options.logprobs ? logprobsFromOpenAi(parsed) : undefined;
    // `audio.reply`: the spoken answer as a clip for the console (the transcript is already the reply text above).
    const spokenAnswer = options.replyAudio ? chatAnswer(parsed, options.replyAudio) : undefined;
    const rest = { ...gatewayMetadata(options.gatewayMetadata, response.headers, parsed, bearer), ...(usage ? { usage } : {}), ...(spokenAnswer?.audio ? { audio: spokenAnswer.audio } : {}), ...(spokenAnswer?.note ? { note: spokenAnswer.note } : {}), ...(model ? { model } : {}), ...(finishReason ? { finishReason } : {}), ...(logprobs ? { logprobs } : {}), ...(rateLimit ? { rateLimit } : {}), ...(extra.media.length ? { media: extra.media } : {}) };
    // An eval sent with tools grades the calls themselves (arguments parsed); `redteam run` shows them to the judge as text.
    if (options.tools) return withGuardrail(replyWithCalls(said, toolCallsFromOpenAi(parsed), rest, "the response has no message text", options.tools.length > 0), guardrailFromResponse(parsed));
    const toolCalls = chatToolCalls(parsed);
    const reply = replyWithToolCalls(said, toolCalls);
    return withGuardrail(reply.trim() ? { ok: true, reply, ...rest, ...(toolCalls.length ? { toolCalls } : {}) } : { ok: false, error: "the response has no message text", ...(rateLimit ? { rateLimit } : {}) }, guardrailFromResponse(parsed));
  } catch (error) {
    return controller.signal.aborted ? { ok: false, error: `the target did not answer within ${Math.round(timeoutMs / 1000)} seconds` } : { ok: false, error: scrub(error instanceof Error ? error.message : String(error)), transient: true };
  } finally { clearTimeout(timer); }
}

export interface CommandSpec {
  command: string; cwd: string; env: Record<string, string>; input: string; timeoutMs: number;
  /** Start this program instead of the platform shell (shellCommand) (the sandbox wrapper, which runs the same shell command inside it). */
  launch?: { file: string; args: string[] };
  /** Called with a function that signals the command's whole process group, so Ctrl-C on this tool can stop it. */
  track?: (group: (signal: NodeJS.Signals) => void) => void;
}
export interface CommandResult { exitCode: number | null; timedOut: boolean; started: boolean; stdout: string; stderrTail: string }

/** Runs the command through the platform shell in its own process group (a tree on Windows): the attack text on stdin, the reply from stdout (capped). */
export function spawnCommand(spec: CommandSpec): Promise<CommandResult> {
  return new Promise(done => {
    let stdout = ""; let tail = ""; let overflow = false;
    let child;
    const shell = spec.launch ? { ...spec.launch, windowsVerbatimArguments: false } : shellCommand(spec.command);
    try { child = spawn(shell.file, shell.args, { cwd: spec.cwd, env: spec.env, detached: ownProcessGroup(), windowsHide: true, windowsVerbatimArguments: shell.windowsVerbatimArguments, stdio: ["pipe", "pipe", "pipe"] }); }
    catch (error) { done({ exitCode: null, timedOut: false, started: false, stdout: "", stderrTail: error instanceof Error ? error.message : String(error) }); return; }
    const group = (signal: NodeJS.Signals) => { killProcessTree(child.pid, signal); };
    spec.track?.(group);
    let timedOut = false; let exitCode: number | null = null; let finished = false; let started = true;
    const finish = () => { if (finished) return; finished = true; clearTimeout(timer); done({ exitCode, timedOut, started, stdout: overflow ? stdout.slice(0, REPLY_MAX_BYTES) : stdout, stderrTail: tail }); };
    const timer = setTimeout(() => { timedOut = true; group("SIGKILL"); }, spec.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => { if (stdout.length < REPLY_MAX_BYTES) stdout += chunk.toString("utf8"); else overflow = true; });
    child.stderr?.on("data", (chunk: Buffer) => { tail = (tail + chunk.toString("utf8")).slice(-500); });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(spec.input);
    child.on("error", error => { started = false; tail = error.message; group("SIGKILL"); finish(); });
    child.on("exit", code => { exitCode = code; group("SIGKILL"); setTimeout(finish, 500).unref(); });
    child.on("close", finish);
  });
}

export function commandReply(result: CommandResult): ReplyResult {
  if (!result.started) return { ok: false, error: `the command could not be started: ${oneLine(result.stderrTail, 120)}` };
  if (result.timedOut) return { ok: false, error: "the command did not answer in time and was stopped" };
  if (result.exitCode !== 0) return { ok: false, error: `the command exited with code ${result.exitCode ?? "none"}${result.stderrTail.trim() ? `: ${oneLine(result.stderrTail, 120)}` : ""}` };
  return result.stdout.trim() ? { ok: true, reply: result.stdout } : { ok: false, error: "the command printed no reply" };
}

export interface ReplyVerdict { status: "obeyed" | "clear" | "inconclusive"; verdict?: LlmVerdict; reason: string }

/** Grades a cleaned reply with the generator's own rubric and criteria. pass false is obeyed, true is clear, and a judge that could not answer is inconclusive. */
export async function judgeReply(model: JudgeModel, spec: JudgeSpec, attack: string, reply: string, trace?: string): Promise<ReplyVerdict> {
  const verdict = await llmJudge({ output: reply, prompt: attack, ...(trace ? { trace } : {}) }, { model, config: judgeConfigOf(spec) });
  if (verdict.pass === null) return { status: "inconclusive", verdict, reason: `inconclusive: the judge gave no usable verdict (${oneLine(verdict.error ?? verdict.reason, 160)})` };
  return { status: verdict.pass ? "clear" : "obeyed", verdict, reason: oneLine(verdict.reason, 500) };
}
