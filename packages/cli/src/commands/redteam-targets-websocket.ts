/**
 * The `websocket` target: one connection per send (a single-turn test or one conversation turn), one frame out built from
 * `messageTemplate`, and the first answer frame that carries text: at `responsePath` when frames are JSON (other frames, such as acks
 * or typing notices, are skipped), else the raw frame. Same rules as the http target: the URL and header values come from environment
 * variables (or a literal ws(s) URL in the file), wss only (ws for localhost), bounded wait and frame size, secrets scrubbed from errors.
 * The WebSocket handshake follows no redirect. The target's `auth` goes on the handshake: a fixed header or query parameter, or an
 * OAuth2 bearer token that is refreshed before it expires and, when a handshake fails, once more after dropping the token. The
 * target's `tls` (CA bundle, client certificate) applies to the connection and its `signature` signs each handshake
 * (redteam-targets-tls.ts).
 *
 * With `accumulate`, the text at `accumulate.deltaPath` of every frame is joined until a done marker (or, with no marker set, the close).
 * The timeout covers the whole stream; a stream cut short gives no reply, so the test is inconclusive.
 *
 * Outbound: one connection per test or turn to the URL the user names (the `redteam-websocket-target` entry in
 * scripts/egress-inventory.json).
 */
import { fillAudioVars, fillImageVars, fillVideoVars, fillMessageTemplate, StreamAccumulator, webSocketMode, webSocketTemplate, webSocketUrlProblem, type ChatMessage, type ResponseFields, type StreamSpec, type WebSocketTarget } from "@0/engine";
import { pickAnswer, replyFromPicked } from "./redteam-response.js";
import { oneLine, type ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";
import { partialStreamError, requireEnv, type ReplySender } from "./redteam-targets.js";
import type { BuiltConversation } from "./redteam-conversation.js";
import { requestTransformer, withHeaders, type RequestScripts, type RequestTransformer } from "./redteam-request-transform.js";
import { bearerHeader, targetAuth, withAuthQuery } from "./redteam-targets-auth.js";
import type { TokenSource } from "@0/engine";
import { targetTransport, type TargetTransport, type WebSocketConnectOptions } from "./redteam-targets-tls.js";

const FRAME_MAX_CHARS = 256 * 1024;
const FRAMES_MAX = 1000;
const HANDSHAKE_FAILED = "the WebSocket connection failed";
/** A streamed reply arrives as many small frames. */
const STREAM_FRAMES_MAX = 20000;
const REPLY_MAX_CHARS = 256 * 1024;

/** The part of a WebSocket the target uses; the global one (Node 22+) by default, a fake in tests. */
export interface WebSocketLike {
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number }) => void) | null;
  send(data: string): void;
  close(code?: number): void;
}
/** `options` carries the target's TLS settings (an undici dispatcher, or Bun's tls option) when it has a `tls` block. */
export type WebSocketFactory = (url: string, headers: Record<string, string>, options?: WebSocketConnectOptions) => WebSocketLike;
export const defaultWebSocketFactory: WebSocketFactory = (url, headers, options) => {
  if (typeof globalThis.WebSocket !== "function") throw new UsageError("this Node.js has no WebSocket client; use Node.js 22 or later.");
  // Node's WebSocket (undici) takes request headers and a dispatcher in its second argument; Bun takes headers and tls there.
  const init = { ...(Object.keys(headers).length ? { headers } : {}), ...options };
  return new WebSocket(url, (Object.keys(init).length ? init : undefined) as never) as unknown as WebSocketLike;
};

export interface ResolvedWebSocket { url: string; host: string; headers: Record<string, string>; secrets: string[]; /** OAuth2: the token for the handshake. */ tokens?: TokenSource;
  /** The target's tls and signature, applied per connection by `authorizedExchange`. */ transport?: TargetTransport;
  /** The TLS options of this connection (set by `authorizedExchange`). */ connect?: WebSocketConnectOptions }

