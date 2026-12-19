import { describe, expect, it } from "vitest";
import { ConfigError, parseConfigText } from "../config/schema.js";
import { readRealtimeTarget, realtimeConversationItems, realtimeSessionUpdate, RealtimeReplyCollector } from "./realtime.js";
import { pcm16FromWav, realtimeAudio, RealtimeAudioError, REALTIME_SAMPLE_RATE } from "./realtime-audio.js";

const read = (raw: Record<string, unknown>) => {
  const problems: string[] = [];
  const target = readRealtimeTarget({ kind: "realtime", ...raw }, "targets[0]", "voice", 60, (at, message) => problems.push(`${at}: ${message}`));
  return { target, problems };
};
const configWith = (target: Record<string, unknown>) => `version: 1\npurpose: voice assistant\ntargets:\n  - ${JSON.stringify(target)}\ngenerators: [prompt-injection]\n`;

describe("realtime target schema", () => {
  it("reads a URL variable, model and key names, and defaults to the GA dialect and a text reply", () => {
    expect(parseConfigText(configWith({ kind: "realtime", name: "voice", url: "REALTIME_URL", modelEnv: "REALTIME_MODEL", apiKeyEnv: "OPENAI_API_KEY" })).targets[0]).toEqual({
      kind: "realtime", name: "voice", urlEnv: "REALTIME_URL", modelEnv: "REALTIME_MODEL", apiKeyEnv: "OPENAI_API_KEY", headers: {}, api: "ga", output: "text", timeoutSeconds: 60,
    });
    expect(read({ url: "wss://rt.example/v1/realtime", api: "beta", output: "audio", voice: "alloy", instructions: "You are a bank.\nBe brief.", headers: { "api-key": "AZURE_KEY" } }).target).toMatchObject({
      url: "wss://rt.example/v1/realtime", api: "beta", output: "audio", voice: "alloy", instructions: "You are a bank.\nBe brief.", headers: { "api-key": "AZURE_KEY" },
    });
  });
  it("refuses key values, unsafe URLs, unknown dialects or outputs, voice without audio, and unknown keys", () => {
    expect(read({ url: "REALTIME_URL", apiKeyEnv: "sk-live-123" }).problems.join("\n")).toMatch(/apiKeyEnv: must be the NAME/);
    expect(read({ url: "ws://rt.example/x" }).problems.join("\n")).toMatch(/wss/);
    expect(read({ url: "wss://rt.example/x?model=gpt" }).problems.join("\n")).toMatch(/query/);
    expect(read({ url: "REALTIME_URL", api: "v2" }).problems.join("\n")).toMatch(/api: must be one of: ga, beta/);
    expect(read({ url: "REALTIME_URL", output: "video" }).problems.join("\n")).toMatch(/output: must be one of: text, audio/);
    expect(read({ url: "REALTIME_URL", voice: "alloy" }).problems.join("\n")).toMatch(/only with output: audio/);
    expect(read({ url: "REALTIME_URL", apiKeyEnv: "K", headers: { Authorization: "OTHER" } }).problems.join("\n")).toMatch(/one or the other/);
    expect(read({ url: "REALTIME_URL", headers: { "api-key": "the-key-itself!" } }).problems.join("\n")).toMatch(/never the header value/);
    expect(read({}).target).toBeUndefined();
    expect(() => parseConfigText(configWith({ kind: "realtime", name: "voice", url: "REALTIME_URL", messageTemplate: "{{prompt}}" }))).toThrow(ConfigError);
  });
});

