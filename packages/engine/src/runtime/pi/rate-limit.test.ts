/**
 * HTTP 429 handling, plan-quota failover and operator cancellation through PiAiRuntime: the wire layer backs off and
 * retries retryable statuses, honours Retry-After, never retries plan quota, advances ZERO_LLM_FALLBACK, and treats
 * operator cancellation as terminal (no retry, no failover). Provider mocked at the HTTP boundary; no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetFallbackChainForTests } from "../providers/fallback.js";
import { PiAiRuntime } from "./runtime.js";
import { chatText, installFetch, json, user, type Reply } from "./wire-fixtures.js";

const origEnv = { ...process.env };
const RETRY_ENV = ["ZERO_LLM_MAX_RETRIES", "ZERO_LLM_MAX_RETRY_WAIT_MS", "ZERO_LLM_429_MAX_RETRIES", "ZERO_LLM_429_MAX_RETRY_WAIT_MS", "ZERO_LLM_FALLBACK"];

beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/_API_KEY$|_BASE_URL$|^OPENAI_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|CHATGPT|LLM_)/.test(k)) delete process.env[k];
  process.env["ZERO_CODEX_AUTH_JSON_PATH"] = "/tmp/0-provider-test-no-auth.json";
  process.env["ZERO_SUPPRESS_PROVIDER_STARTUP_LOG"] = "1";
  __resetFallbackChainForTests();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const k of RETRY_ENV) delete process.env[k];
  for (const key of Object.keys(process.env)) if (!(key in origEnv)) delete process.env[key];
  Object.assign(process.env, origEnv);
  __resetFallbackChainForTests();
});

/** An OpenAI chat-completions runtime over the primary provider, with the process env as configuration. */
const mk = (timeout = 30_000): PiAiRuntime => {
  process.env.OPENAI_API_KEY ??= "test";
  process.env.OPENAI_WIRE_API = "chat_completions";
  return new PiAiRuntime({ type: "api", timeout, provider: "openai", model: "gpt-5-chat-fixture" });
};
const rateLimited = (retryAfter?: string, extra: Record<string, string> = {}): Reply => () =>
  json({ detail: "rate limit exceeded" }, 429, { ...(retryAfter != null ? { "retry-after": retryAfter } : {}), ...extra });
const status = (code: number, body: unknown = { error: "bad request" }): Reply => () => json(body, code, { "retry-after": "0" });
const planQuota: Reply = () => json({ error: { type: "usage_limit_reached", message: "You have reached your usage limit.", plan_type: "pro", resets_at: Math.floor(new Date("2026-07-19T00:00:00Z").getTime() / 1000), resets_in_seconds: 172_800 } }, 429);
const tokenPlanQuota: Reply = () => json({ error: { message: "Your token-plan 1-week quota has been exhausted. The quota will reset at 08-12 21:25:00 UTC.", type: "insufficient_quota", code: "insufficient_quota" } }, 429);
const msg = [user("go")];

