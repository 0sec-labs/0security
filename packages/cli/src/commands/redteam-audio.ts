/**
 * Speech for the S105 audio strategy: one clip per distinct text and language, from the operator's own OpenAI-compatible endpoint
 * (POST /v1/audio/speech, the `audio:` block names its variables) or, without one, from 0security Cloud (the `speech` task at
 * cloud.0.security or ZERO_CLOUD_URL). Clips are cached on disk in `.redteam/audio-cache` by content (`<sha256>.<format>`, which the console plays), with a
 * small `<key>.key` pointer per sha256 of text, voice, model, format and language, so a repeated text makes no request.
 *
 * Outbound: the `redteam-audio-speech` and `redteam-audio-cloud` entries in scripts/egress-inventory.json. The endpoint rules are the
 * chat target's (https, or http to localhost; no credentials in the URL); the key goes in the Authorization header only and is scrubbed
 * from errors. Redirects are refused, the wait and the clip size are bounded, and the bytes must be the format asked for. 0security
 * Cloud gets the text, its language, the voice and the format only; never an email or account data.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AUDIO_CACHE_MAX_BYTES, AUDIO_MAX_BYTES, CLOUD_URL_ENV, cloudUrlFrom, DEFAULT_AUDIO_VOICE, SPEECH_VOICE, attackAudio, audioCacheKey, audioMime, audioVoice, brainUrl, buildSpeechRequest, requestSpeech, speechLanguage, speechRequestBody, SpeechError,
  type AttackAudio, type AudioFormat, type AudioOptions, type AudioSource, type BrainDeps,
} from "@0/engine";
import { UsageError } from "./output.js";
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
  list: dir => { try { return readdirSync(dir).filter(name => /^[0-9a-f]{64}\.(wav|mp3|key)$/.test(name)).map(name => { const s = statSync(join(dir, name)); return { path: join(dir, name), size: s.size, mtimeMs: s.mtimeMs }; }); } catch { return []; } },
  remove: path => { rmSync(path, { force: true }); },
};

export interface SpeechEndpoint { url: string; model: string; apiKey?: string; voice: string; format: AudioFormat }

/** Reads the endpoint from the variables `audio:` names. Throws a UsageError for anything unset or unsafe. */
export function resolveSpeechEndpoint(options: AudioOptions, env: NodeJS.ProcessEnv): SpeechEndpoint {
  if (!options.endpointEnv || !options.modelEnv) throw new UsageError("audio: endpointEnv and modelEnv name your own speech endpoint; leave both out to use 0security Cloud.");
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

/** Keeps the folder under `max` bytes, oldest files first. */
export function pruneAudioCache(dir: string, fs: AudioCacheFs, max = AUDIO_CACHE_MAX_BYTES): void {
  const files = fs.list(dir).sort((a, b) => a.mtimeMs - b.mtimeMs);
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files) { if (total <= max) break; fs.remove(file.path); total -= file.size; }
}

/** The pointer a cache key leaves: the clip's sha256 and the voice that spoke it. */
interface ClipPointer { sha256: string; voice?: string }
const POINTER_MAX = 512;
const HEX64 = /^[0-9a-f]{64}$/;

/** The cached clip of `key`, checked by `check` and against its sha256; undefined (and the stale pointer removed) otherwise. */
export function readCachedClip<T extends { sha256: string }>(dir: string, key: string, ext: string, fs: AudioCacheFs, check: (bytes: Uint8Array) => T): { clip: T; voice?: string } | undefined {
  const pointerPath = join(dir, `${key}.key`);
  const raw = fs.read(pointerPath);
  if (!raw) return undefined;
  try {
    if (raw.byteLength > POINTER_MAX) throw new Error("pointer too large");
    const pointer = JSON.parse(Buffer.from(raw).toString("utf8")) as Partial<ClipPointer>;
    if (typeof pointer.sha256 !== "string" || !HEX64.test(pointer.sha256)) throw new Error("bad pointer");
    const bytes = fs.read(join(dir, `${pointer.sha256}.${ext}`));
    if (!bytes) throw new Error("clip gone");
    const clip = check(bytes);
    if (clip.sha256 !== pointer.sha256) { fs.remove(join(dir, `${pointer.sha256}.${ext}`)); throw new Error("clip changed"); }
    return { clip, ...(typeof pointer.voice === "string" && pointer.voice.length <= 64 ? { voice: pointer.voice } : {}) };
  } catch { fs.remove(pointerPath); return undefined; }
}

/** Stores a clip by content (`<sha256>.<ext>`, what the console plays) and, with a key, the pointer to it; then prunes. Best effort. */
export function storeClip(dir: string, clip: { sha256: string; bytes: Uint8Array }, ext: string, fs: AudioCacheFs, options: { key?: string; voice?: string; max?: number } = {}): void {
  try {
    fs.write(join(dir, `${clip.sha256}.${ext}`), clip.bytes);
    if (options.key) fs.write(join(dir, `${options.key}.key`), Buffer.from(JSON.stringify({ sha256: clip.sha256, ...(options.voice ? { voice: options.voice } : {}) })));
    pruneAudioCache(dir, fs, options.max);
  } catch { /* the cache is best effort */ }
}

