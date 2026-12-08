/**
 * Retry-safe receipt contract (ZERO_REQUIRE_RETRY_SAFE_RECEIPT=1) on the pi-ai runtime: through a gateway that cannot prove
 * a failed request was not processed, nothing is replayed unless the gateway acknowledged it with `x-0-retry-safe: 1`.
 * The provider is a stubbed global fetch; no network.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PiAiRuntime } from "./runtime.js";

const saved = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/^(OPENAI|ANTHROPIC|OPENROUTER|DEEPSEEK|AZURE_OPENAI)_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_|REQUIRE|RUNTIME)/.test(k)) delete process.env[k];
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

function runtime(required = true) {
  return new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-test", timeout: 1000,
    env: { OPENAI_API_KEY: "fixture", OPENAI_BASE_URL: "http://127.0.0.1:3001/api/inference/v1", OPENAI_WIRE_API: "responses",
      ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_REQUIRE_RETRY_SAFE_RECEIPT: required ? "1" : "0" } });
}
const run = (rt: PiAiRuntime) => rt.executeNative("Fixture", [{ role: "user", content: [{ type: "text", text: "hi" }] }], []);
const completed = (): Response => {
  const message = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
  const events = [
    { type: "response.created", response: { id: "r1", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m1", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { id: "r1", status: "completed", output: [message], usage: { input_tokens: 1, output_tokens: 1 } } },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
};

it("does not resend unacknowledged 502 or transport failures", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response("discarded provider body", { status: 502 }));
  vi.stubGlobal("fetch", fetch);
  const unacknowledged = await run(runtime());
  expect(unacknowledged.stopReason).toBe("error");
  expect(unacknowledged.error).toContain("Automatic replay is disabled");
  expect(unacknowledged.error).not.toContain("discarded provider body");
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockReset().mockRejectedValue(new Error("reset", { cause: { code: "ECONNRESET" } }));
  const reset = await run(runtime());
  expect(reset.error).toContain("outcome may be unknown");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("keeps success unchanged and leaves ordinary provider policy opt-in", async () => {
  const fetch = vi.fn().mockImplementation(async () => completed());
  vi.stubGlobal("fetch", fetch);
  const ok = await run(runtime());
  expect(ok.stopReason).toBe("end_turn");
  expect(ok.error).toBeUndefined();
  vi.stubEnv("ZERO_LLM_MAX_RETRIES", "0");
  fetch.mockReset().mockResolvedValue(new Response("failed", { status: 502 }));
  const failed = await run(runtime(false));
  expect(failed.stopReason).toBe("error");
  expect(failed.error).toContain("502");
  expect(failed.error).not.toContain("Automatic replay is disabled");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("permits only an explicitly acknowledged safe retry and preserves its body", async () => {
  vi.stubEnv("ZERO_LLM_429_MAX_RETRIES", "0"); vi.stubEnv("ZERO_LLM_MAX_RETRIES", "0");
  const fetch = vi.fn().mockResolvedValue(new Response('{"error":{"code":"provider_rejected_request"}}', {
    status: 429, headers: { "x-0-retry-safe": "1", "content-type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetch);
  const result = await run(runtime());
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(result.stopReason).toBe("error");
  // The acknowledged rejection reaches the caller with the gateway's own body; it is not rewritten into an unknown outcome.
  expect(result.error).toContain("provider_rejected_request");
});

it("stops the separate empty-stream retry loop without dispatching another attempt", async () => {
  // HTTP 200 whose stream ends without a terminal event: transient by pattern, but replay is disabled under the receipt contract.
  const fetch = vi.fn().mockImplementation(async () => new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }));
  vi.stubGlobal("fetch", fetch);
  const result = await run(runtime());
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(result.stopReason).toBe("error");
  expect(result.error).toContain("Automatic replay is disabled");
});
