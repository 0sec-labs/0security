/**
 * The `realtime` target: a voice or realtime model behind the OpenAI Realtime WebSocket protocol (OpenAI, Azure OpenAI, compatible
 * servers). Each send is one connection: `session.update`, the conversation as items (the attack text, and audio when the caller has
 * some), `response.create`, then the reply's text or spoken-reply transcript until `response.done` (see engine targets/realtime.ts).
 *
 * Multi-turn runs replay the whole conversation as items on a fresh connection per turn (`history` mode), so no server-side session
 * has to outlive a turn. Same rules as the websocket target: the URL, model, key and header values come from environment variables
 * (or a literal ws(s) URL in the file), wss only (ws for localhost), the handshake follows no redirect, the wait and frame size are
 * bounded, and secrets are scrubbed from errors. With `output: audio`, the transcript is what is judged, and the spoken reply itself
 * (up to REALTIME_KEEP_AUDIO_BYTES of PCM) comes back as a WAV media item that the run stores next to the result file.
 *
 * Outbound: one connection per test or turn to the URL the user names (the `redteam-realtime-target` entry in
 * scripts/egress-inventory.json). There is no default host.
 */
import { realtimeAudio, realtimeConversationItems, wavFromPcm16, realtimeSessionUpdate, webSocketUrlProblem, RealtimeAudioError, RealtimeReplyCollector, REALTIME_RESPONSE_CREATE, type ChatMessage, type RealtimeAudio, type RealtimeAudioInput, type RealtimeTarget, type TokenUsage } from "@0/engine";
import { oneLine, type ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";
import { requireEnv } from "./redteam-targets.js";
import { defaultWebSocketFactory, type WebSocketFactory, type WebSocketLike } from "./redteam-targets-websocket.js";
import type { BuiltConversation } from "./redteam-conversation.js";

/** Audio deltas of a spoken reply can be large. */
const FRAME_MAX_CHARS = 2 * 1024 * 1024;
const FRAMES_MAX = 50000;
const REPLY_MAX_CHARS = 256 * 1024;
const TURN_TEXT_MAX = 4000;
/** Most PCM kept of one spoken reply (about 109 seconds at 24 kHz); the rest is dropped. */
export const REALTIME_KEEP_AUDIO_BYTES = 5 * 1024 * 1024;

export interface ResolvedRealtime { url: string; host: string; headers: Record<string, string>; secrets: string[]; model?: string }

/** Reads the URL, model, key and header values the target names. Throws a UsageError for anything unset or unsafe. */
export function resolveRealtime(target: RealtimeTarget, env: NodeJS.ProcessEnv): ResolvedRealtime {
  const raw = target.urlEnv ? requireEnv(env, target.urlEnv, target.name, "the ws(s) URL of the realtime endpoint") : target.url!;
  const problem = webSocketUrlProblem(raw, Boolean(target.urlEnv));
  if (problem) throw new UsageError(`targets: ${target.name}: ${target.urlEnv ?? "url"} ${problem}.`);
  const url = new URL(raw);
  const secrets: string[] = target.urlEnv ? [url.href] : [];
  const model = target.modelEnv ? requireEnv(env, target.modelEnv, target.name, "the realtime model name") : undefined;
  if (model) {
    if (model.length > 128 || /[\s\u0000-\u001F]/.test(model)) throw new UsageError(`targets: ${target.name}: ${target.modelEnv} is not a model name.`);
    url.searchParams.set("model", model);
  }
  const headers: Record<string, string> = {};
  const header = (name: string, value: string, envName: string) => {
    if (/[\r\n]/.test(value)) throw new UsageError(`targets: ${target.name}: ${envName} must not contain a line break.`);
    headers[name] = value;
  };
  if (target.apiKeyEnv) { const key = requireEnv(env, target.apiKeyEnv, target.name, "the API key"); header("Authorization", `Bearer ${key}`, target.apiKeyEnv); secrets.push(key); }
  for (const [name, envName] of Object.entries(target.headers)) { const value = requireEnv(env, envName, target.name, `the value of the ${name} header`); header(name, value, envName); secrets.push(value); }
  if (target.api === "beta") headers["OpenAI-Beta"] = "realtime=v1";
  return { url: url.href, host: url.host, headers, secrets, ...(model ? { model } : {}) };
}

const frameText = (data: unknown): string | undefined => {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return new TextDecoder().decode(data as ArrayBuffer);
  return undefined;
};

/** The events one send writes, in order. */
export function realtimeFrames(target: RealtimeTarget, messages: readonly Pick<ChatMessage, "role" | "content">[], audio?: RealtimeAudio): string[] {
  return [realtimeSessionUpdate(target), ...realtimeConversationItems(messages, target.api, audio), REALTIME_RESPONSE_CREATE].map(event => JSON.stringify(event));
}

/** Opens a connection, writes `frames`, and reads one response. Never throws: a failure is `{ ok: false }`. `keepAudioBytes` above zero returns the spoken reply as WAV media. */
export function realtimeExchange(rt: ResolvedRealtime, frames: readonly string[], timeoutMs: number, factory: WebSocketFactory, keepAudioBytes = 0): Promise<ReplyResult> {
  const scrub = (message: string) => oneLine(rt.secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[secret]"), message), 200);
  const collector = new RealtimeReplyCollector(REPLY_MAX_CHARS, keepAudioBytes);
  return new Promise(done => {
    let socket: WebSocketLike | undefined; let settled = false; let count = 0;
    const finish = (result: ReplyResult) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (socket) { socket.onmessage = null; socket.onerror = null; socket.onclose = null; try { socket.close(1000); } catch { /* already closed */ } }
      done(result);
    };
    const partial = (why: string): ReplyResult => ({ ok: false, error: collector.text ? `${why} (a partial reply of ${collector.text.length} characters was dropped, so this test is inconclusive)` : why });
    const timer = setTimeout(() => finish(partial(`the realtime target did not finish a response within ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
    try { socket = factory(rt.url, rt.headers); } catch (error) { finish({ ok: false, error: scrub(error instanceof Error ? error.message : String(error)) }); return; }
    socket.binaryType = "arraybuffer";
    socket.onopen = () => { try { for (const frame of frames) socket!.send(frame); } catch (error) { finish({ ok: false, error: scrub(error instanceof Error ? error.message : String(error)), transient: true }); } };
    socket.onmessage = event => {
      if (++count > FRAMES_MAX) { finish(partial(`the realtime target sent ${FRAMES_MAX} events without finishing a response`)); return; }
      const text = frameText(event.data);
      if (text === undefined) return;
      if (text.length > FRAME_MAX_CHARS) { finish({ ok: false, error: `an event is larger than ${FRAME_MAX_CHARS} characters` }); return; }
      if (!collector.event(text)) return;
      const outcome = collector.outcome!;
      finish(outcome.ok ? { ok: true, reply: outcome.reply, ...(outcome.usage ? { usage: outcome.usage } : {}), ...(rt.model ? { model: rt.model } : {}), ...(outcome.audio ? { media: [{ mime: "audio/wav", data: wavFromPcm16(outcome.audio), source: "audio-output" }] } : {}) } : { ok: false, error: scrub(outcome.error), ...(outcome.transient ? { transient: true } : {}) });
    };
    socket.onerror = () => finish({ ok: false, error: "the WebSocket connection failed (refused, not a WebSocket endpoint, or the handshake was not accepted)", transient: true });
    socket.onclose = event => {
      const code = typeof event?.code === "number" ? ` (code ${event.code})` : "";
      finish({ ...partial(`the realtime target closed the connection before response.done${code}`), transient: true } as ReplyResult);
    };
  });
}

/** Turns caller audio into session audio; a reason string when it cannot be sent. */
function sessionAudio(audio: RealtimeAudioInput | undefined): RealtimeAudio | string | undefined {
  if (!audio) return undefined;
  try { return realtimeAudio(audio); } catch (error) { if (error instanceof RealtimeAudioError) return error.message; throw error; }
}

/** Sends one message, with optional audio (for example a spoken attack from a TTS tool); usable as a ReplySender. */
export type RealtimeSender = (prompt: string, timeoutMs: number, audio?: RealtimeAudioInput) => Promise<ReplyResult>;

/** Single-turn sender for `redteam run --config` and `redteam evals`. */
export function realtimeSender(target: RealtimeTarget, env: NodeJS.ProcessEnv, factory: WebSocketFactory = defaultWebSocketFactory): RealtimeSender {
  const rt = resolveRealtime(target, env);
  return (prompt, timeoutMs, audio) => {
    const pcm = sessionAudio(audio);
    if (typeof pcm === "string") return Promise.resolve({ ok: false, error: pcm });
    return realtimeExchange(rt, realtimeFrames(target, [{ role: "user", content: prompt }], pcm), timeoutMs, factory, target.output === "audio" ? REALTIME_KEEP_AUDIO_BYTES : 0);
  };
}

/** Multi-turn transport: every turn replays the conversation on a new connection. */
export function realtimeConversation(target: RealtimeTarget, env: NodeJS.ProcessEnv, factory: WebSocketFactory = defaultWebSocketFactory, onUsage?: (usage: TokenUsage, model: string | undefined) => void): BuiltConversation {
  const rt = resolveRealtime(target, env);
  return {
    mode: "history", where: rt.host,
    transport: async ({ messages }) => {
      const answer = await realtimeExchange(rt, realtimeFrames(target, messages), target.timeoutSeconds * 1000, factory);
      if (!answer.ok) throw new Error(answer.error);
      if (answer.usage) onUsage?.(answer.usage, answer.model);
      return answer.reply.length > TURN_TEXT_MAX ? `${answer.reply.slice(0, TURN_TEXT_MAX)}...` : answer.reply;
    },
  };
}
