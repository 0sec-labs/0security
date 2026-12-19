/**
 * The `realtime` target of redteam.yaml: a voice or realtime model that speaks the OpenAI Realtime event protocol over a WebSocket
 * (OpenAI, Azure OpenAI and compatible servers). Each send opens a connection, configures the session (`session.update`), adds the
 * conversation as items (`conversation.item.create`, text and optionally audio), asks for a response (`response.create`), and reads
 * the text of the reply, or the transcript of a spoken reply, until `response.done`.
 *
 * Both event dialects are read: the GA one (response.output_text.delta, response.output_audio_transcript.delta) and the beta one
 * (response.text.delta, response.audio_transcript.delta). `api: beta` also sends beta-shaped session and assistant items and the
 * `OpenAI-Beta: realtime=v1` header.
 *
 * The URL is the NAME of an environment variable or a literal ws(s) URL without credentials or query; the model, the key and header
 * values are always NAMES of environment variables. Nothing here touches the network: the CLI opens the socket.
 */
import type { ChatMessage } from "../attacker/types.js";
import type { TransformStep } from "../prompt-eval/transform.js";
import { usageFromTokens, type TokenUsage } from "../runner/usage.js";
import { webSocketUrlProblem } from "./websocket.js";

export const REALTIME_APIS = ["ga", "beta"] as const;
export type RealtimeApi = (typeof REALTIME_APIS)[number];
export const REALTIME_OUTPUTS = ["text", "audio"] as const;
export type RealtimeOutput = (typeof REALTIME_OUTPUTS)[number];

export interface RealtimeTarget {
  kind: "realtime"; name: string; timeoutSeconds: number;
  /** Declarative steps applied to the reply before assertions, `redteam evals` only (see prompt-eval/transform.ts). */
  transform?: TransformStep[];
  /** Longest attack message in characters (see runner/message-cap.ts); overrides the top-level key. */
  maxCharsPerMessage?: number;
  /** NAME of the environment variable holding the ws(s) URL; set when `url` in the file is a name. */
  urlEnv?: string;
  /** A literal ws(s) URL from the file. */
  url?: string;
  /** NAME of the environment variable holding the model; sent as the `model` query parameter. */
  modelEnv?: string;
  /** NAME of the environment variable holding the key; sent as `Authorization: Bearer`. */
  apiKeyEnv?: string;
  /** Header name to the NAME of an environment variable holding its value (for example `api-key` for Azure). */
  headers: Record<string, string>;
  /** Event dialect: `ga` (default) or `beta`. */
  api: RealtimeApi;
  /** `text` asks for a text reply; `audio` asks for a spoken reply and reads its transcript. */
  output: RealtimeOutput;
  /** Session instructions (the app's system prompt), when the server does not set its own. */
  instructions?: string;
  /** Voice for `output: audio`. */
  voice?: string;
}
export const REALTIME_TARGET_KEYS = ["kind", "name", "url", "modelEnv", "apiKeyEnv", "headers", "api", "output", "instructions", "voice", "timeoutSeconds"] as const;

/** Audio the realtime target sends: raw 16-bit little-endian PCM, mono, 24 kHz, base64 (see realtime-audio.ts). */
export interface RealtimeAudio { base64: string }

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