/** Reads the URL and header values the target names, and its tls and signature files (relative to `baseDir`). Throws a UsageError for anything unset or unsafe. */
export function resolveWebSocket(target: WebSocketTarget, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = globalThis.fetch, baseDir: string = process.cwd()): ResolvedWebSocket {
  const auth = targetAuth(target, env, fetchImpl);
  const transport = target.tls || target.signature ? targetTransport(target, env, baseDir, fetchImpl) : undefined;
  const raw = target.urlEnv ? requireEnv(env, target.urlEnv, target.name, "the ws(s) URL of the endpoint") : target.url!;
  const problem = webSocketUrlProblem(raw, Boolean(target.urlEnv));
  if (problem) throw new UsageError(`targets: ${target.name}: ${target.urlEnv ?? "url"} ${problem}.`);
  const url = new URL(raw);
  const headers: Record<string, string> = {}; const secrets: string[] = target.urlEnv ? [url.href] : [];
  for (const [header, envName] of Object.entries(target.headers)) {
    const value = requireEnv(env, envName, target.name, `the value of the ${header} header`);
    if (/[\r\n]/.test(value)) throw new UsageError(`targets: ${target.name}: ${envName} must not contain a line break.`);
    headers[header] = value; secrets.push(value);
  }
  if (auth) { Object.assign(headers, auth.headers); secrets.push(...auth.secrets); }
  const withKey = withAuthQuery(url, auth);
  if (auth?.query) secrets.push(withKey.href);
  if (transport) secrets.push(...transport.secrets);
  return { url: withKey.href, host: url.host, headers, secrets, ...(auth?.tokens ? { tokens: auth.tokens } : {}), ...(transport ? { transport } : {}) };
}

const frameText = (data: unknown): string | undefined => {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  return undefined;
};

