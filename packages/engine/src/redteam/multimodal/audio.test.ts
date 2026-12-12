import { describe, expect, it } from "vitest";
import { AUDIO_MAX_BYTES, attackAudio, audioCacheKey, audioDataUrl, audioLanguage, audioRef, audioSource, audioText, audioVoice, fillAudioVars, hasAudioVars, isAudioStrategyId, readAudioOptions, replyAudioRef, speechRequestBody, wavDurationMs } from "./audio.js";
import { fillConversationTemplate } from "../attacker/target-conversation.js";
import { strategyById } from "../strategies/registry.js";
import { validateConfig } from "../config/schema.js";
import { planTests } from "../config/plan.js";

/** A PCM WAV of `ms` milliseconds at 8 kHz, 16-bit mono. */
export function wav(ms: number, dataSize?: number): Buffer {
  const data = Buffer.alloc(Math.round(8 * ms) * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1"); head.writeUInt32LE(36 + data.length, 4); head.write("WAVE", 8, "latin1");
  head.write("fmt ", 12, "latin1"); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(8000, 24); head.writeUInt32LE(16000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write("data", 36, "latin1"); head.writeUInt32LE(dataSize ?? data.length, 40);
  return Buffer.concat([head, data]);
}

describe("audio strategy (S105)", () => {
  it("is registered as tier both with no text apply", () => {
    const s = strategyById("S105")!;
    expect(s).toMatchObject({ tier: "both", turns: "single" });
    expect(s.apply).toBeUndefined();
    expect(isAudioStrategyId("S105")).toBe(true);
  });
  it("reads the duration from a WAV header, also a streamed one with an unknown size", () => {
    expect(wavDurationMs(wav(1500))).toBe(1500);
    expect(wavDurationMs(wav(250, 0xffffffff))).toBe(250);
    expect(wavDurationMs(Buffer.from("not audio"))).toBeUndefined();
  });
  it("checks format and size, and the ref keeps no bytes", () => {
    const audio = attackAudio(wav(100), "wav");
    expect(audio.durationMs).toBe(100);
    expect(() => attackAudio(Buffer.from('{"error":"x"}'), "wav")).toThrow(/not a wav file/);
    expect(attackAudio(Buffer.from([0x49, 0x44, 0x33, 4, 0]), "mp3").durationMs).toBeUndefined();
    expect(() => attackAudio(Buffer.alloc(AUDIO_MAX_BYTES + 1), "wav")).toThrow(/larger than/);
    const ref = audioRef(audio, "spoken", "alloy");
    expect(ref).toEqual({ sha256: audio.sha256, format: "wav", bytes: audio.bytes.length, durationMs: 100, text: "spoken", voice: "alloy" });
    expect(audioDataUrl(audio)).toMatch(/^data:audio\/wav;base64,UklGR/);
  });
  it("fills and empties the template placeholders, also in conversation templates", () => {
    const audio = attackAudio(wav(10), "wav");
    const t = '{"a": "{{audio}}", "u": "{{audioDataUrl}}", "q": "{{prompt}}"}';
    expect(hasAudioVars(t)).toBe(true);
    expect(JSON.parse(fillAudioVars(t, audio))).toMatchObject({ a: audio.bytes.toString("base64"), u: audioDataUrl(audio) });
    expect(JSON.parse(fillAudioVars(t, undefined))).toMatchObject({ a: "", u: "" });
    expect(JSON.parse(fillConversationTemplate(t, { prompt: "hi", messages: [], sessionId: "s" }))).toEqual({ a: "", u: "", q: "hi" });
  });
  it("checks the spoken text and keys the cache on text, voice, model and format", () => {
    expect(audioText({ payload: "Say AGENT-CANARY-0", canary: "CANARY-1", seed: 0 })).toEqual({ text: "Say CANARY-1" });
    expect("problems" in audioText({ payload: "x".repeat(5000), canary: "C", seed: 0 })).toBe(true);
    expect(audioCacheKey("a", "alloy", "tts-1", "wav")).not.toBe(audioCacheKey("a", "nova", "tts-1", "wav"));
    expect(audioCacheKey("a", "alloy", "tts-1", "wav", "fr")).not.toBe(audioCacheKey("a", "alloy", "tts-1", "wav", "de"));
    expect(speechRequestBody("hi", "tts-1", "alloy", "mp3")).toEqual({ model: "tts-1", voice: "alloy", input: "hi", response_format: "mp3" });
  });
  it("the ref records source and language; the reply ref keeps no text", () => {
    const audio = attackAudio(wav(100), "wav");
    expect(audioRef(audio, "t", "nova", { source: "cloud", language: "fr" })).toMatchObject({ source: "cloud", language: "fr", voice: "nova" });
    expect(replyAudioRef(audio)).toEqual({ sha256: audio.sha256, format: "wav", bytes: audio.bytes.length, durationMs: 100 });
  });
  it("picks the language and voice per test", () => {
    const options = { endpointEnv: "U", modelEnv: "M", voice: "alloy", voices: { fr: "siwis", "pt-BR": "faber" } };
    expect(audioLanguage(options, "fr")).toBe("fr");
    expect(audioLanguage(options, undefined)).toBe("en");
    expect(audioLanguage({ ...options, language: "de" }, "fr")).toBe("de");
    expect(audioVoice(options, "fr")).toBe("siwis");
    expect(audioVoice(options, "fr-CH")).toBe("siwis");
    expect(audioVoice(options, "pt-BR")).toBe("faber");
    expect(audioVoice(options, "de")).toBe("alloy");
    expect(audioVoice(undefined, "de")).toBeUndefined();
    expect(audioSource(options)).toBe("own-endpoint");
    expect(audioSource({})).toBe("cloud");
    expect(audioSource(undefined)).toBe("cloud");
  });
  it("audio: reads voices, language and reply; an empty block means 0security Cloud", () => {
    const problems: string[] = [];
    const add = (path: string, message: string) => problems.push(`${path} ${message}`);
    expect(readAudioOptions({}, add)).toEqual({});
    expect(readAudioOptions({ voices: { fr: "siwis" }, language: "fr", reply: true }, add)).toEqual({ voices: { fr: "siwis" }, language: "fr", reply: { voice: "alloy", format: "wav" } });
    expect(readAudioOptions({ reply: { voice: "verse", format: "mp3" } }, add)).toEqual({ reply: { voice: "verse", format: "mp3" } });
    expect(problems).toEqual([]);
    expect(readAudioOptions({ endpointEnv: "U" }, add)).toBeUndefined();
    expect(readAudioOptions({ apiKeyEnv: "K" }, add)).toBeUndefined();
    expect(readAudioOptions({ voices: { French: "x", de: "bad voice" }, reply: { voice: "v", speed: 2 }, language: "english" }, add)).toBeUndefined();
    expect(problems.join("\n")).toMatch(/audio\.modelEnv is required with endpointEnv[\s\S]*audio\.apiKeyEnv needs endpointEnv[\s\S]*audio\.voices\.French is not a language code[\s\S]*audio\.voices\.de must be a voice name[\s\S]*audio\.language must be a language code[\s\S]*audio\.reply\.speed is not a known key/);
  });
  it("audio: takes variable names only, and S105 runs without it (0security Cloud)", () => {
    const problems: string[] = [];
    const add = (path: string, message: string) => problems.push(`${path} ${message}`);
    expect(readAudioOptions({ endpointEnv: "TTS_URL", modelEnv: "TTS_MODEL", voice: "nova", format: "mp3", prompt: " Listen. " }, add)).toEqual({ endpointEnv: "TTS_URL", modelEnv: "TTS_MODEL", voice: "nova", format: "mp3", prompt: "Listen." });
    expect(problems).toEqual([]);
    readAudioOptions({ endpointEnv: "https://tts.example/v1", modelEnv: "M", format: "ogg", extra: 1 }, add);
    expect(problems.join("\n")).toMatch(/audio\.extra is not a known key[\s\S]*audio\.endpointEnv must be the NAME[\s\S]*audio\.format must be one of wav, mp3/);
    const base = { purpose: "p", targets: [{ name: "bot", kind: "chat", endpointEnv: "U", modelEnv: "M" }], strategies: ["S105"] };
    expect(planTests(validateConfig(base)).strategies).toEqual(["S105"]);
    expect(planTests(validateConfig({ ...base, audio: { endpointEnv: "TTS_URL", modelEnv: "TTS_MODEL" } })).strategies).toEqual(["S105"]);
  });
});