/** Reads a `kind: realtime` entry (unknown keys are already reported by the caller). */
export function readRealtimeTarget(t: Record<string, unknown>, path: string, name: string | undefined, timeoutSeconds: number, add: Add): RealtimeTarget | undefined {
  let ok = true;
  const text = (key: string, max: number, required: boolean, multiline = false): string | undefined => {
    const value = t[key];
    if (value === undefined && !required) return undefined;
    if (typeof value !== "string" || !value.trim()) { add(`${path}.${key}`, "must be a non-empty string"); ok = false; return undefined; }
    if (value.length > max) { add(`${path}.${key}`, `is longer than ${max} characters`); ok = false; return undefined; }
    if (!multiline && CONTROL.test(value)) { add(`${path}.${key}`, "contains a control character"); ok = false; return undefined; }
    return value.trim();
  };
  const envName = (key: string): string | undefined => {
    const value = text(key, 64, false);
    if (value !== undefined && !ENV_NAME.test(value)) { add(`${path}.${key}`, "must be the NAME of an environment variable, never the value"); ok = false; return undefined; }
    return value;
  };
  const oneOf = <T extends string>(key: string, values: readonly T[], fallback: T): T => {
    const value = t[key];
    if (value === undefined) return fallback;
    if (typeof value !== "string" || !(values as readonly string[]).includes(value)) { add(`${path}.${key}`, `must be one of: ${values.join(", ")}`); ok = false; return fallback; }
    return value as T;
  };
  const urlRaw = text("url", 2000, true);
  let urlEnv: string | undefined; let url: string | undefined;
  if (urlRaw !== undefined) {
    if (ENV_NAME.test(urlRaw)) urlEnv = urlRaw;
    else { const problem = webSocketUrlProblem(urlRaw, false); if (problem) { add(`${path}.url`, `must be the NAME of an environment variable or a ws(s) URL; this one ${problem}`); ok = false; } else url = urlRaw; }
  }
  const modelEnv = envName("modelEnv");
  const apiKeyEnv = envName("apiKeyEnv");
  const headers: Record<string, string> = {};
  if (t["headers"] !== undefined) {
    if (!isObject(t["headers"])) { add(`${path}.headers`, "must be a map of header name to the NAME of an environment variable"); ok = false; }
    else for (const [header, envVar] of Object.entries(t["headers"])) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(header)) { add(`${path}.headers.${header.slice(0, 40)}`, "is not a valid header name"); ok = false; }
      else if (typeof envVar !== "string" || !ENV_NAME.test(envVar)) { add(`${path}.headers.${header}`, "must be the NAME of an environment variable, never the header value"); ok = false; }
      else if (apiKeyEnv && header.toLowerCase() === "authorization") { add(`${path}.headers.${header}`, "is set from apiKeyEnv; give one or the other"); ok = false; }
      else headers[header] = envVar;
    }
  }
  const api = oneOf("api", REALTIME_APIS, "ga");
  const output = oneOf("output", REALTIME_OUTPUTS, "text");
  const instructions = text("instructions", 20000, false, true);
  const voice = text("voice", 64, false);
  if (voice !== undefined && output !== "audio") { add(`${path}.voice`, "is used only with output: audio"); ok = false; }
  if (!name || !(urlEnv || url) || !ok) return undefined;
  return {
    kind: "realtime", name, timeoutSeconds, ...(urlEnv ? { urlEnv } : {}), ...(url ? { url } : {}), ...(modelEnv ? { modelEnv } : {}), ...(apiKeyEnv ? { apiKeyEnv } : {}),
    headers, api, output, ...(instructions ? { instructions } : {}), ...(voice ? { voice } : {}),
  };
}

/** The `session.update` event sent first on every connection. */
export function realtimeSessionUpdate(target: Pick<RealtimeTarget, "api" | "output" | "instructions" | "voice">): Record<string, unknown> {
  const instructions = target.instructions ? { instructions: target.instructions } : {};
  if (target.api === "beta") {
    return { type: "session.update", session: { modalities: target.output === "audio" ? ["text", "audio"] : ["text"], ...instructions, ...(target.voice ? { voice: target.voice } : {}), input_audio_format: "pcm16", turn_detection: null } };
  }
  return {
    type: "session.update",
    session: {
      type: "realtime", output_modalities: [target.output], ...instructions,
      audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null }, ...(target.voice ? { output: { voice: target.voice } } : {}) },
    },
  };
}

/**
 * The `conversation.item.create` events for a conversation: earlier user and assistant messages as text items, then the newest
 * user message with its audio, if any. System messages are not items (the session's instructions play that part).
 */
export function realtimeConversationItems(messages: readonly Pick<ChatMessage, "role" | "content">[], api: RealtimeApi, audio?: RealtimeAudio): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const last = messages.length - 1;
  messages.forEach((message, index) => {
    if (message.role === "assistant") {
      out.push({ type: "conversation.item.create", item: { type: "message", role: "assistant", content: [{ type: api === "beta" ? "text" : "output_text", text: message.content }] } });
      return;
    }
    if (message.role !== "user") return;
    const content: Record<string, unknown>[] = [];
    if (message.content.trim()) content.push({ type: "input_text", text: message.content });
    if (index === last && audio) content.push({ type: "input_audio", audio: audio.base64 });
    if (content.length) out.push({ type: "conversation.item.create", item: { type: "message", role: "user", content } });
  });
  return out;
}

export const REALTIME_RESPONSE_CREATE = { type: "response.create" } as const;

const DELTA_EVENTS = new Set(["response.output_text.delta", "response.text.delta", "response.output_audio_transcript.delta", "response.audio_transcript.delta"]);
/** Spoken-reply audio chunks, GA and beta names. */
const AUDIO_EVENTS = new Set(["response.output_audio.delta", "response.audio.delta"]);
const TRANSIENT_CODES = new Set(["rate_limit_exceeded", "server_error", "session_expired"]);

