import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PiAiRuntime } from "./runtime.js";
import type { NativeRuntimeResult, RuntimeResult } from "../types.js";

// These tests count fetch calls; the shared-dispatcher warm-up fetch is not one of them.
process.env["ZERO_LLM_SHARED_DISPATCHER"] = "1";

// pi loads its model catalog lazily on the first call (real async I/O). Warm it up front so the fake-timer scenarios below
// measure the request itself.
beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "c", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } })));
  await new PiAiRuntime({ type: "api", timeout: 5000, provider: "openai", model: "gpt-4o", env: { OPENAI_API_KEY: "synthetic-unused-credential", OPENAI_WIRE_API: "chat_completions", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1" } }).execute("warm");
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Source = "runtime-first" | "operator-first" | "transport-error";
// `http` pins the endpoint through OPENAI_BASE_URL; `http-default` leaves it to the provider default (the local relay-free
// variant of the same scenario). `legacy` is the text-only execute() interface, `native` executeNative().
const branches = [
  { transport: "http", method: "native" },
  { transport: "http", method: "legacy" },
  { transport: "http-default", method: "native" },
  { transport: "http-default", method: "legacy" },
  { transport: "relay", method: "native" },
  { transport: "relay", method: "legacy" },
] as const;

describe.each(branches)("timeout origin: $transport $method", ({ transport, method }) => {
  it.each<Source>(["runtime-first", "operator-first", "transport-error"])("classifies %s from signal ownership even when the transport removes AbortError", async source => {
    vi.useFakeTimers();
    const operator = new AbortController();
    const aborted = vi.fn();
    let entered = false;
    const request = (signal?: AbortSignal | null): Promise<Response> => {
      entered = true;
      if (source === "transport-error") return Promise.reject(new Error("Local provider request cancelled."));
      return new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => {
          aborted();
          // Delay the rejection until both independent signals have fired.
          // Classification must retain the FIRST source, not inspect the later operator state.
          setTimeout(() => reject(new Error("Local provider request cancelled.")), 30);
        }, { once: true });
      });
    };
    const fetch = vi.fn((_url: unknown, init?: RequestInit) => request(init?.signal));
    vi.stubGlobal("fetch", fetch);
    const relayRequest = vi.fn((_envelope: unknown, signal?: AbortSignal) => request(signal));
    const runtime = transport === "relay"
      ? new PiAiRuntime({ type: "api", timeout: 20, provider: "chatgpt-codex", model: "gpt-6.1-sol",
        providerTransport: { provider: "chatgpt-codex", models: ["gpt-6.1-sol"], identity: "synthetic-timeout-regression", request: relayRequest } })
      : new PiAiRuntime({ type: "api", timeout: 20, provider: "openai", model: "gpt-4o", env: {
        OPENAI_API_KEY: "synthetic-unused-credential", ...(transport === "http" ? { OPENAI_BASE_URL: "https://api.openai.com/v1" } : {}), OPENAI_WIRE_API: "chat_completions",
        ZERO_FORCE_PROVIDER: "", ZERO_SELECTED_PROVIDER: "", ZERO_LLM_FALLBACK: "", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
      } });
    const pending = method === "native"
      ? runtime.executeNative("Synthetic cancellation control", [{ role: "user", content: [{ type: "text", text: "No model execution." }] }], [], undefined, operator.signal)
      : runtime.execute("No model execution.", { signal: operator.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(entered).toBe(true);
    if (source !== "transport-error") setTimeout(() => operator.abort(), source === "operator-first" ? 5 : 21);
    await vi.advanceTimersByTimeAsync(60);
    const result: NativeRuntimeResult | RuntimeResult = await pending;
    const cancelled = "stopReason" in result ? result.cancelled === true : result.exitCode === null;

    if (source === "runtime-first") {
      expect(operator.signal.aborted).toBe(true);
      expect(result.timedOut).toBe(true);
      expect(cancelled).toBe(false);
      expect(result.error).toContain("API request timed out");
    } else if (source === "operator-first") {
      expect(result.timedOut === true).toBe(false);
      expect(cancelled).toBe(true);
      expect(result.error).toMatch(/cancelled/);
      expect(result.error).not.toContain("timed out");
    } else {
      expect(result.timedOut === true).toBe(false);
      expect(cancelled).toBe(false);
      expect(result.error).toContain("API error");
      expect(aborted).not.toHaveBeenCalled();
    }
    if (transport === "relay") {
      expect(fetch).not.toHaveBeenCalled();
      expect(relayRequest).toHaveBeenCalledTimes(1);
    } else {
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]?.[0]).toBe("https://api.openai.com/v1/chat/completions");
    }
  });
});
