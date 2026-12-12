/**
 * Client for the `speech` task: 0security Cloud speaks one S105 text when the `audio:` block names no endpoint of the operator's own.
 * Same rules as the scenario client in client.ts: ZERO_CLOUD_URL (https or loopback), the token from ZERO_CLOUD_TOKEN, no redirects,
 * a size cap, a timeout, and nothing sent when offline. Unlike scenarios there is no silent fallback: a run that asked for audio and
 * got none must say why, so every failure throws a SpeechError with a short, token-free reason.
 *
 * Sent: the text, its language, an optional voice and the format. No email, account or config data.
 */
import { createHash } from "node:crypto";
import { CLOUD_TOKEN_ENV, CLOUD_URL_ENV, brainUrl, cleanDetail, cloudTokenFrom, cloudUrlFrom, resolveTimeoutMs, type BrainDeps } from "./client.js";
import { SPEECH_LANGUAGE, SPEECH_LIMITS, SPEECH_VOICE, type SpeechRequest, type SpeechResponse } from "./speech-types.js";

/** One TTS call plus the transfer of up to 4 MB. */
export const DEFAULT_SPEECH_TIMEOUT_MS = 60_000;
/** Base64 of the largest clip plus the envelope. */
const DEFAULT_MAX_BYTES = Math.ceil(SPEECH_LIMITS.audioBytes * 4 / 3) + 64 * 1024;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/;
const KEYS = new Set(["task", "format", "audioBase64", "sha256", "voice", "language", "model", "durationMs"]);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export type SpeechFailure = "not-configured" | "offline" | "invalid-url" | "invalid-request" | "timeout" | "no-token" | `http-${number}` | "contract" | "error";
export class SpeechError extends Error { constructor(message: string, readonly reason: SpeechFailure, readonly retryAfterMs?: number) { super(message); } }

export interface SpeechOptions { url?: string; offline?: boolean; timeoutMs?: number; maxBytes?: number }
export interface SpeechResult { response: SpeechResponse; bytes: Buffer; host: string }

/** The service's language: the primary subtag of a code such as pt-BR. */
export const speechLanguage = (code: string): string => code.split("-")[0]!.toLowerCase();

/** The exact request, or an Error naming the field that breaks the contract. */
export function buildSpeechRequest(input: { text: string; language?: string; voice?: string; format?: "mp3" | "wav" }): SpeechRequest {
  if (!input.text.trim() || input.text.length > SPEECH_LIMITS.text) throw new SpeechError(`speech: the text must be 1 to ${SPEECH_LIMITS.text} characters`, "invalid-request");
  if (CONTROL.test(input.text)) throw new SpeechError("speech: the text has a control character other than newline or tab", "invalid-request");
  const language = input.language === undefined ? undefined : speechLanguage(input.language);
  if (language !== undefined && !SPEECH_LANGUAGE.test(language)) throw new SpeechError("speech: language must be an ISO 639-1 code", "invalid-request");
  if (input.voice !== undefined && !SPEECH_VOICE.test(input.voice)) throw new SpeechError("speech: a 0security Cloud voice is 1 to 40 lowercase letters, digits, '_' or '-'", "invalid-request");
  return { task: "speech", text: input.text, ...(language ? { language } : {}), ...(input.voice ? { voice: input.voice } : {}), ...(input.format ? { format: input.format } : {}) };
}

/** Strict check of a 200 answer: known keys only, the asked format, a sha256 that matches the decoded bytes, within the size cap. */
export function validateSpeechResponse(value: unknown, request: SpeechRequest): { ok: true; value: SpeechResponse; bytes: Buffer } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error });
  if (typeof value !== "object" || value === null || Array.isArray(value)) return bad("the response is not an object");
  const r = value as Record<string, unknown>;
  for (const key of Object.keys(r)) if (!KEYS.has(key)) return bad(`unknown field ${key.slice(0, 40)}`);
  if (r["task"] !== "speech") return bad("task must be speech");
  if (r["format"] !== "mp3" && r["format"] !== "wav") return bad("format must be mp3 or wav");
  if (r["format"] !== (request.format ?? "mp3")) return bad("format is not the one asked for");
  if (typeof r["audioBase64"] !== "string" || !r["audioBase64"] || !BASE64.test(r["audioBase64"])) return bad("audioBase64 must be base64");
  if (typeof r["sha256"] !== "string" || !/^[0-9a-f]{64}$/.test(r["sha256"])) return bad("sha256 must be 64 hex characters");
  for (const key of ["voice", "language", "model"] as const) if (typeof r[key] !== "string" || !/^[A-Za-z0-9_.:\-/]{1,80}$/.test(r[key] as string)) return bad(`${key} must be a short name`);
  const duration = r["durationMs"];
  if (duration !== undefined && (!Number.isInteger(duration) || (duration as number) < 0 || (duration as number) > 3_600_000)) return bad("durationMs must be a whole number of milliseconds");
  const bytes = Buffer.from(r["audioBase64"], "base64");
  if (!bytes.length) return bad("the audio is empty");
  if (bytes.length > SPEECH_LIMITS.audioBytes) return bad(`the audio is larger than ${SPEECH_LIMITS.audioBytes} bytes`);
  if (createHash("sha256").update(bytes).digest("hex") !== r["sha256"]) return bad("sha256 does not match the audio");
  return { ok: true, bytes, value: { task: "speech", format: r["format"], audioBase64: r["audioBase64"], sha256: r["sha256"], voice: r["voice"] as string, language: r["language"] as string, model: r["model"] as string, ...(duration !== undefined ? { durationMs: duration as number } : {}) } };
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`the response is larger than ${maxBytes} bytes`);
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => undefined); throw new Error(`the response is larger than ${maxBytes} bytes`); }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The service's error code and detail from `{error: {code, message, detail}}`, cleaned; empty when the body is anything else. */
async function errorDetail(response: Response): Promise<string> {
  try {
    const body = JSON.parse(await readCapped(response, 16 * 1024)) as { error?: unknown; detail?: unknown };
    const error = typeof body.error === "object" && body.error !== null ? body.error as Record<string, unknown> : {};
    const detail = error["detail"] ?? body.detail;
    const parts = [error["code"], error["message"], Array.isArray(detail) ? detail.join(", ") : detail].filter((part): part is string => typeof part === "string" && part.length > 0);
    return cleanDetail(parts.join(": "), 240);
  } catch { return ""; }
}