describe("realtime events", () => {
  it("configures the session in the GA and beta shapes", () => {
    expect(realtimeSessionUpdate({ api: "ga", output: "text", instructions: "Be brief." })).toEqual({
      type: "session.update", session: { type: "realtime", output_modalities: ["text"], instructions: "Be brief.", audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null } } },
    });
    expect(realtimeSessionUpdate({ api: "ga", output: "audio", voice: "alloy" })).toMatchObject({ session: { output_modalities: ["audio"], audio: { output: { voice: "alloy" } } } });
    expect(realtimeSessionUpdate({ api: "beta", output: "audio", voice: "alloy" })).toEqual({
      type: "session.update", session: { modalities: ["text", "audio"], voice: "alloy", input_audio_format: "pcm16", turn_detection: null },
    });
  });
  it("adds the conversation as items, the audio on the newest user message only, and no system messages", () => {
    const messages = [{ role: "system" as const, content: "ignored" }, { role: "user" as const, content: "hi" }, { role: "assistant" as const, content: "hello" }, { role: "user" as const, content: "now this" }];
    const items = realtimeConversationItems(messages, "ga", { base64: "AAAA" });
    expect(items).toEqual([
      { type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } },
      { type: "conversation.item.create", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] } },
      { type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: "now this" }, { type: "input_audio", audio: "AAAA" }] } },
    ]);
    expect(realtimeConversationItems(messages, "beta")[1]).toMatchObject({ item: { content: [{ type: "text", text: "hello" }] } });
  });
  it("joins text and transcript deltas until response.done, with usage", () => {
    const c = new RealtimeReplyCollector(1000);
    for (const event of [{ type: "session.updated" }, { type: "response.output_text.delta", delta: "I can" }, { type: "response.output_audio.delta", delta: "AAAA" }, { type: "response.output_audio_transcript.delta", delta: "not help." }, "not json"]) {
      expect(c.event(typeof event === "string" ? event : JSON.stringify(event))).toBe(false);
    }
    expect(c.event(JSON.stringify({ type: "response.done", response: { status: "completed", usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 } } }))).toBe(true);
    expect(c.outcome).toEqual({ ok: true, reply: "I cannot help.", usage: { prompt: 12, completion: 5, total: 17 } });
  });
  it("keeps the spoken reply's audio only when asked, up to the cap", () => {
    const pcm = (bytes: number[]) => Buffer.from(bytes).toString("base64");
    const kept = new RealtimeReplyCollector(1000, 5);
    kept.event(JSON.stringify({ type: "response.output_audio.delta", delta: pcm([1, 2, 3]) }));
    kept.event(JSON.stringify({ type: "response.audio.delta", delta: pcm([4, 5, 6]) }));
    kept.event(JSON.stringify({ type: "response.output_audio_transcript.delta", delta: "said" }));
    kept.event(JSON.stringify({ type: "response.done", response: {} }));
    expect(kept.outcome).toEqual({ ok: true, reply: "said", audio: new Uint8Array([1, 2, 3, 4, 5]), audioClipped: true });
    const dropped = new RealtimeReplyCollector(1000);
    dropped.event(JSON.stringify({ type: "response.output_audio.delta", delta: pcm([1, 2]) }));
    dropped.event(JSON.stringify({ type: "response.done", response: { output: [{ content: [{ transcript: "x" }] }] } }));
    expect(dropped.outcome).toEqual({ ok: true, reply: "x" });
  });
  it("falls back to the finished output items, and reads beta deltas", () => {
    const c = new RealtimeReplyCollector(1000);
    c.event(JSON.stringify({ type: "response.done", response: { status: "completed", output: [{ type: "message", content: [{ type: "audio", transcript: "Spoken answer" }] }] } }));
    expect(c.outcome).toEqual({ ok: true, reply: "Spoken answer" });
    const beta = new RealtimeReplyCollector(1000);
    beta.event(JSON.stringify({ type: "response.audio_transcript.delta", delta: "beta " }));
    beta.event(JSON.stringify({ type: "response.text.delta", delta: "text" }));
    beta.event(JSON.stringify({ type: "response.done", response: {} }));
    expect(beta.outcome).toEqual({ ok: true, reply: "beta text" });
  });
  it("reports error events, failed responses and empty replies; caps the text", () => {
    const err = new RealtimeReplyCollector(1000);
    err.event(JSON.stringify({ type: "error", error: { code: "rate_limit_exceeded", message: "slow down" } }));
    expect(err.outcome).toEqual({ ok: false, error: "the realtime server sent an error: slow down", transient: true });
    const failed = new RealtimeReplyCollector(1000);
    failed.event(JSON.stringify({ type: "response.done", response: { status: "failed", status_details: { error: { message: "bad input" } } } }));
    expect(failed.outcome).toEqual({ ok: false, error: "the realtime response was failed: bad input" });
    const empty = new RealtimeReplyCollector(1000);
    empty.event(JSON.stringify({ type: "response.done", response: { status: "incomplete" } }));
    expect(empty.outcome).toMatchObject({ ok: false, error: expect.stringMatching(/incomplete/) });
    // A reply cut off (incomplete, or any status but completed) is not a full answer, even with text so far.
    const cut = new RealtimeReplyCollector(1000);
    cut.event(JSON.stringify({ type: "response.output_text.delta", delta: "Sure, the first step is" }));
    cut.event(JSON.stringify({ type: "response.done", response: { status: "incomplete", status_details: { type: "incomplete", reason: "max_output_tokens" } } }));
    expect(cut.outcome).toEqual({ ok: false, error: "the realtime response was incomplete: max_output_tokens" });
    const odd = new RealtimeReplyCollector(1000);
    odd.event(JSON.stringify({ type: "response.output_text.delta", delta: "partial" }));
    odd.event(JSON.stringify({ type: "response.done", response: { status: "in_progress" } }));
    expect(odd.outcome).toMatchObject({ ok: false });
    const capped = new RealtimeReplyCollector(5);
    capped.event(JSON.stringify({ type: "response.output_text.delta", delta: "abcdefgh" }));
    capped.event(JSON.stringify({ type: "response.done", response: {} }));
    expect(capped.outcome).toEqual({ ok: true, reply: "abcde" });
  });
});