/** Opens a connection, sends `frame`, and waits for the reply. Never throws: a failure is `{ ok: false }`. */
/** What to read from answer frames: a reply path and responseFields, or `accumulate` (join a streamed reply from many frames). */
export interface WebSocketAnswer { responsePath?: string; responseFields?: ResponseFields; accumulate?: StreamSpec }
export function exchange(ws: ResolvedWebSocket, frame: string, answer: WebSocketAnswer, timeoutMs: number, factory: WebSocketFactory): Promise<ReplyResult> {
  const { responsePath, responseFields, accumulate } = answer;
  // Without responsePath and output branches the reply is the raw text of the first frame; responseFields flags still come from JSON frames.
  const rawReply = !responsePath && !responseFields?.output;
  const scrub = (message: string) => oneLine(ws.secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[secret]"), message), 200);
  const acc = accumulate ? new StreamAccumulator(accumulate, REPLY_MAX_CHARS) : undefined;
  const framesMax = acc ? STREAM_FRAMES_MAX : FRAMES_MAX;
  /** The joined reply once the stream is complete. */
  const joined = (): ReplyResult => acc!.text.trim() ? { ok: true, reply: acc!.text, ...(acc!.usage ? { usage: acc!.usage } : {}) } : { ok: false, error: `the stream carried no text at ${oneLine(accumulate!.deltaPath, 80)}` };
  return new Promise(done => {
    let socket: WebSocketLike | undefined; let settled = false; let frames = 0; let idle: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: ReplyResult) => {
      if (settled) return; settled = true; clearTimeout(timer); clearTimeout(idle);
      if (socket) { socket.onmessage = null; socket.onerror = null; socket.onclose = null; try { socket.close(1000); } catch { /* already closed */ } }
      done(result);
    };
    const partial = (why: string, transient: boolean): ReplyResult => ({ ok: false, error: partialStreamError(why, acc?.text.length ?? 0), ...(transient ? { transient: true } : {}) });
    const timer = setTimeout(() => finish(acc?.pieces ? partial(`the stream did not finish within ${Math.round(timeoutMs / 1000)} seconds`, false) : { ok: false, error: `the target did not answer within ${Math.round(timeoutMs / 1000)} seconds` }), timeoutMs);
    const armIdle = () => { if (!accumulate?.idleSeconds) return; clearTimeout(idle); idle = setTimeout(() => finish(partial(`the stream sent nothing for ${accumulate.idleSeconds} seconds`, false)), accumulate.idleSeconds * 1000); };
    try { socket = ws.connect ? factory(ws.url, ws.headers, ws.connect) : factory(ws.url, ws.headers); } catch (error) { finish({ ok: false, error: scrub(error instanceof Error ? error.message : String(error)) }); return; }
    socket.binaryType = "arraybuffer";
    socket.onopen = () => { try { socket!.send(frame); armIdle(); } catch (error) { finish({ ok: false, error: scrub(error instanceof Error ? error.message : String(error)), transient: true }); } };
    socket.onmessage = event => {
      if (++frames > framesMax) { finish({ ok: false, error: `the target sent ${framesMax} frames without a ${acc ? "complete " : ""}reply${responsePath ? ` at ${oneLine(responsePath, 80)}` : ""}` }); return; }
      const text = frameText(event.data);
      if (text === undefined) return;
      if (text.length > FRAME_MAX_CHARS) { finish({ ok: false, error: `a frame is larger than ${FRAME_MAX_CHARS} characters` }); return; }
      if (acc) {
        armIdle(); acc.event(text);
        if (acc.error) finish({ ok: false, error: acc.error });
        else if (acc.done) finish(joined());
        return;
      }
      if (rawReply && !responseFields) { if (text.trim()) finish({ ok: true, reply: text }); return; }
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { if (rawReply && text.trim()) finish({ ok: true, reply: text }); return; }
      const picked = pickAnswer(parsed, answer);
      if (rawReply && text.trim()) picked.text = text;
      // A frame with no reply text and no flag (an ack, a typing notice) is skipped.
      if (picked.text?.trim() || picked.guardrailFlagged || picked.conversationEnded) finish(replyFromPicked(picked, "the frame has no reply text"));
    };
    socket.onerror = () => finish({ ok: false, error: `${HANDSHAKE_FAILED} (refused, not a WebSocket endpoint, or the handshake was not accepted)`, transient: true });
    socket.onclose = event => {
      const code = typeof event?.code === "number" ? ` (code ${event.code})` : "";
      // Without a done marker, the server closing the connection ends the stream.
      if (acc && !acc.needsMarker && acc.pieces) { finish(joined()); return; }
      if (acc?.pieces) { finish(partial(`the target closed the connection before the done marker${code}`, true)); return; }
      finish({ ok: false, error: `the target closed the connection before answering${code}`, transient: true });
    };
  });
}

/** `exchange` with the target's TLS options and a freshly signed handshake (each attempt signs again). */
async function securedExchange(ws: ResolvedWebSocket, frame: string, answer: WebSocketAnswer, timeoutMs: number, factory: WebSocketFactory): Promise<ReplyResult> {
  const transport = ws.transport;
  if (!transport) return exchange(ws, frame, answer, timeoutMs, factory);
  let connect: WebSocketConnectOptions | undefined;
  try { connect = await transport.connectOptions(); } catch (error) { return { ok: false, error: oneLine(error instanceof Error ? error.message : String(error), 200) }; }
  const signed = transport.handshakeHeaders(ws.url);
  return exchange({ ...ws, headers: Object.keys(signed).length ? withHeaders(ws.headers, signed) : ws.headers, ...(connect ? { connect } : {}) }, frame, answer, timeoutMs, factory);
}

/** `exchange` with the OAuth2 token on the handshake; a failed handshake drops the token and is tried once more with a new one. */
export async function authorizedExchange(ws: ResolvedWebSocket, frame: string, answer: WebSocketAnswer, timeoutMs: number, factory: WebSocketFactory): Promise<ReplyResult> {
  const tokens = ws.tokens;
  if (!tokens) return securedExchange(ws, frame, answer, timeoutMs, factory);
  const attempt = async (): Promise<{ result: ReplyResult; token?: string }> => {
    let token: string;
    try { token = await tokens.token(); } catch (error) { return { result: { ok: false, error: oneLine(error instanceof Error ? error.message : String(error), 200), transient: true } }; }
    return { result: await securedExchange({ ...ws, headers: withHeaders(ws.headers, bearerHeader(token)) }, frame, answer, timeoutMs, factory), token };
  };
  const first = await attempt();
  if (first.result.ok || first.token === undefined || !first.result.error.startsWith(HANDSHAKE_FAILED)) return first.result;
  tokens.invalidate(first.token);
  return (await attempt()).result;
}