describe("429 backoff and retry", () => {
  it("retries a 429 then succeeds (does not fail the scan)", async () => {
    const { posts } = installFetch([rateLimited("0"), chatText("done")]);
    const result = await mk().executeNative("sys", msg, []);
    expect(posts()).toHaveLength(2);
    expect(result.stopReason).toBe("end_turn");
    expect(result.error).toBeUndefined();
  });

  it("holds back another request of the same provider while one is backing off a 429", async () => {
    const stamps: number[] = [];
    const replies: Reply[] = [rateLimited(undefined, { "retry-after-ms": "400" }), chatText("a"), chatText("b")];
    let i = 0;
    installFetch([(call) => { stamps.push(Date.now()); return replies[i++]!(call); }]);
    const started = Date.now();
    const runA = mk().executeNative("sys", msg, []);
    // A's first request has been answered with a 429 by now; B is a separate session of the same process.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const runB = mk().executeNative("sys", msg, []);
    const results = await Promise.all([runA, runB]);
    expect(results.map((r) => r.error)).toEqual([undefined, undefined]);
    expect(stamps).toHaveLength(3);
    // B did not send its first request into the limit A had just hit: it waited for the 400 ms A was told to wait.
    expect(stamps[1]! - started).toBeGreaterThanOrEqual(350);
    expect(stamps[2]! - started).toBeGreaterThanOrEqual(350);
  });

  it("honors a Retry-After header and retries without extra wait", async () => {
    const { posts } = installFetch([rateLimited("0"), rateLimited("0"), chatText("ok")]);
    const start = Date.now();
    const result = await mk().executeNative("sys", msg, []);
    expect(Date.now() - start).toBeLessThan(2000);
    expect(posts()).toHaveLength(3);
    expect(result.error).toBeUndefined();
  });

  it("surfaces a clear terminal error after the retry budget is exhausted", async () => {
    process.env["ZERO_LLM_429_MAX_RETRIES"] = "2";
    const { posts } = installFetch([rateLimited("0")]);
    const result = await mk().executeNative("sys", msg, []);
    // 1 initial + 2 retries, then a real error (not silent no-work).
    expect(posts()).toHaveLength(3);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("429");
  });

  it("does NOT retry a non-retryable 400 (fails fast)", async () => {
    const { posts } = installFetch([status(400)]);
    const result = await mk().executeNative("sys", msg, []);
    expect(posts()).toHaveLength(1);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("400");
  });

  it("fails fast on usage_limit_reached (plan quota) and names plan and reset, never retried", async () => {
    const { posts } = installFetch([planQuota]);
    const result = await mk().executeNative("sys", msg, []);
    expect(posts()).toHaveLength(1);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("usage_limit_reached");
    expect(result.error).toContain("plan=pro");
    expect(result.error).toContain("resets_at=2026-07-19T00:00:00.000Z");
    // Distinct from the per-minute exhaustion shape.
    expect(result.error).not.toContain("API error 429");
  });

  it("detects plan quota even after per-minute 429 retries have started", async () => {
    const { posts } = installFetch([rateLimited("0"), planQuota]);
    const result = await mk().executeNative("sys", msg, []);
    expect(posts()).toHaveLength(2);
    expect(result.error).toContain("usage_limit_reached");
  });

  it("honors retry-after-ms over retry-after and announces the wait", async () => {
    const { posts } = installFetch([rateLimited("60", { "retry-after-ms": "250" }), chatText("ok")]);
    const notices: Array<{ reason: string; delayMs: number; attempt: number }> = [];
    const result = await mk().executeNative("sys", msg, [], { onRetry: (n: never) => notices.push(n) } as never);
    expect(posts()).toHaveLength(2);
    expect(result.error).toBeUndefined();
    expect(notices).toEqual([expect.objectContaining({ reason: "rate_limited", delayMs: 250, attempt: 1 })]);
  });

  it("caps a long Retry-After at 120s instead of honoring it verbatim", async () => {
    vi.useFakeTimers();
    process.env["ZERO_LLM_429_MAX_RETRY_WAIT_MS"] = "300000";
    const { posts } = installFetch([rateLimited("300"), rateLimited("300"), chatText("capped")]);
    const notices: Array<{ delayMs: number }> = [];
    const promise = mk(600_000).executeNative("sys", msg, [], { onRetry: (n: never) => notices.push(n) } as never);
    await vi.advanceTimersByTimeAsync(300_000);
    const result = await promise;
    expect(posts()).toHaveLength(3);
    expect(result.error).toBeUndefined();
    expect(result.stopReason).toBe("end_turn");
    // Uncapped, the server asked for 300000ms; each announced wait must be 120000.
    expect(notices.map((n) => n.delayMs)).toEqual([120_000, 120_000]);
  });

  it("stops waiting once the default 30s rate-limit budget would be exceeded and announces each retry", async () => {
    vi.useFakeTimers();
    const { posts } = installFetch([rateLimited("20")]);
    const notices: Array<{ reason: string; delayMs: number; attempt: number }> = [];
    const promise = mk().executeNative("sys", msg, [], { onRetry: (n: never) => notices.push(n) } as never);
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await promise;
    // 20s fits the 30s budget; a second 20s wait would not, so the error surfaces after one retry.
    expect(posts()).toHaveLength(2);
    expect(notices).toEqual([expect.objectContaining({ reason: "rate_limited", delayMs: 20_000, attempt: 1 })]);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("429");
  });

  it("widens the default 429 budget to 12 retries and preserves the body on exhaustion", async () => {
    const { posts } = installFetch([rateLimited("0")]);
    const result = await mk().executeNative("sys", msg, []);
    expect(posts()).toHaveLength(13); // 1 initial + 12 retries (default ZERO_LLM_429_MAX_RETRIES)
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("429");
    expect(result.error).toContain("rate limit exceeded");
  });

  it("respects ZERO_LLM_429_MAX_RETRIES when set", async () => {
    process.env["ZERO_LLM_429_MAX_RETRIES"] = "3";
    const { posts } = installFetch([rateLimited("0")]);
    const result = await mk().executeNative("sys", msg, []);
    expect(posts()).toHaveLength(4);
    expect(result.error).toContain("429");
  });

  it("keeps the transient 5xx budget unchanged (6 retries by default)", async () => {
    const { posts } = installFetch([status(503, { error: "service unavailable" })]);
    const result = await mk().executeNative("sys", msg, []);
    expect(posts()).toHaveLength(7); // 1 initial + 6 retries, not the widened 429 budget
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("503");
  });
});

