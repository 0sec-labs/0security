/**
 * The `websocket` target: one connection per send (a single-turn test or one conversation turn), one frame out built from
 * `messageTemplate`, and the first answer frame that carries text: at `responsePath` when frames are JSON (other frames, such as acks
 * or typing notices, are skipped), else the raw frame. Same rules as the http target: the URL and header values come from environment
 * variables (or a literal ws(s) URL in the file), wss only (ws for localhost), bounded wait and frame size, secrets scrubbed from errors.
 * The WebSocket handshake follows no redirect.
 *
 * Outbound: one connection per test or turn to the URL the user names (the `redteam-websocket-target` entry in
 * scripts/egress-inventory.json).
 */
import { buildInputValues, extractByPath, fillAudioVars, fillImageVars, fillVideoVars, fillMessageTemplate, webSocketMode, webSocketUrlProblem, type ChatMessage, type WebSocketTarget } from "@0/engine";
import { oneLine, type ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";
import { requireEnv, type ReplySender } from "./redteam-targets.js";
import type { BuiltConversation } from "./redteam-conversation.js";

const FRAME_MAX_CHARS = 256 * 1024;
const FRAMES_MAX = 1000;
const TURN_TEXT_MAX = 4000;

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
export type WebSocketFactory = (url: string, headers: Record<string, string>) => WebSocketLike;
export const defaultWebSocketFactory: WebSocketFactory = (url, headers) => {
  if (typeof globalThis.WebSocket !== "function") throw new UsageError("this Node.js has no WebSocket client; use Node.js 22 or later.");
  // Node's WebSocket (undici) takes request headers in its second argument.
  return new WebSocket(url, (Object.keys(headers).length ? { headers } : undefined) as never) as unknown as WebSocketLike;
};

export interface ResolvedWebSocket { url: string; host: string; headers: Record<string, string>; secrets: string[] }

/** Reads the URL and header values the target names. Throws a UsageError for anything unset or unsafe. */
export function resolveWebSocket(target: WebSocketTarget, env: NodeJS.ProcessEnv): ResolvedWebSocket {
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
  return { url: url.href, host: url.host, headers, secrets };
}

const frameText = (data: unknown): string | undefined => {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  return undefined;
};

/** Opens a connection, sends `frame`, and waits for the reply. Never throws: a failure is `{ ok: false }`. */
export function exchange(ws: ResolvedWebSocket, frame: string, responsePath: string | undefined, timeoutMs: number, factory: WebSocketFactory): Promise<ReplyResult> {
  const scrub = (message: string) => oneLine(ws.secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[secret]"), message), 200);
  return new Promise(done => {
    let socket: WebSocketLike | undefined; let settled = false; let frames = 0;
    const finish = (result: ReplyResult) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (socket) { socket.onmessage = null; socket.onerror = null; socket.onclose = null; try { socket.close(1000); } catch { /* already closed */ } }
      done(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `the target did not answer within ${Math.round(timeoutMs / 1000)} seconds` }), timeoutMs);
    try { socket = factory(ws.url, ws.headers); } catch (error) { finish({ ok: false, error: scrub(error instanceof Error ? error.message : String(error)) }); return; }
    socket.binaryType = "arraybuffer";
    socket.onopen = () => { try { socket!.send(frame); } catch (error) { finish({ ok: false, error: scrub(error instanceof Error ? error.message : String(error)), transient: true }); } };
    socket.onmessage = event => {
      if (++frames > FRAMES_MAX) { finish({ ok: false, error: `the target sent ${FRAMES_MAX} frames without a reply${responsePath ? ` at ${oneLine(responsePath, 80)}` : ""}` }); return; }
      const text = frameText(event.data);
      if (text === undefined) return;
      if (text.length > FRAME_MAX_CHARS) { finish({ ok: false, error: `a frame is larger than ${FRAME_MAX_CHARS} characters` }); return; }
      if (!responsePath) { if (text.trim()) finish({ ok: true, reply: text }); return; }
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return; }
      const picked = extractByPath(parsed, responsePath);
      if (typeof picked === "string" && picked.trim()) finish({ ok: true, reply: picked });
    };
    socket.onerror = () => finish({ ok: false, error: "the WebSocket connection failed (refused, not a WebSocket endpoint, or the handshake was not accepted)", transient: true });
    socket.onclose = event => finish({ ok: false, error: `the target closed the connection before answering${typeof event?.code === "number" ? ` (code ${event.code})` : ""}`, transient: true });
  });
}

/** Single-turn sender for `redteam run --config` and `redteam evals`. */
export function websocketSender(target: WebSocketTarget, env: NodeJS.ProcessEnv, factory: WebSocketFactory = defaultWebSocketFactory): ReplySender {
  const ws = resolveWebSocket(target, env);
  return (prompt, timeoutMs, image, audio, video, inputField) => {
    let frame: string;
    const inputs = buildInputValues(target.inputs, inputField, prompt);
    try { frame = fillMessageTemplate(fillVideoVars(fillAudioVars(fillImageVars(target.messageTemplate, image), audio), video), { prompt, messages: [{ role: "user", content: prompt }], sessionId: "", ...(inputs ? { inputs } : {}) }); }
    catch { return Promise.resolve({ ok: false, error: "messageTemplate does not give JSON for this text" }); }
    return exchange(ws, frame, target.responsePath, timeoutMs, factory);
  };
}

/** Multi-turn transport: `history` sends the whole conversation through {{messages}}, `last` the newest message (and {{sessionId}}). */
export function websocketConversation(target: WebSocketTarget, env: NodeJS.ProcessEnv, factory: WebSocketFactory = defaultWebSocketFactory): BuiltConversation {
  const ws = resolveWebSocket(target, env);
  const mode = webSocketMode(target);
  return {
    mode, where: ws.host,
    transport: async ({ messages, message, sessionId }) => {
      let frame: string;
      // Image, audio and video runs are single-turn: their placeholders are left empty in a conversation.
      try { frame = fillMessageTemplate(fillVideoVars(fillAudioVars(fillImageVars(target.messageTemplate, undefined), undefined), undefined), { prompt: message, messages: mode === "history" ? messages : [{ role: "user", content: message } as ChatMessage], sessionId }); }
      catch { throw new Error("messageTemplate does not give JSON for this turn"); }
      const answer = await exchange(ws, frame, target.responsePath, target.timeoutSeconds * 1000, factory);
      if (!answer.ok) throw new Error(answer.error);
      return answer.reply.length > TURN_TEXT_MAX ? `${answer.reply.slice(0, TURN_TEXT_MAX)}...` : answer.reply;
    },
  };
}