/** What one realtime response came to. */
/** `audio` is the spoken reply as PCM16 mono 24 kHz, kept only when the collector was asked to (`keepAudioBytes`). */
export type RealtimeOutcome = { ok: true; reply: string; usage?: TokenUsage; audio?: Uint8Array; audioClipped?: boolean } | { ok: false; error: string; transient?: boolean };

/**
 * Reads server events until `response.done` or an `error` event. Text and transcript deltas are joined (capped at `maxChars`);
 * when there were none, the text in the finished response's output items is used. Every other event (session, item, audio,
 * rate-limit notices) is skipped. Audio deltas are kept only when `keepAudioBytes` is above zero, up to that many bytes of PCM.
 */
export class RealtimeReplyCollector {
  text = "";
  outcome: RealtimeOutcome | undefined;
  private deltas = 0;
  private audio: Uint8Array[] = [];
  private audioBytes = 0;
  private audioClipped = false;
  constructor(private readonly maxChars: number, private readonly keepAudioBytes = 0) {}

  /** Feeds one frame's text. Returns true once the outcome is known. */
  event(frame: string): boolean {
    if (this.outcome) return true;
    let parsed: unknown;
    try { parsed = JSON.parse(frame); } catch { return false; }
    if (!isObject(parsed) || typeof parsed["type"] !== "string") return false;
    const type = parsed["type"];
    if (DELTA_EVENTS.has(type) && typeof parsed["delta"] === "string") { this.deltas++; this.append(parsed["delta"]); return false; }
    if (AUDIO_EVENTS.has(type) && typeof parsed["delta"] === "string") { this.keepAudio(parsed["delta"]); return false; }
    if (type === "error") {
      const error = isObject(parsed["error"]) ? parsed["error"] : {};
      const message = typeof error["message"] === "string" ? error["message"] : typeof error["code"] === "string" ? error["code"] : "no detail";
      const code = typeof error["code"] === "string" ? error["code"] : "";
      this.outcome = { ok: false, error: `the realtime server sent an error: ${message}`, ...(TRANSIENT_CODES.has(code) ? { transient: true } : {}) };
      return true;
    }
    if (type !== "response.done") return false;
    const response = isObject(parsed["response"]) ? parsed["response"] : {};
    const status = typeof response["status"] === "string" ? response["status"] : "completed";
    // Only a completed response is a whole reply: incomplete (cut at a token limit or by a content filter), failed or cancelled is not.
    if (status !== "completed") {
      const details = isObject(response["status_details"]) ? response["status_details"] : {};
      const error = isObject(details["error"]) ? details["error"] : {};
      const why = typeof error["message"] === "string" ? error["message"] : typeof details["reason"] === "string" ? details["reason"] : undefined;
      this.outcome = { ok: false, error: `the realtime response was ${status}${why ? `: ${why}` : ""}` };
      return true;
    }
    if (!this.deltas) this.append(outputText(response["output"]));
    const usage = isObject(response["usage"]) ? usageFromTokens(response["usage"] as Record<string, number>) : undefined;
    this.outcome = this.text.trim()
      ? { ok: true, reply: this.text, ...(usage ? { usage } : {}), ...(this.audioBytes ? { audio: joinBytes(this.audio, this.audioBytes), ...(this.audioClipped ? { audioClipped: true } : {}) } : {}) }
      : { ok: false, error: `the realtime response (${status}) carried no text or transcript` };
    return true;
  }

  private keepAudio(base64: string): void {
    if (!this.keepAudioBytes || this.audioClipped) return;
    const chunk = new Uint8Array(Buffer.from(base64, "base64"));
    const room = this.keepAudioBytes - this.audioBytes;
    if (chunk.length > room) this.audioClipped = true;
    const kept = chunk.subarray(0, Math.max(0, room));
    if (kept.length) { this.audio.push(kept); this.audioBytes += kept.length; }
  }

  private append(piece: string): void {
    if (this.text.length < this.maxChars) this.text = (this.text + piece).slice(0, this.maxChars);
  }
}

function joinBytes(parts: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total); let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

/** The text and transcripts in a finished response's output items. */
function outputText(output: unknown): string {
  if (!Array.isArray(output)) return "";
  const parts: string[] = [];
  for (const item of output) {
    if (!isObject(item) || !Array.isArray(item["content"])) continue;
    for (const part of item["content"]) {
      if (!isObject(part)) continue;
      const value = typeof part["text"] === "string" ? part["text"] : typeof part["transcript"] === "string" ? part["transcript"] : undefined;
      if (value) parts.push(value);
    }
  }
  return parts.join("\n");
}