describe("cross-provider failover (ZERO_LLM_FALLBACK)", () => {
  const withFallback = (entry: string): void => {
    process.env.OPENAI_API_KEY = "sk-openai-primary";
    process.env.OPENROUTER_API_KEY = "sk-or-fallback";
    process.env["ZERO_LLM_FALLBACK"] = entry;
  };
  const OR = "openrouter:qwen/qwen-2.5-coder-32b-instruct";

  it("fails over to the next provider after exhausting the 429 budget", async () => {
    withFallback(OR);
    process.env["ZERO_LLM_429_MAX_RETRIES"] = "1";
    const { posts } = installFetch([rateLimited("0"), rateLimited("0"), chatText("fallback worked")]);
    const result = await mk().executeNative("sys", msg, []);
    expect(result.stopReason).not.toBe("error");
    expect(result.error).toBeUndefined();
    // Primary: initial + 1 retry; then the fallback.
    expect(posts()).toHaveLength(3);
    expect(posts()[2]!.url).toContain("openrouter.ai");
    expect(posts()[2]!.body?.model).toBe("qwen/qwen-2.5-coder-32b-instruct");
  });

  it("immediately advances the fallback chain on Alibaba Token Plan quota exhaustion", async () => {
    withFallback(OR);
    const { posts } = installFetch([tokenPlanQuota, chatText("fallback after quota")]);
    const result = await mk().executeNative("sys", msg, []);
    expect(result.stopReason).not.toBe("error");
    expect(result.error).toBeUndefined();
    // Quota is never retried: primary quota response, then the declared fallback.
    expect(posts()).toHaveLength(2);
    expect(posts()[1]!.url).toContain("openrouter.ai");
  });

  it("takes the deployed Token Plan, Kimi, Azure chain in order", async () => {
    process.env.QWEN_API_KEY = "sk-sp-qwen-primary";
    process.env.KIMI_API_KEY = "kimi-fallback";
    process.env.AZURE_OPENAI_API_KEY = "azure-fallback";
    process.env.AZURE_OPENAI_BASE_URL = "https://azure.example/openai/v1";
    process.env["ZERO_LLM_FALLBACK"] = "kimi:k3,azure:DeepSeek-V4-Pro";
    const { posts } = installFetch([tokenPlanQuota, tokenPlanQuota, chatText("Azure fallback worked")]);
    const result = await new PiAiRuntime({ type: "api", timeout: 30_000, model: "deepseek-v4-flash-0731" }).executeNative("sys", msg, []);
    expect(result.stopReason).not.toBe("error");
    expect(result.error).toBeUndefined();
    expect(posts().map((c) => new URL(c.url).host)).toEqual(["token-plan.ap-southeast-1.maas.aliyuncs.com", "api.kimi.com", "azure.example"]);
  });

  it("surfaces the terminal error when the fallback chain is exhausted", async () => {
    withFallback(OR);
    process.env["ZERO_LLM_429_MAX_RETRIES"] = "0";
    const { posts } = installFetch([rateLimited("0")]);
    const result = await mk(10_000).executeNative("sys", msg, []);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("429");
    // One attempt (no retries) on the primary and one on the fallback.
    expect(posts()).toHaveLength(2);
  });

  it("surfaces quota exhaustion only after every configured fallback is exhausted", async () => {
    withFallback(OR);
    const { posts } = installFetch([tokenPlanQuota]);
    const result = await mk().executeNative("sys", msg, []);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("insufficient_quota");
    // One immediate attempt per provider; neither weekly quota response retries.
    expect(posts()).toHaveLength(2);
  });

  it("does NOT fail over for non-429 errors", async () => {
    withFallback(OR);
    const { posts } = installFetch([status(400)]);
    const result = await mk(10_000).executeNative("sys", msg, []);
    expect(posts()).toHaveLength(1);
    expect(result.stopReason).toBe("error");
  });
});

