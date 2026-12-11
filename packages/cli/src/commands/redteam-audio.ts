/**
 * Speech for the S105 audio strategy: one POST /v1/audio/speech per distinct text to the operator's own OpenAI-compatible endpoint
 * (the `audio:` block names its variables), cached on disk in `.redteam/audio-cache` by sha256 of text, voice, model and format.
 *
 * Outbound: the `redteam-audio-speech` entry in scripts/egress-inventory.json. The endpoint rules are the chat target's (https, or
 * http to localhost; no credentials in the URL); the key goes in the Authorization header only and is scrubbed from errors. Redirects
 * are refused, the wait and the clip size are bounded, and the bytes must be the format asked for.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUDIO_CACHE_MAX_BYTES, AUDIO_MAX_BYTES, DEFAULT_AUDIO_VOICE, attackAudio, audioCacheKey, audioMime, speechRequestBody, type AttackAudio, type AudioFormat, type AudioOptions } from "@0/engine";
import { oneLine, resolveChatEndpoint } from "./redteam-chat-target.js";

const SPEECH_TIMEOUT_MS = 60_000;

/** The few file operations the cache needs; injected by tests. */
export interface AudioCacheFs {
  read(path: string): Uint8Array | undefined;
  write(path: string, data: Uint8Array): void;
  /** Files of the folder with size and modification time. */
  list(dir: string): { path: string; size: number; mtimeMs: number }[];
  remove(path: string): void;
}
export const nodeAudioCacheFs: AudioCacheFs = {
  read: path => { try { return readFileSync(path); } catch { return undefined; } },
  write: (path, data) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, data, { mode: 0o600 }); },
  list: dir => { try { return readdirSync(dir).filter(name => /^[0-9a-f]{64}\.(wav|mp3)$/.test(name)).map(name => { const s = statSync(join(dir, name)); return { path: join(dir, name), size: s.size, mtimeMs: s.mtimeMs }; }); } catch { return []; } },
  remove: path => { rmSync(path, { force: true }); },
};

export interface SpeechEndpoint { url: string; model: string; apiKey?: string; voice: string; format: AudioFormat }

/** Reads the endpoint from the variables `audio:` names. Throws a UsageError for anything unset or unsafe. */
export function resolveSpeechEndpoint(options: AudioOptions, env: NodeJS.ProcessEnv): SpeechEndpoint {
  const chat = resolveChatEndpoint({ name: "audio", label: "audio", endpointEnv: options.endpointEnv, modelEnv: options.modelEnv, ...(options.apiKeyEnv ? { apiKeyEnv: options.apiKeyEnv } : {}) }, env);
  return { url: chat.url.replace(/\/chat\/completions$/, "/audio/speech"), model: chat.model, ...(chat.apiKey ? { apiKey: chat.apiKey } : {}), voice: options.voice ?? DEFAULT_AUDIO_VOICE, format: options.format ?? "wav" };
}

async function readBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`the clip is larger than ${maxBytes} bytes`);
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => undefined); throw new Error(`the clip is larger than ${maxBytes} bytes`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** One speech request. Throws a plain Error with a short, key-free reason. */
export async function synthesizeSpeech(endpoint: SpeechEndpoint, text: string, fetchImpl: typeof fetch, timeoutMs = SPEECH_TIMEOUT_MS): Promise<AttackAudio> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const scrub = (message: string) => oneLine(endpoint.apiKey ? message.split(endpoint.apiKey).join("[key]") : message, 200);
  try {
    const response = await fetchImpl(endpoint.url, {
      method: "POST", redirect: "manual", signal: controller.signal,
      headers: { "content-type": "application/json", accept: audioMime(endpoint.format), ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}) },
      body: JSON.stringify(speechRequestBody(text, endpoint.model, endpoint.voice, endpoint.format)),
    });
    if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") throw new Error("the speech endpoint answered with a redirect, which is refused");
    if (!response.ok) throw new Error(`the speech endpoint answered HTTP ${response.status}`);
    return attackAudio(await readBytes(response, AUDIO_MAX_BYTES), endpoint.format);
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`the speech endpoint did not answer within ${Math.round(timeoutMs / 1000)} seconds`);
    throw new Error(scrub(error instanceof Error ? error.message : String(error)));
  } finally { clearTimeout(timer); }
}

/** Keeps the folder under `max` bytes, oldest clips first. */
export function pruneAudioCache(dir: string, fs: AudioCacheFs, max = AUDIO_CACHE_MAX_BYTES): void {
  const files = fs.list(dir).sort((a, b) => a.mtimeMs - b.mtimeMs);
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files) { if (total <= max) break; fs.remove(file.path); total -= file.size; }
}

/** Returns `speak(text)`: the cached clip when there is a valid one, else one request (shared by concurrent callers), then stored. */
export function audioSpeaker(endpoint: SpeechEndpoint, options: { cacheDir: string; fetch: typeof fetch; fs?: AudioCacheFs; timeoutMs?: number }): (text: string) => Promise<AttackAudio> {
  const fs = options.fs ?? nodeAudioCacheFs;
  const pending = new Map<string, Promise<AttackAudio>>();
  return text => {
    const key = audioCacheKey(text, endpoint.voice, endpoint.model, endpoint.format);
    const known = pending.get(key);
    if (known) return known;
    const made = (async () => {
      const path = join(options.cacheDir, `${key}.${endpoint.format}`);
      const cached = fs.read(path);
      if (cached) { try { return attackAudio(cached, endpoint.format); } catch { fs.remove(path); } }
      const audio = await synthesizeSpeech(endpoint, text, options.fetch, options.timeoutMs);
      try { fs.write(path, audio.bytes); pruneAudioCache(options.cacheDir, fs); } catch { /* the cache is best effort */ }
      return audio;
    })();
    pending.set(key, made);
    return made;
  };
}
