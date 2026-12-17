import { describe, it, expect, vi, afterEach } from "vitest";
import { shouldRetryNativeStream, llmStreamMaxAttempts, streamRetryBackoffMs } from "../providers/retry.js";
import { diag, type DiagnosticEvent } from "../../diagnostics/channel.js";
import { PiAiRuntime } from "./runtime.js";
import type { NativeRuntimeResult } from "../types.js";

// Captured before any test installs fake timers, so settle() can yield to real I/O.
const realSetImmediate = setImmediate;

// A transient empty-stream outcome exactly as consumeResponsesStream shapes it.
function transient(message: string): NativeRuntimeResult {
  return {
    content: [{ type: "text", text: "" }],
    stopReason: "error",
    durationMs: 1,
    error: `ChatGPT (Codex backend) API error: ${message}`,
  };
}

describe("shouldRetryNativeStream (pure retry decision)", () => {
  it("retries a stream that completed without a final response", () => {
    expect(shouldRetryNativeStream(transient("stream completed without final response"))).toBe(true);
  });

  it("retries an OpenRouter response stream failure", () => {
    expect(shouldRetryNativeStream(transient("response stream failed"))).toBe(true);
  });

  it("does NOT retry a 4xx / validation API error", () => {
    expect(
      shouldRetryNativeStream({
        content: [{ type: "text", text: "" }],
        stopReason: "error",
        durationMs: 1,
        error: "OpenAI API error 400: invalid_request_error: bad tool schema",
      }),
    ).toBe(false);
  });

  it("does NOT retry a timeout or a stall", () => {
    expect(
      shouldRetryNativeStream({
        content: [{ type: "text", text: "" }],
        stopReason: "error",
        durationMs: 1,
        error: "OpenAI API request timed out",
      }),
    ).toBe(false);
    expect(
      shouldRetryNativeStream({
        content: [{ type: "text", text: "" }],
        stopReason: "error",
        durationMs: 1,
        error: "OpenAI stream stalled — no SSE events for 60s (server accepted but held the stream; transient)",
      }),
    ).toBe(false);
  });

  it("does NOT retry an operator cancellation, even with a matching message", () => {
    expect(
      shouldRetryNativeStream({
        ...transient("stream completed without final response"),
        cancelled: true,
      }),
    ).toBe(false);
  });

  it("does NOT retry a successful end_turn / tool_use outcome", () => {
    expect(
      shouldRetryNativeStream({
        content: [{ type: "text", text: "done" }],
        stopReason: "end_turn",
        durationMs: 1,
      }),
    ).toBe(false);
    expect(
      shouldRetryNativeStream({
        content: [{ type: "tool_use", id: "1", name: "shell", input: {} }],
        stopReason: "tool_use",
        durationMs: 1,
      }),
    ).toBe(false);
  });

  it("does NOT retry when tool calls were already produced, even on an error", () => {
    expect(
      shouldRetryNativeStream({
        content: [{ type: "tool_use", id: "1", name: "shell", input: {} }],
        stopReason: "error",
        durationMs: 1,
        error: "ChatGPT (Codex backend) API error: stream completed without final response",
      }),
    ).toBe(false);
  });
});

describe("stream retry policy knobs", () => {
  const saved = process.env["ZERO_LLM_STREAM_MAX_ATTEMPTS"];
  afterEach(() => {
    if (saved === undefined) delete process.env["ZERO_LLM_STREAM_MAX_ATTEMPTS"];
    else process.env["ZERO_LLM_STREAM_MAX_ATTEMPTS"] = saved;
  });

  it("defaults to 3 attempts and clamps the env override to [1,5]", () => {
    delete process.env["ZERO_LLM_STREAM_MAX_ATTEMPTS"];
    expect(llmStreamMaxAttempts()).toBe(3);
    process.env["ZERO_LLM_STREAM_MAX_ATTEMPTS"] = "1";
    expect(llmStreamMaxAttempts()).toBe(1);
    process.env["ZERO_LLM_STREAM_MAX_ATTEMPTS"] = "99";
    expect(llmStreamMaxAttempts()).toBe(5);
    process.env["ZERO_LLM_STREAM_MAX_ATTEMPTS"] = "garbage";
    expect(llmStreamMaxAttempts()).toBe(3);
  });

  it("backs off ~500ms then ~1s", () => {
    expect(streamRetryBackoffMs(1)).toBe(500);
    expect(streamRetryBackoffMs(2)).toBe(1000);
  });
});