describe("operator cancellation (executeNative signal)", () => {
  /** A reply that never answers; only the request's abort signal ends it. */
  const neverAnswers = (): void => {
    vi.stubGlobal("fetch", vi.fn((_url: unknown, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")), { once: true });
    })));
  };

  it("an already-aborted signal costs nothing: no HTTP request at all", async () => {
    const { calls } = installFetch([chatText("never reached")]);
    const operator = new AbortController();
    operator.abort();
    const result = await mk().executeNative("sys", msg, [], undefined, operator.signal);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(result.cancelled).toBe(true);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("cancelled by operator");
    // Distinguishable from the runtime's own abort, which reports a timeout.
    expect(result.error).not.toContain("timed out");
  });

  it("aborts a request already in flight instead of waiting for it", async () => {
    neverAnswers();
    const operator = new AbortController();
    setTimeout(() => operator.abort(), 10);
    const t0 = Date.now();
    const result = await mk().executeNative("sys", msg, [], undefined, operator.signal);
    expect(Date.now() - t0).toBeLessThan(5000); // nowhere near the 30s timeout
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(result.cancelled).toBe(true);
    expect(result.error).toContain("cancelled by operator");
  });

  it("terminates a live SSE read mid-stream and cancels the reader", async () => {
    process.env["ZERO_LLM_STREAM_IDLE_TIMEOUT_MS"] = "5000"; // far longer than the test: the watchdog is not what ends it
    const operator = new AbortController();
    let readerCancelled = false;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const events = [
          { type: "response.created", response: { id: "r1", status: "in_progress" } },
          { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
          { type: "response.content_part.added", output_index: 0, item_id: "msg_1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
          { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: "hi" },
        ];
        controller.enqueue(new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")));
        // then holds the stream open forever
      },
      cancel() { readerCancelled = true; },
    }), { status: 200, headers: { "content-type": "text/event-stream" } })));
    process.env.OPENAI_API_KEY = "test";
    const rt = new PiAiRuntime({ type: "api", timeout: 30_000, provider: "openai", model: "gpt-5.5", env: { OPENAI_API_KEY: "test", OPENAI_WIRE_API: "responses" } });
    const t0 = Date.now();
    // Cancel the moment the first token lands: the operator reading along.
    const result = await rt.executeNative("sys", msg, [], { onDelta: () => operator.abort() }, operator.signal);
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(readerCancelled).toBe(true);
    expect(result.cancelled).toBe(true);
    expect(result.error).toContain("cancelled by operator");
    expect(result.error).not.toContain("stalled");
    expect(result.error).not.toContain("timed out");
  });

  it("does NOT retry a cancelled request", async () => {
    const operator = new AbortController();
    const { posts } = installFetch([(call) => { operator.abort(); return rateLimited("0")(call); }]);
    const result = await mk().executeNative("sys", msg, [], undefined, operator.signal);
    expect(posts()).toHaveLength(1);
    expect(result.cancelled).toBe(true);
    expect(result.error).toContain("cancelled by operator");
  });

  it("does NOT fail over to another provider on a cancelled request", async () => {
    process.env.OPENAI_API_KEY = "sk-openai-primary";
    process.env.OPENROUTER_API_KEY = "sk-or-fallback";
    process.env["ZERO_LLM_429_MAX_RETRIES"] = "0"; // the next stop would be failover
    process.env["ZERO_LLM_FALLBACK"] = "openrouter:qwen/qwen-2.5-coder-32b-instruct";
    __resetFallbackChainForTests();
    const operator = new AbortController();
    const { posts } = installFetch([(call) => { operator.abort(); return rateLimited("0")(call); }]);
    const rt = mk();
    const result = await rt.executeNative("sys", msg, [], undefined, operator.signal);
    expect(posts()).toHaveLength(1);
    expect(rt.resolvedProvider()).toBe("openai"); // the fallback chain was not advanced
    expect(result.cancelled).toBe(true);
  });

  it("a timeout abort is still a timeout, even with an operator signal attached", async () => {
    neverAnswers();
    const result = await mk(60).executeNative("sys", msg, [], undefined, new AbortController().signal);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("timed out");
    expect(result.cancelled).toBeUndefined();
    expect(result.error).not.toContain("cancelled by operator");
  });

  it("with NO signal, success plus retry stay intact and a timeout is reported as a timeout", async () => {
    const { posts } = installFetch([rateLimited("0"), chatText("done")]);
    const ok = await mk().executeNative("sys", msg, []);
    expect(posts()).toHaveLength(2);
    expect(ok.stopReason).toBe("end_turn");
    expect(ok.cancelled).toBeUndefined();

    neverAnswers();
    const timedOut = await mk(60).executeNative("sys", msg, []);
    expect(timedOut.error).toContain("timed out");
    expect(timedOut.cancelled).toBeUndefined();
  });
});