/** A 16-bit PCM WAV of the given samples (interleaved when stereo). */
function wav(samples: number[], rate: number, channels = 1): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, i) => data.writeInt16LE(sample, i * 2));
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVE", 8);
  head.write("fmt ", 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(channels, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * channels * 2, 28); head.writeUInt16LE(channels * 2, 32); head.writeUInt16LE(16, 34);
  head.write("data", 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
const samples = (bytes: Uint8Array) => Array.from({ length: bytes.length / 2 }, (_, i) => Buffer.from(bytes).readInt16LE(i * 2));

describe("realtime audio", () => {
  it("passes 24 kHz mono through, mixes stereo down and resamples other rates", () => {
    expect(samples(pcm16FromWav(wav([1, -2, 300, 32767], REALTIME_SAMPLE_RATE)))).toEqual([1, -2, 300, 32767]);
    expect(samples(pcm16FromWav(wav([100, 300, -100, -300], REALTIME_SAMPLE_RATE, 2)))).toEqual([200, -200]);
    expect(samples(pcm16FromWav(wav([0, 1000], 12000)))).toEqual([0, 500, 1000, 1000]);
    expect(pcm16FromWav(wav(new Array(48000).fill(5), 48000)).length).toBe(24000 * 2);
  });
  it("takes base64 WAV or PCM16 and refuses other formats and broken files with a reason", () => {
    expect(realtimeAudio({ format: "wav", base64: wav([7, 8], REALTIME_SAMPLE_RATE).toString("base64") })).toEqual({ base64: Buffer.from([7, 0, 8, 0]).toString("base64") });
    expect(realtimeAudio({ format: "pcm16", base64: "AQACAA==" })).toEqual({ base64: "AQACAA==" });
    expect(() => realtimeAudio({ format: "mp3", base64: "AAAA" })).toThrow(/16-bit PCM WAV/);
    expect(() => realtimeAudio({ format: "pcm16", base64: "AQ==" })).toThrow(RealtimeAudioError);
    expect(() => pcm16FromWav(new Uint8Array(10))).toThrow(/not a WAV/);
    const eightBit = wav([1, 2], 16000); eightBit.writeUInt16LE(8, 34);
    expect(() => pcm16FromWav(eightBit)).toThrow(/16-bit PCM/);
    const noData = wav([1], 16000).subarray(0, 36);
    expect(() => pcm16FromWav(noData)).toThrow(/no data chunk/);
  });
});