describe("executeNative bounded retry loop (wire level)", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  function newRuntime(): PiAiRuntime {
    return new PiAiRuntime({
      type: "api", timeout: 5000, provider: "openai", model: "gpt-test",
      env: { OPENAI_API_KEY: "test-fixture-key", OPENAI_WIRE_API: "responses", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "" },
    });
  }
  const run = (rt: PiAiRuntime, signal?: AbortSignal) => rt.executeNative("sys", [{ role: "user", content: [{ type: "text", text: "hi" }] }], [], undefined, signal);
  const sse = (events: unknown[]): Response => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  // HTTP 200 whose stream ends before any terminal event: the transient empty-stream outcome.
  const emptyStream = (): Response => sse([{ type: "response.created", response: { id: "r0", status: "in_progress" } }]);
  const recovered = (): Response => {
    const message = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "recovered", annotations: [] }] };
    return sse([
      { type: "response.created", response: { id: "r1", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m1", role: "assistant", status: "in_progress", content: [] } },
      { type: "response.output_item.done", output_index: 0, item: message },
      { type: "response.completed", response: { id: "r1", status: "completed", output: [message], usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
  };

  function captureDiag(): { events: DiagnosticEvent[]; release: () => void } {
    const events: DiagnosticEvent[] = [];
    const release = diag.claim({ emit: (e) => { events.push(e); } });
    return { events, release };
  }

  async function settle<T>(pending: Promise<T>, events: DiagnosticEvent[]): Promise<T> {
    // Move the fake clock only by each backoff the loop announces, never blindly. Stepping it while real work (the lazy
    // catalog load, stream parsing) was still pending let a slow runner pass the call's 5 s timeout, which is a fake timer
    // too, and the loop stopped after two attempts. Between backoffs, wait on the real event loop.
    let done = false;
    void pending.finally(() => { done = true; }).catch(() => {});
    let handled = 0;
    while (!done) {
      const retry = events.filter((e) => e.code === "stream_retry")[handled];
      if (retry) { handled++; await vi.advanceTimersByTimeAsync(Number(retry.fields["backoff_ms"])); }
      else await new Promise<void>((resolve) => realSetImmediate(resolve));
    }
    return pending;
  }

  it("retries a transient empty stream and returns the eventual success", async () => {
    vi.stubEnv("ZERO_LLM_STREAM_MAX_ATTEMPTS", "3");
    vi.useFakeTimers();
    const fetch = vi.fn().mockImplementationOnce(async () => emptyStream()).mockImplementationOnce(async () => emptyStream()).mockImplementationOnce(async () => recovered());
    vi.stubGlobal("fetch", fetch);
    const { events, release } = captureDiag();
    const result = await settle(run(newRuntime()), events);
    release();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result.stopReason).toBe("end_turn");
    expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
    expect(events.filter((e) => e.code === "stream_retry")).toHaveLength(2);
  });

  it("stops at the attempt cap and annotates the exhausted error", async () => {
    vi.stubEnv("ZERO_LLM_STREAM_MAX_ATTEMPTS", "3");
    vi.useFakeTimers();
    const fetch = vi.fn().mockImplementation(async () => emptyStream());
    vi.stubGlobal("fetch", fetch);
    const { events, release } = captureDiag();
    const result = await settle(run(newRuntime()), events);
    release();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("retried 3 times");
    expect(events.filter((e) => e.code === "stream_retry")).toHaveLength(2);
  });

  it("does NOT retry a real API error: it returns after one attempt, unannotated", async () => {
    vi.stubEnv("ZERO_LLM_STREAM_MAX_ATTEMPTS", "3");
    const fetch = vi.fn().mockImplementation(async () => new Response('{"error":{"message":"invalid_request_error","type":"invalid_request_error"}}', { status: 400, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    const result = await run(newRuntime());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("invalid_request_error");
    expect(result.error).not.toContain("retried");
  });

  it("does NOT retry when the operator has already aborted", async () => {
    vi.stubEnv("ZERO_LLM_STREAM_MAX_ATTEMPTS", "3");
    const fetch = vi.fn().mockImplementation(async () => emptyStream());
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    controller.abort();
    const result = await run(newRuntime(), controller.signal);
    expect(fetch).not.toHaveBeenCalled();
    expect(result.cancelled).toBe(true);
  });

  it("ZERO_LLM_STREAM_MAX_ATTEMPTS=1 makes a single attempt", async () => {
    vi.stubEnv("ZERO_LLM_STREAM_MAX_ATTEMPTS", "1");
    const fetch = vi.fn().mockImplementation(async () => emptyStream());
    vi.stubGlobal("fetch", fetch);
    const result = await run(newRuntime());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe("error");
    expect(result.error).not.toContain("retried");
  });
});
