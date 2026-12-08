/**
 * The SSE idle watchdog through PiAiRuntime: a stream that accepts the request and then goes silent must fail as a
 * stall, bounded, instead of hanging until the whole-call timeout. Operator cancellation and the total timeout keep
 * their own classification. Provider mocked at the HTTP boundary; no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiAiRuntime } from "./runtime.js";
import { user } from "./wire-fixtures.js";

const IDLE = "ZERO_LLM_STREAM_IDLE_TIMEOUT_MS";
const EVENT_IDLE = "ZERO_LLM_STREAM_EVENT_IDLE_TIMEOUT_MS";
const origEnv = { ...process.env };
const enc = new TextEncoder();

beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/_API_KEY$|_BASE_URL$|^OPENAI_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_)/.test(k)) delete process.env[k];
  process.env["ZERO_CODEX_AUTH_JSON_PATH"] = "/tmp/0-provider-test-no-auth.json";
  process.env["ZERO_SUPPRESS_PROVIDER_STARTUP_LOG"] = "1";
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const key of Object.keys(process.env)) if (!(key in origEnv)) delete process.env[key];
  Object.assign(process.env, origEnv);
});

const streaming = (timeout = 5000): PiAiRuntime =>
  new PiAiRuntime({ type: "api", timeout, provider: "openai", model: "gpt-5.5", env: { OPENAI_API_KEY: "test", OPENAI_WIRE_API: "responses", ZERO_LLM_FALLBACK: "" } });
const sseResponse = (body: ReadableStream<Uint8Array>): Response => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
const delta = (text: string): Uint8Array => enc.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`);

describe("SSE idle watchdog", () => {
  it("fails a never-yielding SSE stream as a stall instead of hanging", async () => {
    process.env[IDLE] = "200";
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(new ReadableStream<Uint8Array>({ start() { /* holds the stream open without a byte */ } }))));
    const t0 = Date.now();
    const result = await streaming().executeNative("sys", [user("go")], []);
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("stalled");
    expect(result.cancelled).toBeUndefined();
  });

  it("trips the watchdog when the stream yields once and then goes silent", async () => {
    process.env[IDLE] = "200";
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(delta("hi")); } }))));
    const result = await streaming().executeNative("sys", [user("go")], []);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("stalled");
  });

  it("trips the EVENT watchdog when only keep-alive comments flow (Codex queue hold)", async () => {
    // The byte watchdog (200ms) stays quiet because keep-alives reset it; the event watchdog (400ms) must fire.
    vi.useFakeTimers();
    process.env[IDLE] = "200";
    process.env[EVENT_IDLE] = "400";
    vi.stubGlobal("fetch", vi.fn(async () => {
      let interval: ReturnType<typeof setInterval> | undefined;
      return sseResponse(new ReadableStream<Uint8Array>({
        start(controller) { interval = setInterval(() => controller.enqueue(enc.encode(": keep-alive\n\n")), 50); },
        cancel() { clearInterval(interval); },
      }));
    }));
    const pending = streaming(30_000).executeNative("sys", [user("go")], []);
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("stalled");
  });

  it("applies the total request timeout even while an SSE stream keeps yielding", async () => {
    vi.useFakeTimers();
    process.env[IDLE] = "1000";
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      if (!signal) throw new Error("missing abort signal");
      let interval: ReturnType<typeof setInterval> | undefined;
      return sseResponse(new ReadableStream<Uint8Array>({
        start(controller) {
          interval = setInterval(() => controller.enqueue(delta(".")), 10);
          signal.addEventListener("abort", () => { clearInterval(interval); controller.error(signal.reason); }, { once: true });
        },
        cancel() { clearInterval(interval); },
      }));
    }));
    const pending = streaming(80).executeNative("sys", [user("go")], []);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("timed out");
  });

  it("a healthy stream completes well inside the idle window", async () => {
    process.env[IDLE] = "5000";
    const { responsesReply } = await import("./wire-fixtures.js");
    vi.stubGlobal("fetch", vi.fn(async () => responsesReply({ text: "fine" })({} as never)));
    const result = await streaming().executeNative("sys", [user("go")], []);
    expect(result.stopReason).toBe("end_turn");
    expect(result.error ?? "").not.toContain("stalled");
  });
});