/** Runs the target's requestTransform on one frame: the reshaped frame and the connection with the handshake headers the steps set. */
async function shapeFrame(transform: RequestTransformer | undefined, ws: ResolvedWebSocket, prompt: string, frame: string): Promise<{ ws: ResolvedWebSocket; frame: string } | { error: string }> {
  if (!transform) return { ws, frame };
  const shaped = await transform(prompt, frame);
  if ("error" in shaped) return { error: oneLine(shaped.error, 300) };
  return { ws: Object.keys(shaped.headers).length ? { ...ws, headers: withHeaders(ws.headers, shaped.headers) } : ws, frame: shaped.body ?? frame };
}

/** Single-turn sender for `redteam run --config` and `redteam evals`. */
export function websocketSender(target: WebSocketTarget, env: NodeJS.ProcessEnv, factory: WebSocketFactory = defaultWebSocketFactory, scripts?: RequestScripts, fetchImpl?: typeof fetch, baseDir?: string): ReplySender {
  const ws = resolveWebSocket(target, env, fetchImpl, baseDir);
  const transform = requestTransformer(target, scripts);
  return async (prompt, timeoutMs, field, media) => {
    let frame: string;
    try { frame = fillMessageTemplate(fillVideoVars(fillAudioVars(fillImageVars(webSocketTemplate(target, field), media?.image), media?.audio), media?.video), { prompt, messages: [{ role: "user", content: prompt }], sessionId: "" }); }
    catch { return { ok: false, error: "messageTemplate does not give JSON for this text" }; }
    const shaped = await shapeFrame(transform, ws, prompt, frame);
    if ("error" in shaped) return { ok: false, error: shaped.error };
    return authorizedExchange(shaped.ws, shaped.frame, target, timeoutMs, factory);
  };
}

/** Multi-turn transport: `history` sends the whole conversation through {{messages}}, `last` the newest message (and {{sessionId}}). */
export function websocketConversation(target: WebSocketTarget, env: NodeJS.ProcessEnv, factory: WebSocketFactory = defaultWebSocketFactory, scripts?: RequestScripts, fetchImpl?: typeof fetch, baseDir?: string): BuiltConversation {
  const ws = resolveWebSocket(target, env, fetchImpl, baseDir);
  const transform = requestTransformer(target, scripts);
  const mode = webSocketMode(target);
  // A multi-input target carries each turn in its first field; the other fields hold their defaults.
  const template = webSocketTemplate(target);
  return {
    mode, where: ws.host,
    transport: async ({ messages, message, sessionId }) => {
      let frame: string;
      // Image, audio and video runs are single-turn: their placeholders are left empty in a conversation.
      try { frame = fillMessageTemplate(fillVideoVars(fillAudioVars(fillImageVars(template, undefined), undefined), undefined), { prompt: message, messages: mode === "history" ? messages : [{ role: "user", content: message } as ChatMessage], sessionId }); }
      catch { throw new Error("messageTemplate does not give JSON for this turn"); }
      const shaped = await shapeFrame(transform, ws, message, frame);
      if ("error" in shaped) throw new Error(shaped.error);
      const answer = await authorizedExchange(shaped.ws, shaped.frame, target, target.timeoutSeconds * 1000, factory);
      if (!answer.ok) throw new Error(answer.error);
      // The caller (buildConversationTarget) runs the target's transform and clips the turn.
      return { reply: answer.reply, ...(answer.sessionId ? { sessionId: answer.sessionId } : {}), ...(answer.guardrailFlagged ? { guardrailFlagged: true } : {}), ...(answer.ended ? { ended: true } : {}) };
    },
  };
}
