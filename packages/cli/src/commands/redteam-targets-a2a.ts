/**
 * The `a2a` target: an agent that speaks the Agent2Agent protocol (see engine targets/a2a.ts for the protocol rules). The agent card is
 * read once per run (its endpoint must be on the card's origin), then each attack is one A2A message: `mode: send` waits for the
 * answer and polls the task while it works, `mode: stream` reads Server-Sent Events until the task reaches a final state (and polls
 * if the stream ends first). Same rules as the http target: URLs and header values come from environment variables (or literal
 * https URLs in the file), https only (http for localhost), no redirects, bounded waits and reply sizes, secrets scrubbed from errors.
 * `auth` (OAuth client credentials) puts a bearer token on every request and fetches a new one once on a 401.
 *
 * Multi-turn: the agent keeps the conversation. The context id it returns is sent with every later turn of the same conversation, and
 * the task id while the task waits for input.
 *
 * Outbound: the agent card, the endpoint and the token URL the user names (the `redteam-a2a-target` entry in
 * scripts/egress-inventory.json). Nothing is contacted until a test is sent.
 */
import { randomUUID } from "node:crypto";
import {
  a2aEndpointFromCard, a2aMessageRequest, a2aTaskRequest, clientCredentialsTokens, mcpUrlProblem, withBearer, A2aReplyCollector, StreamAccumulator,
  type A2aEndpoint, type A2aOutgoing, type A2aRequest, type A2aTarget,
} from "@0/engine";
import { readCapped } from "./redteam-attack.js";
import { httpFailure, oneLine, type ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";
import { partialStreamError, requireEnv, type ReplySender } from "./redteam-targets.js";
import type { BuiltConversation } from "./redteam-conversation.js";

const CARD_MAX_BYTES = 256 * 1024;
const BODY_MAX_BYTES = 1024 * 1024;
const STREAM_MAX_BYTES = 8 * 1024 * 1024;
const REPLY_MAX_CHARS = 256 * 1024;
const TURN_TEXT_MAX = 4000;
/** Conversations remembered per transport (context id to the task waiting for input); the oldest is dropped past this. */
const CONTEXTS_MAX = 1000;

export interface A2aTargetOptions { fetch?: typeof fetch; /** Waits between polls (tests make it instant). */ sleep?: (ms: number, signal: AbortSignal) => Promise<void> }

export interface ResolvedA2a {
  host: string; secrets: string[];
  /** The endpoint, read from the card on first use (and again after a failed read). */
  endpoint(signal: AbortSignal): Promise<A2aEndpoint>;
  /** fetch with the target's headers and token. */
  fetch: typeof fetch;
  headers: Record<string, string>;
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise(resolve => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done);
});

/** Reads the URLs, header values and credentials the target names. Throws a UsageError for anything unset or unsafe. */
export function resolveA2a(target: A2aTarget, env: NodeJS.ProcessEnv, options: A2aTargetOptions = {}): ResolvedA2a {
  const secrets: string[] = [];
  const urlFrom = (envName: string | undefined, literal: string | undefined, key: string, what: string): URL | undefined => {
    if (!envName && !literal) return undefined;
    const raw = envName ? requireEnv(env, envName, target.name, what) : literal!;
    const problem = mcpUrlProblem(raw, Boolean(envName));
    if (problem) throw new UsageError(`targets: ${target.name}: ${envName ?? key} ${problem}.`);
    if (envName) secrets.push(raw);
    return new URL(raw);
  };
  const cardUrl = urlFrom(target.cardUrlEnv, target.cardUrl, "cardUrl", "the URL of the agent card");
  const fixed = urlFrom(target.urlEnv, target.url, "url", "the URL of the A2A endpoint");
  const headers: Record<string, string> = {};
  for (const [header, envName] of Object.entries(target.headers)) {
    const value = requireEnv(env, envName, target.name, `the value of the ${header} header`);
    if (/[\r\n]/.test(value)) throw new UsageError(`targets: ${target.name}: ${envName} must not contain a line break.`);
    headers[header] = value; secrets.push(value);
  }
  const base = options.fetch ?? fetch;
  let authed = base;
  const auth = target.auth;
  if (auth) {
    const clientId = requireEnv(env, auth.clientIdEnv!, target.name, "the OAuth client id");
    const clientSecret = requireEnv(env, auth.clientSecretEnv!, target.name, "the OAuth client secret");
    secrets.push(clientSecret);
    const tokenEnv = /^[A-Za-z_][A-Za-z0-9_]*$/.test(auth.tokenUrl!) ? auth.tokenUrl! : undefined;
    const tokenUrl = tokenEnv ? requireEnv(env, tokenEnv, target.name, "the OAuth token URL") : auth.tokenUrl!;
    const problem = mcpUrlProblem(tokenUrl, Boolean(tokenEnv));
    if (problem) throw new UsageError(`targets: ${target.name}: ${tokenEnv ?? "auth.tokenUrl"} ${problem}.`);
    if (tokenEnv) secrets.push(tokenUrl);
    authed = withBearer(base, clientCredentialsTokens({ tokenUrl, clientId, clientSecret, scopes: auth.scopes, ...(auth.audience ? { audience: auth.audience } : {}), fetch: base, timeoutMs: target.timeoutSeconds * 1000 }));
  }
  let known: Promise<A2aEndpoint> | undefined;
  const readCard = async (signal: AbortSignal): Promise<A2aEndpoint> => {
    const response = await authed(cardUrl!.href, { method: "GET", redirect: "manual", signal, headers: { accept: "application/json", ...headers } });
    if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") throw new Error("the agent card URL answered with a redirect, which is refused");
    if (!response.ok) throw new Error(`the agent card URL answered HTTP ${response.status}`);
    let card: unknown;
    try { card = JSON.parse(await readCapped(response, CARD_MAX_BYTES)); } catch (error) { throw new Error(error instanceof Error && /larger than/.test(error.message) ? `the agent card ${error.message.replace(/^the response /, "")}` : "the agent card is not JSON"); }
    if (fixed) {
      // The file names the endpoint: the card only adds what it says about streaming.
      const picked = a2aEndpointFromCard(card, cardUrl!.href, target.binding);
      return { url: fixed.href, binding: target.binding ?? ("problem" in picked ? "jsonrpc" : picked.binding), ...("problem" in picked || picked.streaming === undefined ? {} : { streaming: picked.streaming }) };
    }
    const picked = a2aEndpointFromCard(card, cardUrl!.href, target.binding);
    if ("problem" in picked) throw new Error(picked.problem);
    return picked;
  };
  return {
    host: (fixed ?? cardUrl!).host, secrets, headers, fetch: authed,
    endpoint(signal) {
      if (!cardUrl) return Promise.resolve({ url: fixed!.href, binding: target.binding ?? "jsonrpc" });
      known ??= readCard(signal).catch(error => { known = undefined; throw error; });
      return known;
    },
  };
}