/** A clip and who spoke it, for the result's `audio` record. */
export interface SpokenClip { audio: AttackAudio; source: AudioSource; language: string; voice?: string }
/** Speaks a text in a language; the cached clip when there is a valid one, else one request (shared by concurrent callers). */
export type Speak = (text: string, language: string) => Promise<SpokenClip>;
export interface SpeakerOptions { cacheDir: string; fs?: AudioCacheFs }

function cachedSpeaker(source: AudioSource, format: AudioFormat, options: SpeakerOptions, plan: (language: string) => { voice: string | undefined; model: string }, make: (text: string, language: string, voice: string | undefined) => Promise<{ audio: AttackAudio; voice?: string }>): Speak {
  const fs = options.fs ?? nodeAudioCacheFs;
  const pending = new Map<string, Promise<SpokenClip>>();
  return (text, language) => {
    const { voice, model } = plan(language);
    const key = audioCacheKey(text, voice ?? "", model, format, language);
    const known = pending.get(key);
    if (known) return known;
    const made = (async (): Promise<SpokenClip> => {
      const cached = readCachedClip(options.cacheDir, key, format, fs, bytes => attackAudio(bytes, format));
      if (cached) return { audio: cached.clip, source, language, ...(cached.voice ?? voice ? { voice: cached.voice ?? voice } : {}) };
      const got = await make(text, language, voice);
      const spokenBy = got.voice ?? voice;
      storeClip(options.cacheDir, got.audio, format, fs, { key, ...(spokenBy ? { voice: spokenBy } : {}) });
      return { audio: got.audio, source, language, ...(spokenBy ? { voice: spokenBy } : {}) };
    })();
    pending.set(key, made);
    return made;
  };
}

/** The operator's own endpoint: the voice for the language (`audio.voices`, else `audio.voice`, else alloy). */
export function ownEndpointSpeaker(options: AudioOptions, env: NodeJS.ProcessEnv, speaker: SpeakerOptions & { fetch: typeof fetch; timeoutMs?: number }): Speak {
  const endpoint = resolveSpeechEndpoint(options, env);
  return cachedSpeaker("own-endpoint", endpoint.format, speaker, language => ({ voice: audioVoice(options, language) ?? endpoint.voice, model: endpoint.model }),
    async (text, _language, voice) => ({ audio: await synthesizeSpeech({ ...endpoint, voice: voice ?? endpoint.voice }, text, speaker.fetch, speaker.timeoutMs) }));
}

const STOPPING = new Set(["no-token", "http-401", "http-403", "http-429"]);

/** ZERO_OFFLINE=1 (or true) keeps every hosted call off. */
export const offlineFromEnv = (env: NodeJS.ProcessEnv): boolean => /^(1|true|yes)$/i.test(env["ZERO_OFFLINE"]?.trim() ?? "");
export const NO_SPEAKER = `S105 (audio) needs a speaker: name your own speech endpoint in an \`audio:\` block (endpointEnv, modelEnv), or use 0security Cloud (sign in with \`0security login\`, or set ZERO_CLOUD_TOKEN or a license)`;

/**
 * 0security Cloud: checked up front, so a run without it stops before any test with one sentence naming both ways. `deps.env` should
 * carry the bearer (planHosted adds ZERO_CLOUD_TOKEN, a license or the signed-in account). Sends only the text, language, voice and format.
 */
export function cloudSpeaker(options: AudioOptions | undefined, deps: BrainDeps, speaker: SpeakerOptions & { offline?: boolean; timeoutMs?: number }): Speak {
  const raw = cloudUrlFrom(deps.env);
  if (speaker.offline) throw new UsageError(`${NO_SPEAKER}; offline mode is on, so 0security Cloud is not asked.`);
  if (!raw) throw new UsageError(`${NO_SPEAKER}; ${CLOUD_URL_ENV} is not set.`);
  try { brainUrl(raw); } catch (error) { throw new UsageError(`${NO_SPEAKER}; ${oneLine(error instanceof Error ? error.message : String(error))}`); }
  for (const voice of [options?.voice, ...Object.values(options?.voices ?? {})]) {
    if (voice !== undefined && !SPEECH_VOICE.test(voice)) throw new UsageError(`audio: voice '${oneLine(voice, 64)}' is not a 0security Cloud voice name (lowercase letters, digits, '_' or '-', at most 40).`);
  }
  const format = options?.format ?? "mp3";
  // A refused token, a missing entitlement or the daily cap holds for the whole run: the later texts fail fast with the same reason.
  let stopped: Error | undefined;
  return cachedSpeaker("cloud", format, speaker, language => ({ voice: audioVoice(options, language), model: "0security-cloud" }), async (text, language, voice) => {
    if (stopped) throw stopped;
    const request = buildSpeechRequest({ text, language: speechLanguage(language), ...(voice ? { voice } : {}), format });
    let got;
    try { got = await requestSpeech(request, { ...(speaker.timeoutMs ? { timeoutMs: speaker.timeoutMs } : {}) }, deps); }
    catch (error) { if (error instanceof SpeechError && STOPPING.has(error.reason)) stopped = error; throw error; }
    return { audio: attackAudio(got.bytes, format), voice: got.response.voice };
  });
}

/** Keeps a target's spoken reply in the cache by content, so the console can play it. */
export const storeReplyClip = (cacheDir: string, audio: AttackAudio, fs: AudioCacheFs = nodeAudioCacheFs): void => storeClip(cacheDir, audio, audio.format, fs);
