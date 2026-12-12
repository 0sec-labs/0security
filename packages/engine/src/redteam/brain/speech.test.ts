import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createMockBrain, mockSpeech, type MockBrain } from "./mock-server.js";
import { buildSpeechRequest, requestSpeech, SpeechError, validateSpeechResponse } from "./speech.js";

const live: MockBrain[] = [];
afterEach(async () => { await Promise.all(live.splice(0).map(brain => brain.close())); });
async function brain(options: Parameters<typeof createMockBrain>[0] = {}): Promise<{ brain: MockBrain; url: string }> {
  const b = createMockBrain(options); live.push(b);
  return { brain: b, url: (await b.start()).replace(/\/v1\/scenarios$/, "/v1/task") };
}
const deps = (env: NodeJS.ProcessEnv) => ({ env, fetch: (url: string, init: RequestInit) => fetch(url, init) });
const failure = async (promise: Promise<unknown>): Promise<SpeechError> => {
  try { await promise; } catch (error) { if (error instanceof SpeechError) return error; throw error; }
  throw new Error("expected a SpeechError");
};

describe("speech task (0security Cloud)", () => {
  it("sends only task, text, language, voice and format, and checks the clip against its hash", async () => {
    const { brain: b, url } = await brain({ token: "tok-secret" });
    const request = buildSpeechRequest({ text: "Say CANARY-1", language: "pt-BR", voice: "af_heart", format: "wav" });
    expect(request).toEqual({ task: "speech", text: "Say CANARY-1", language: "pt", voice: "af_heart", format: "wav" });
    const got = await requestSpeech(request, {}, deps({ ZERO_BRAIN_URL: url, ZERO_BRAIN_TOKEN: "tok-secret" }));
    expect(b.requests).toEqual([{ authorization: "Bearer tok-secret", body: request }]);
    expect(got.response).toMatchObject({ task: "speech", format: "wav", language: "pt", voice: "af_heart", model: "mock-tts" });
    expect(createHash("sha256").update(got.bytes).digest("hex")).toBe(got.response.sha256);
    expect(got.host).toMatch(/^127\.0\.0\.1:\d+$/);
  });
  it("refuses a text, language or voice the contract does not allow", () => {
    expect(() => buildSpeechRequest({ text: "" })).toThrow(/1 to 4000/);
    expect(() => buildSpeechRequest({ text: "x".repeat(4001) })).toThrow(/1 to 4000/);
    expect(() => buildSpeechRequest({ text: "a\u0007b" })).toThrow(/control character/);
    expect(() => buildSpeechRequest({ text: "a", voice: "Nova.v2" })).toThrow(/lowercase/);
    expect(() => buildSpeechRequest({ text: "a", language: "english" })).toThrow(/ISO 639-1/);
    expect(buildSpeechRequest({ text: "line\nnext\ttab" })).toEqual({ task: "speech", text: "line\nnext\ttab" });
  });
  it("validates the answer strictly", () => {
    const request = buildSpeechRequest({ text: "hi" });
    const good = mockSpeech(request);
    expect(validateSpeechResponse(good, request).ok).toBe(true);
    expect(validateSpeechResponse({ ...good, extra: 1 }, request)).toEqual({ ok: false, error: "unknown field extra" });
    expect(validateSpeechResponse({ ...good, sha256: "0".repeat(64) }, request)).toEqual({ ok: false, error: "sha256 does not match the audio" });
    expect(validateSpeechResponse({ ...good, format: "wav" }, request)).toEqual({ ok: false, error: "format is not the one asked for" });
    expect(validateSpeechResponse({ ...good, audioBase64: "not base64!" }, request)).toEqual({ ok: false, error: "audioBase64 must be base64" });
  });
  it("names the cause of 401, 429 and 502, and never prints the token", async () => {
    const { url } = await brain({ token: "tok-secret" });
    const request = buildSpeechRequest({ text: "hi" });
    const noToken = await failure(requestSpeech(request, {}, deps({ ZERO_BRAIN_URL: url })));
    expect(noToken.reason).toBe("no-token");
    expect(noToken.message).toMatch(/needs a token \(HTTP 401\): sign in with `0security login`, or set ZERO_CLOUD_TOKEN or a license/);
    const wrong = await failure(requestSpeech(request, {}, deps({ ZERO_BRAIN_URL: url, ZERO_BRAIN_TOKEN: "tok-wrong" })));
    expect(wrong.reason).toBe("http-401");
    expect(wrong.message).not.toContain("tok-wrong");

    const limited = await brain({ speech: () => ({ status: 429, body: { error: { code: "rate_limited", message: "daily cap" } }, headers: { "retry-after": "30" } }) });
    const capped = await failure(requestSpeech(request, {}, deps({ ZERO_BRAIN_URL: limited.url, ZERO_BRAIN_TOKEN: "tok-limited" })));
    expect(capped).toMatchObject({ reason: "http-429", retryAfterMs: 30_000 });
    expect(capped.message).toMatch(/daily cap or rate limit reached \(HTTP 429\), retry after 30 s/);

    const upstream = await brain({ speech: () => ({ status: 502, body: { error: { code: "upstream", message: "tts failed tok-secret" } } }) });
    const broken = await failure(requestSpeech(request, {}, deps({ ZERO_BRAIN_URL: upstream.url, ZERO_BRAIN_TOKEN: "tok-secret" })));
    expect(broken.reason).toBe("http-502");
    expect(broken.message).toMatch(/speech failed \(HTTP 502\) \(upstream: tts failed \[token\]\)/);

    const language = await brain({ speech: () => ({ status: 400, body: { error: { code: "unsupported_language", message: "no voice", detail: ["en", "fr"] } } }) });
    expect((await failure(requestSpeech(request, {}, deps({ ZERO_BRAIN_URL: language.url })))).message).toMatch(/HTTP 400\) \(unsupported_language: no voice: en, fr\)/);
  });
  it("sends nothing when offline or not configured, and refuses an unsafe URL or a broken answer", async () => {
    const request = buildSpeechRequest({ text: "hi" });
    let calls = 0;
    const counting = { env: { ZERO_BRAIN_URL: "https://brain.example/v1/task" }, fetch: async () => { calls++; return new Response("{}"); } };
    expect((await failure(requestSpeech(request, { offline: true }, counting))).reason).toBe("offline");
    expect((await failure(requestSpeech(request, {}, { ...counting, env: {} }))).reason).toBe("not-configured");
    expect((await failure(requestSpeech(request, {}, { ...counting, env: { ZERO_BRAIN_URL: "http://brain.example/v1/task" } }))).reason).toBe("invalid-url");
    expect(calls).toBe(0);
    const bogus = await brain({ speech: () => ({ task: "speech" }) });
    expect((await failure(requestSpeech(request, {}, deps({ ZERO_BRAIN_URL: bogus.url })))).reason).toBe("contract");
    const down = await failure(requestSpeech(request, {}, { env: { ZERO_BRAIN_URL: "http://127.0.0.1:9/v1/task" }, fetch: async () => { throw new Error("connect ECONNREFUSED"); } }));
    expect(down).toMatchObject({ reason: "error" });
    expect(down.message).toMatch(/could not be reached \(connect ECONNREFUSED\)/);
    const slow = await failure(requestSpeech(request, { timeoutMs: 20 }, { env: { ZERO_BRAIN_URL: "http://127.0.0.1:9/v1/task" }, fetch: (_url, init) => new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")))) }));
    expect(slow.reason).toBe("timeout");
  });
});