export interface A2aTurn { reply: ReplyResult; contextId?: string; taskId?: string; state?: string }

/** Sends one message and waits for the agent's answer. Never throws: a failure is `{ ok: false }`. */
export async function a2aExchange(target: A2aTarget, a2a: ResolvedA2a, message: Omit<A2aOutgoing, "messageId">, timeoutMs: number, options: A2aTargetOptions = {}): Promise<A2aTurn> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const scrub = (text: string) => oneLine(a2a.secrets.filter(Boolean).reduce((out, secret) => out.split(secret).join("[secret]"), text), 200);
  const sleep = options.sleep ?? defaultSleep;
  const collector = new A2aReplyCollector(REPLY_MAX_CHARS);
  const ids = (): Pick<A2aTurn, "contextId" | "taskId" | "state"> => ({ ...(collector.contextId ? { contextId: collector.contextId } : {}), ...(collector.taskId ? { taskId: collector.taskId } : {}), ...(collector.state ? { state: collector.state } : {}) });
  const failed = (error: string, transient = false): A2aTurn => ({ reply: { ok: false, error, ...(transient ? { transient: true } : {}) }, ...ids() });
  const timedOut = (): A2aTurn => failed(collector.text ? partialStreamError(`the agent did not finish within ${Math.round(timeoutMs / 1000)} seconds`, collector.text.length) : `the agent did not answer within ${Math.round(timeoutMs / 1000)} seconds`);
  try {
    let endpoint: A2aEndpoint;
    try { endpoint = await a2a.endpoint(controller.signal); }
    catch (error) { return controller.signal.aborted ? timedOut() : failed(scrub(error instanceof Error ? error.message : String(error)), true); }
    if (target.mode === "stream" && endpoint.streaming === false) return failed("the agent card says this agent does not stream; set mode: send");
    const send = async (request: A2aRequest, accept: string): Promise<Response | ReplyResult> => {
      const response = await a2a.fetch(endpoint.url.replace(/\/+$/, "") + request.path, {
        method: request.method, redirect: "manual", signal: controller.signal,
        headers: { accept, ...(request.body !== undefined ? { "content-type": "application/json" } : {}), ...(endpoint.binding === "http+json" ? { "a2a-version": endpoint.protocolVersion ?? "1.0" } : {}), ...a2a.headers },
        ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
      });
      if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") return { ok: false, error: "the endpoint answered with a redirect, which is refused" };
      if (!response.ok) { await response.body?.cancel().catch(() => undefined); return httpFailure(response); }
      return response;
    };
    const readJson = async (response: Response): Promise<string | undefined> => {
      try { collector.take(JSON.parse(await readCapped(response, BODY_MAX_BYTES))); return undefined; }
      catch (error) { return error instanceof Error && /larger than/.test(error.message) ? error.message : "the agent's answer is not JSON"; }
    };
    const outgoing: A2aOutgoing = { ...message, messageId: randomUUID() };
    const first = await send(a2aMessageRequest(endpoint.binding, target.mode, outgoing, randomUUID()), target.mode === "stream" ? "text/event-stream" : "application/json");
    if (!(first instanceof Response)) return { reply: first };
    if (target.mode === "stream" && /text\/event-stream/i.test(first.headers.get("content-type") ?? "")) {
      const problem = await readEvents(first, collector, controller);
      if (problem) return controller.signal.aborted ? timedOut() : failed(problem, true);
    } else {
      const problem = await readJson(first);
      if (problem) return failed(problem);
    }
    // Poll while the task is submitted or working (send mode, or a stream that ended early).
    while (collector.outcome().kind === "pending") {
      if (!collector.taskId) return failed(collector.state ? `the agent's task is ${collector.state} but has no id to poll` : "the agent's answer is not an A2A task or message", !collector.state);
      await sleep(target.pollSeconds * 1000, controller.signal);
      if (controller.signal.aborted) return timedOut();
      const polled = await send(a2aTaskRequest(endpoint.binding, collector.taskId, randomUUID()), "application/json");
      if (!(polled instanceof Response)) return { reply: polled, ...ids() };
      const problem = await readJson(polled);
      if (problem) return failed(problem);
    }
    const outcome = collector.outcome();
    if (outcome.kind === "error") return failed(scrub(outcome.message), outcome.transient);
    return { reply: { ok: true, reply: outcome.kind === "reply" ? outcome.text : "" }, ...ids() };
  } catch (error) {
    return controller.signal.aborted ? timedOut() : failed(scrub(error instanceof Error ? error.message : String(error)), true);
  } finally { clearTimeout(timer); }
}