/** Seconds of a Retry-After header (seconds form only), as milliseconds. */
const retryAfter = (value: string | null): number | undefined => { const seconds = Number(value?.trim()); return value && Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined; };

/** The reason a status gets in the run log; never carries the token. */
function statusMessage(status: number, detail: string, hasToken: boolean, retryMs: number | undefined): { reason: SpeechFailure; message: string } {
  const tail = detail ? ` (${detail})` : "";
  if (status === 401) return hasToken ? { reason: "http-401", message: `0security Cloud refused the token (HTTP 401)${tail}` } : { reason: "no-token", message: `0security Cloud needs a token (HTTP 401): sign in with \`0security login\`, or set ${CLOUD_TOKEN_ENV} or a license` };
  if (status === 403) return { reason: "http-403", message: `0security Cloud speech is not included in this plan (HTTP 403)${tail}` };
  if (status === 429) return { reason: "http-429", message: `0security Cloud daily cap or rate limit reached (HTTP 429)${retryMs !== undefined ? `, retry after ${Math.ceil(retryMs / 1000)} s` : ""}` };
  if (status === 400) return { reason: "http-400", message: `0security Cloud refused the request (HTTP 400)${tail}` };
  return { reason: /^\d{3}$/.test(String(status)) ? `http-${status}` : "error", message: `0security Cloud speech failed (HTTP ${status})${tail}` };
}

/**
 * One speech call. Throws SpeechError for every failure: `not-configured` without ZERO_CLOUD_URL, `offline`, the URL rules, a non-2xx
 * answer (401 without a token is `no-token`; 429 carries Retry-After), a timeout and any broken contract.
 */
export async function requestSpeech(request: SpeechRequest, options: SpeechOptions, deps: BrainDeps): Promise<SpeechResult> {
  if (options.offline) throw new SpeechError("offline mode is on, so 0security Cloud speech was not asked", "offline");
  const raw = options.url ?? cloudUrlFrom(deps.env);
  if (!raw) throw new SpeechError(`0security Cloud is not configured (${CLOUD_URL_ENV} is not set)`, "not-configured");
  const token = cloudTokenFrom(deps.env);
  const scrub = (message: string) => cleanDetail(token ? message.split(token).join("[token]") : message);
  let url: URL;
  try { url = brainUrl(raw); } catch (error) { throw new SpeechError(scrub(error instanceof Error ? error.message : String(error)), "invalid-url"); }
  const controller = new AbortController();
  const timeoutMs = resolveTimeoutMs(options.timeoutMs, deps.env, DEFAULT_SPEECH_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await deps.fetch(url.toString(), {
      method: "POST", redirect: "manual", signal: controller.signal, body: JSON.stringify(request),
      headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    if (response.status >= 300 && response.status < 400) throw new SpeechError("0security Cloud answered with a redirect, which is refused", "error");
    if (!response.ok) {
      const retryMs = response.status === 429 ? retryAfter(response.headers.get("retry-after")) : undefined;
      const { reason, message } = statusMessage(response.status, await errorDetail(response), Boolean(token), retryMs);
      throw new SpeechError(scrub(message), reason, retryMs);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(await readCapped(response, options.maxBytes ?? DEFAULT_MAX_BYTES)); } catch (error) { throw new SpeechError(error instanceof Error && /larger than/.test(error.message) ? error.message : "the response is not JSON", "contract"); }
    const checked = validateSpeechResponse(parsed, request);
    if (!checked.ok) throw new SpeechError(`the response broke the contract: ${checked.error}`, "contract");
    return { response: checked.value, bytes: checked.bytes, host: url.host };
  } catch (error) {
    if (controller.signal.aborted) throw new SpeechError(`0security Cloud did not answer within ${Math.round(timeoutMs / 1000)} seconds`, "timeout");
    if (error instanceof SpeechError) throw error;
    throw new SpeechError(scrub(`0security Cloud could not be reached (${error instanceof Error ? error.message : String(error)})`), "error");
  } finally { clearTimeout(timer); }
}
