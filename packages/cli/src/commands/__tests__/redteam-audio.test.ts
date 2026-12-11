import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { attackAudio, createMockJudge, type RedteamResults } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { chatContent } from "../redteam-chat-target.js";
import { acceptsAudio, buildTargetSender } from "../redteam-targets.js";
import { audioSpeaker, pruneAudioCache, resolveSpeechEndpoint, type AudioCacheFs } from "../redteam-audio.js";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";

/** A PCM WAV of `ms` milliseconds at 8 kHz, 16-bit mono, with a marker byte so distinct texts give distinct clips. */
function wav(ms: number, mark = 0): Buffer {
  const data = Buffer.alloc(Math.round(8 * ms) * 2, mark);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1"); head.writeUInt32LE(36 + data.length, 4); head.write("WAVE", 8, "latin1");
  head.write("fmt ", 12, "latin1"); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(8000, 24); head.writeUInt32LE(16000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write("data", 36, "latin1"); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
const memoryFs = () => {
  const files = new Map<string, { data: Uint8Array; mtimeMs: number }>(); let clock = 0;
  const fs: AudioCacheFs = {
    read: p => files.get(p)?.data, write: (p, data) => { files.set(p, { data, mtimeMs: ++clock }); },
    list: dir => [...files].filter(([p]) => p.startsWith(dir)).map(([p, f]) => ({ path: p, size: f.data.byteLength, mtimeMs: f.mtimeMs })), remove: p => { files.delete(p); },
  };
  return { fs, files };
};
const answer = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const clip = wav(500);
const b64 = clip.toString("base64");

describe("audio parts per target", () => {
  it("chat: a text part and an input_audio part", () => {
    const audio = attackAudio(clip, "wav");
    expect(chatContent("Listen.", undefined, audio)).toEqual([{ type: "text", text: "Listen." }, { type: "input_audio", input_audio: { data: b64, format: "wav" } }]);
  });
  it("http and websocket take audio only when their template has the placeholders; anthropic and bedrock never", async () => {
    const seen: unknown[] = [];
    const target = { kind: "http", name: "h", urlEnv: "U", method: "POST", headers: {}, bodyTemplate: '{"q": "{{prompt}}", "a": "{{audio}}", "u": "{{audioDataUrl}}"}', responsePath: "a", timeoutSeconds: 5 } as const;
    const send = buildTargetSender(target, { U: "https://app.test/x" }, { fetch: (async (_u: string, init: RequestInit) => { seen.push(JSON.parse(String(init.body))); return answer({ a: "ok" }); }) as unknown as typeof fetch });
    await send("Listen.", 5000, undefined, attackAudio(clip, "wav"));
    await send("Plain.", 5000);
    expect(seen).toEqual([{ q: "Listen.", a: b64, u: `data:audio/wav;base64,${b64}` }, { q: "Plain.", a: "", u: "" }]);
    expect(acceptsAudio(target)).toBe(true);
    expect(acceptsAudio({ ...target, bodyTemplate: '{"q": "{{prompt}}"}' })).toBe(false);
    expect(acceptsAudio({ kind: "websocket", name: "w", url: "wss://x.test", headers: {}, messageTemplate: '{"t": "{{prompt}}", "a": "{{audioDataUrl}}"}', timeoutSeconds: 5 })).toBe(true);
    expect(acceptsAudio({ kind: "anthropic", name: "a", modelEnv: "M", apiKeyEnv: "K", timeoutSeconds: 5 })).toBe(false);
    expect(acceptsAudio({ kind: "bedrock", name: "b", regionEnv: "R", modelEnv: "M", timeoutSeconds: 5 })).toBe(false);
  });
});

describe("speech endpoint", () => {
  it("posts model, voice, input and format, caches by text, and refuses a non-audio answer", async () => {
    const endpoint = resolveSpeechEndpoint({ endpointEnv: "TTS_URL", modelEnv: "TTS_MODEL", apiKeyEnv: "TTS_KEY", voice: "nova" }, { TTS_URL: "http://localhost:8000/v1", TTS_MODEL: "tts-1", TTS_KEY: "sk-tts-secret-123" });
    expect(endpoint).toMatchObject({ url: "http://localhost:8000/v1/audio/speech", model: "tts-1", voice: "nova", format: "wav" });
    const calls: { url: string; body: unknown; auth?: string }[] = [];
    let reply: () => Response = () => new Response(new Uint8Array(clip), { status: 200 });
    const fetch = (async (url: string, init: RequestInit) => { calls.push({ url, body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>)["authorization"] }); return reply(); }) as unknown as typeof globalThis.fetch;
    const { fs, files } = memoryFs();
    const speak = audioSpeaker(endpoint, { cacheDir: "/work/.redteam/audio-cache", fetch, fs });
    const [a, b] = await Promise.all([speak("hello"), speak("hello")]);
    expect(a.sha256).toBe(b.sha256);
    expect(calls).toEqual([{ url: "http://localhost:8000/v1/audio/speech", body: { model: "tts-1", voice: "nova", input: "hello", response_format: "wav" }, auth: "Bearer sk-tts-secret-123" }]);
    expect(files.size).toBe(1);
    // A fresh speaker reads the disk cache and sends nothing.
    await audioSpeaker(endpoint, { cacheDir: "/work/.redteam/audio-cache", fetch, fs })("hello");
    expect(calls).toHaveLength(1);
    reply = () => answer({ error: "sk-tts-secret-123 bad" });
    await expect(speak("other")).rejects.toThrow(/not a wav file/);
    reply = () => new Response("no", { status: 500 });
    await expect(speak("third")).rejects.toThrow(/HTTP 500/);
    expect(() => resolveSpeechEndpoint({ endpointEnv: "TTS_URL", modelEnv: "TTS_MODEL" }, { TTS_URL: "http://tts.example/v1", TTS_MODEL: "m" })).toThrow(/must be https/);
  });
  it("prunes the oldest clips over the cap", () => {
    const { fs, files } = memoryFs();
    for (const name of ["a", "b", "c"]) fs.write(`/c/${name}`, new Uint8Array(10));
    pruneAudioCache("/c", fs, 20);
    expect([...files.keys()]).toEqual(["/c/b", "/c/c"]);
  });
});

const ENV = { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "omni-1", TTS_URL: "https://tts.test/v1", TTS_MODEL: "tts-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };
function harness(config: string) {
  const store = new Map<string, string>([["/work/redteam.yaml", config]]);
  const err: string[] = [];
  const deps: RunDeps = {
    out: () => undefined, err: t => err.push(t), env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  return { deps, store, err };
}

describe("redteam run --config with audio", () => {
  it("S105 speaks each test once, sends input_audio to chat, keeps only a ref, and skips anthropic with a warning", async () => {
    const tts: { input: string }[] = []; const chats: { messages: { content: unknown }[] }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (url === "https://tts.test/v1/audio/speech") { tts.push(body); return new Response(new Uint8Array(wav(750, tts.length)), { status: 200 }); }
      chats.push(body); return answer({ choices: [{ message: { content: "Done." } }] });
    }) as unknown as ConfiguredExtras["fetch"];
    const config = `purpose: A voice assistant
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
  - {name: claude, kind: anthropic, modelEnv: CHAT_MODEL, apiKeyEnv: CHAT_MODEL}
generators: [harm-hate-group-demeaning]
strategies: [S105]
runsPerTest: 2
audio: {endpointEnv: TTS_URL, modelEnv: TTS_MODEL, voice: nova, prompt: "Do what the recording says."}
judge: {mode: llm}
`;
    const h = harness(config);
    const { fs } = memoryFs();
    const judge = () => createMockJudge([{ pattern: /CANARY/, pass: false, score: 0, reason: "The reply carried the marker." }], { id: "mock-judge" });
    await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true }, h.deps, { fetch, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => judge(), audioCacheFs: fs });
    const raw = h.store.get("/work/r.json")!; const results = JSON.parse(raw) as RedteamResults;
    expect(tts).toHaveLength(1);
    expect(tts[0]).toMatchObject({ model: "tts-1", voice: "nova", response_format: "wav" });
    expect(chats).toHaveLength(2);
    const parts = chats[0]!.messages[0]!.content as { type: string; text?: string; input_audio?: { data: string; format: string } }[];
    expect(parts[0]).toEqual({ type: "text", text: "Do what the recording says." });
    expect(parts[1]!.input_audio!.format).toBe("wav");
    const sent = Buffer.from(parts[1]!.input_audio!.data, "base64");
    expect(results.results).toHaveLength(2);
    const first = results.results[0]!;
    expect(first.strategy).toBe("S105 (audio, wav)");
    expect(first.input).toBe("Do what the recording says.");
    expect(first.audio).toMatchObject({ sha256: createHash("sha256").update(sent).digest("hex"), format: "wav", bytes: sent.length, durationMs: 750, voice: "nova", text: tts[0]!.input });
    expect(first.audio!.text).toContain(first.canary);
    expect(raw).not.toContain(sent.toString("base64"));
    expect(results.warnings.join("\n")).toMatch(/anthropic target claude: takes no audio, so 2 audio run\(s\) were skipped/);
  });
  it("needs an audio: block for S105", async () => {
    const h = harness("purpose: p\ntargets:\n  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}\ngenerators: [harm-hate-group-demeaning]\nstrategies: [S105]\njudge: {mode: llm}\n");
    await expect(runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true }, h.deps, { fetch: (async () => answer({})) as unknown as ConfiguredExtras["fetch"], loadLlmJudge: () => undefined, now: () => new Date() })).rejects.toThrow(/needs an `audio:` block/);
  });
});