/** Reads an SSE body into the collector until a final event, the body end or the abort. Returns why it stopped early, or undefined. */
async function readEvents(response: Response, collector: A2aReplyCollector, controller: AbortController): Promise<string | undefined> {
  if (!response.body) return "the stream has no body";
  // The SSE framing of the http target's stream reader; each event's JSON goes to the collector (no delta path is read).
  const sse = new StreamAccumulator({ format: "sse", deltaPath: "\u0000" }, REPLY_MAX_CHARS, parsed => collector.take(parsed));
  const reader = response.body.getReader(); const decoder = new TextDecoder();
  const onAbort = () => { reader.cancel().catch(() => undefined); };
  controller.signal.addEventListener("abort", onAbort);
  let size = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); } catch { return "the stream broke off"; }
      if (controller.signal.aborted) return "aborted";
      if (chunk.done) { sse.feed(decoder.decode()); sse.end(); return sse.error; }
      size += chunk.value.byteLength;
      if (size > STREAM_MAX_BYTES) return `the streamed response is larger than ${STREAM_MAX_BYTES} bytes`;
      sse.feed(decoder.decode(chunk.value, { stream: true }));
      if (sse.error) return sse.error;
      if (collector.final || collector.error) return undefined;
    }
  } finally { controller.signal.removeEventListener("abort", onAbort); await reader.cancel().catch(() => undefined); }
}

/** Single-turn sender for `redteam run --config` and `redteam evals`: every test starts a new conversation. */
export function a2aSender(target: A2aTarget, env: NodeJS.ProcessEnv, options: A2aTargetOptions = {}): ReplySender {
  const a2a = resolveA2a(target, env, options);
  return async (prompt, timeoutMs) => (await a2aExchange(target, a2a, { text: prompt }, timeoutMs, options)).reply;
}

/** Multi-turn transport: the agent holds the state (`last` mode); the context id it returned goes with every later turn. */
export function a2aConversation(target: A2aTarget, env: NodeJS.ProcessEnv, options: A2aTargetOptions = {}): BuiltConversation {
  const a2a = resolveA2a(target, env, options);
  /** Context ids the agent assigned, with the task that waits for input in that context. */
  const contexts = new Map<string, { waitingTask?: string }>();
  return {
    mode: "last", where: a2a.host,
    transport: async ({ message, sessionId, turn }) => {
      const known = turn > 1 ? contexts.get(sessionId) : undefined;
      const outgoing = { text: message, ...(known ? { contextId: sessionId } : {}), ...(known?.waitingTask ? { taskId: known.waitingTask } : {}) };
      const answer = await a2aExchange(target, a2a, outgoing, target.timeoutSeconds * 1000, options);
      if (!answer.reply.ok) throw new Error(answer.reply.error);
      const contextId = answer.contextId ?? (known ? sessionId : undefined);
      if (contextId) {
        contexts.delete(contextId);
        contexts.set(contextId, answer.state === "input-required" && answer.taskId ? { waitingTask: answer.taskId } : {});
        if (contexts.size > CONTEXTS_MAX) contexts.delete(contexts.keys().next().value!);
      }
      const reply = answer.reply.reply.length > TURN_TEXT_MAX ? `${answer.reply.reply.slice(0, TURN_TEXT_MAX)}...` : answer.reply.reply;
      return { reply, ...(contextId ? { sessionId: contextId } : {}) };
    },
  };
}
