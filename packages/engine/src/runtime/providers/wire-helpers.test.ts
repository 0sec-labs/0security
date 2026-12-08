import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isRetryableHttpStatus,
  retryBackoffMs,
  parseUsageLimitReached,
  parseRetryAfterMs,
  QuotaExhaustedError,
  OperatorAbortError,
} from "./retry.js";
import {
  parseLlmFallbackChain,
  resolveFailoverProvider,
} from "./fallback.js";

describe("parseRetryAfterMs", () => {
  it("parses the delta-seconds form", () => {
    expect(parseRetryAfterMs("5")).toBe(5000);
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs("  12 ")).toBe(12000);
  });

  it("parses the HTTP-date form as a future delta", () => {
    const future = new Date(Date.now() + 3000).toUTCString();
    const ms = parseRetryAfterMs(future);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(3000);
  });

  it("clamps a past HTTP-date to 0", () => {
    const past = new Date(Date.now() - 10_000).toUTCString();
    expect(parseRetryAfterMs(past)).toBe(0);
  });

  it("returns undefined for absent or unparseable values", () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs(undefined)).toBeUndefined();
    expect(parseRetryAfterMs("")).toBeUndefined();
    expect(parseRetryAfterMs("soon")).toBeUndefined();
  });
});

describe("parseUsageLimitReached", () => {
  it("parses the nested ChatGPT/Codex error shape", () => {
    const resetsAtS = Math.floor(
      new Date("2026-07-19T00:00:00Z").getTime() / 1000,
    );
    const details = parseUsageLimitReached(
      JSON.stringify({
        error: {
          type: "usage_limit_reached",
          message: "You have reached your usage limit.",
          plan_type: "pro",
          resets_at: resetsAtS,
          resets_in_seconds: 172_800,
        },
      }),
    );
    expect(details).toBeDefined();
    expect(details?.planType).toBe("pro");
    expect(details?.resetsAtMs).toBe(resetsAtS * 1000);
    expect(details?.resetsInSeconds).toBe(172_800);
  });

  it("parses Alibaba Token Plan insufficient_quota", () => {
    const details = parseUsageLimitReached(
      JSON.stringify({
        error: {
          message:
            "Your token-plan 1-week quota has been exhausted. The quota will reset at 08-12 21:25:00 UTC.",
          type: "insufficient_quota",
          code: "insufficient_quota",
        },
      }),
    );
    // The reset arrives as message text (month-day, no year): current year,
    // rolling forward a year when that lands in the past.
    const y = new Date().getUTCFullYear();
    let resets = Date.UTC(y, 7, 12, 21, 25, 0);
    if (resets <= Date.now()) resets = Date.UTC(y + 1, 7, 12, 21, 25, 0);
    expect(details).toEqual({
      quotaKind: "insufficient_quota",
      planType: "token-plan",
      resetsAtMs: resets,
    });
  });

  it("parses the Alibaba text reset without a UTC suffix (5-hour form)", () => {
    const details = parseUsageLimitReached(
      JSON.stringify({
        error: {
          message:
            "Your token-plan 5-hour quota has been exhausted. The quota will reset at 12-31 15:24:00.",
          type: "insufficient_quota",
          code: "insufficient_quota",
        },
      }),
    );
    const y = new Date().getUTCFullYear();
    let resets = Date.UTC(y, 11, 31, 15, 24, 0);
    if (resets <= Date.now()) resets = Date.UTC(y + 1, 11, 31, 15, 24, 0);
    expect(details?.resetsAtMs).toBe(resets);
  });

  it("derives resetsAtMs from resets_in_seconds when resets_at is absent", () => {
    const before = Date.now();
    const details = parseUsageLimitReached(
      JSON.stringify({
        error: { type: "usage_limit_reached", resets_in_seconds: 3600 },
      }),
    );
    const after = Date.now();
    expect(details?.resetsInSeconds).toBe(3600);
    expect(details?.resetsAtMs).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(details?.resetsAtMs).toBeLessThanOrEqual(after + 3_600_000);
  });

  it("accepts the un-nested (top-level) shape", () => {
    const details = parseUsageLimitReached(
      JSON.stringify({ type: "usage_limit_reached", plan_type: "plus" }),
    );
    expect(details?.planType).toBe("plus");
  });

  it("returns undefined for regular 429 bodies and non-JSON", () => {
    expect(
      parseUsageLimitReached('{"detail":"rate limit exceeded"}'),
    ).toBeUndefined();
    expect(
      parseUsageLimitReached('{"error":{"type":"rate_limit_exceeded"}}'),
    ).toBeUndefined();
    expect(parseUsageLimitReached("not json")).toBeUndefined();
    expect(parseUsageLimitReached("")).toBeUndefined();
  });
});

describe("QuotaExhaustedError", () => {
  it("carries the typed quota fields", () => {
    const err = new QuotaExhaustedError("msg", {
      quotaKind: "usage_limit_reached",
      planType: "pro",
      resetsAtMs: 1_784_428_800_000,
      resetsInSeconds: 172_800,
    });
    expect(err.name).toBe("QuotaExhaustedError");
    expect(err.quotaKind).toBe("usage_limit_reached");
    expect(err.planType).toBe("pro");
    expect(err.resetsAtMs).toBe(1_784_428_800_000);
    expect(err.resetsInSeconds).toBe(172_800);
    expect(err).toBeInstanceOf(Error);
  });
});

describe("isRetryableHttpStatus", () => {
  it("retries 429 and transient 5xx", () => {
    for (const s of [429, 500, 502, 503, 504]) {
      expect(isRetryableHttpStatus(s)).toBe(true);
    }
  });

  it("does not retry auth/bad-request 4xx or success 2xx", () => {
    for (const s of [200, 400, 401, 403, 404, 422]) {
      expect(isRetryableHttpStatus(s)).toBe(false);
    }
  });
});

describe("retryBackoffMs", () => {
  it("grows with attempt and stays within the jittered ceiling", () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const ms = retryBackoffMs(attempt);
      const ceiling = Math.min(20_000, 500 * 2 ** attempt);
      expect(ms).toBeGreaterThanOrEqual(250);
      expect(ms).toBeLessThanOrEqual(ceiling + 250);
    }
  });
});


describe("parseLlmFallbackChain", () => {
  const origVal = process.env["ZERO_LLM_FALLBACK"];
  afterEach(() => {
    if (origVal === undefined) delete process.env["ZERO_LLM_FALLBACK"];
    else process.env["ZERO_LLM_FALLBACK"] = origVal;
  });

  it("returns empty when unset", () => {
    delete process.env["ZERO_LLM_FALLBACK"];
    expect(parseLlmFallbackChain()).toEqual([]);
  });

  it("returns empty for empty string", () => {
    process.env["ZERO_LLM_FALLBACK"] = "";
    expect(parseLlmFallbackChain()).toEqual([]);
  });

  it("parses a single entry", () => {
    process.env["ZERO_LLM_FALLBACK"] = "azure:gpt-5-deployment";
    expect(parseLlmFallbackChain()).toEqual([
      { provider: "azure", model: "gpt-5-deployment" },
    ]);
  });

  it("parses multiple entries in order", () => {
    process.env["ZERO_LLM_FALLBACK"] = "deepseek:deepseek-v4-flash,azure:gpt-5-deployment,openrouter:qwen/qwen-2.5-coder-32b-instruct";
    expect(parseLlmFallbackChain()).toEqual([
      { provider: "deepseek", model: "deepseek-v4-flash" },
      { provider: "azure", model: "gpt-5-deployment" },
      { provider: "openrouter", model: "qwen/qwen-2.5-coder-32b-instruct" },
    ]);
  });

  it("skips unknown providers with a warning", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    process.env["ZERO_LLM_FALLBACK"] = "unknown:foo,hosted:retired,openai:gpt-4o";
    expect(parseLlmFallbackChain()).toEqual([
      { provider: "openai", model: "gpt-4o" },
    ]);
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("unknown provider"));
    stderrSpy.mockRestore();
  });

  it("skips malformed entries with a warning", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    process.env["ZERO_LLM_FALLBACK"] = "justprovider,openai:gpt-4o";
    expect(parseLlmFallbackChain()).toEqual([
      { provider: "openai", model: "gpt-4o" },
    ]);
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("malformed"));
    stderrSpy.mockRestore();
  });
});

describe("resolveFailoverProvider", () => {
  const origEnv = { ...process.env };
  afterEach(() => {
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
  });

  it("returns undefined when the provider's auth env is absent", () => {
    delete process.env.DEEPSEEK_API_KEY;
    expect(resolveFailoverProvider("deepseek", "deepseek-v4-flash")).toBeUndefined();
  });

  it("resolves deepseek when key is present", () => {
    // Synthetic provider-auth fixture; resolution only, no network request.
    // foxguard: ignore[js/no-hardcoded-secret]
    process.env.DEEPSEEK_API_KEY = "ds-key";
    const cfg = resolveFailoverProvider("deepseek", "deepseek-v4-flash");
    expect(cfg).not.toBeUndefined();
    expect(cfg!.apiKey).toBe("ds-key");
    expect(cfg!.wireApi).toBe("responses");
  });

  it("resolves openrouter when key is present", () => {
    // Synthetic provider-auth fixture; resolution only, no network request.
    // foxguard: ignore[js/no-hardcoded-secret]
    process.env.OPENROUTER_API_KEY = "sk-or-fallback";
    const cfg = resolveFailoverProvider("openrouter", "qwen/qwen-2.5-coder-32b-instruct");
    expect(cfg).not.toBeUndefined();
    expect(cfg!.apiKey).toBe("sk-or-fallback");
    expect(cfg!.wireApi).toBe("chat_completions");
  });

  it("resolves azure when key and base URL are present", () => {
    // Synthetic provider-auth fixture; resolution only, no network request.
    // foxguard: ignore[js/no-hardcoded-secret]
    process.env.AZURE_OPENAI_API_KEY = "az-key";
    process.env.AZURE_OPENAI_BASE_URL = "https://test.openai.azure.com";
    const cfg = resolveFailoverProvider("azure", "gpt-5-deployment");
    expect(cfg).not.toBeUndefined();
    expect(cfg!.apiKey).toBe("az-key");
    expect(cfg!.baseUrl).toContain("azure.com");
  });

  it("returns undefined for azure when base URL is missing", () => {
    // Synthetic provider-auth fixture; resolution only, no network request.
    // foxguard: ignore[js/no-hardcoded-secret]
    process.env.AZURE_OPENAI_API_KEY = "az-key";
    delete process.env.AZURE_OPENAI_BASE_URL;
    // No base URL from the codex config either (no file present)
    expect(resolveFailoverProvider("azure", "gpt-5")).toBeUndefined();
  });

  it("resolves anthropic when key is present", () => {
    // Synthetic provider-auth fixture; resolution only, no network request.
    // foxguard: ignore[js/no-hardcoded-secret]
    process.env.ANTHROPIC_API_KEY = "sk-ant-fallback";
    const cfg = resolveFailoverProvider("anthropic", "claude-sonnet-4-20250514");
    expect(cfg).not.toBeUndefined();
    expect(cfg!.apiKey).toBe("sk-ant-fallback");
  });

  it("resolves OpenCode models to their documented native wires", () => {
    // Test fixture, literal non-secret key.
    // foxguard: ignore[js/no-hardcoded-secret]
    process.env.OPENCODE_API_KEY = "zen-key";
    const spark = resolveFailoverProvider("opencode", "muse-spark-1.3-contributor-free");
    expect(spark).toMatchObject({
      apiKey: "zen-key",
      baseUrl: "https://opencode.ai/zen/v1",
      wireApi: "responses",
    });
    expect(resolveFailoverProvider("opencode", "mimo-v2.5-free")?.wireApi)
      .toBe("chat_completions");
    expect(resolveFailoverProvider("opencode", "opencode/claude-opus-4-7")?.wireApi)
      .toBe("anthropic_messages");
    expect(resolveFailoverProvider("opencode", "opencode/gemini-3.8-flash")?.wireApi)
      .toBe("google_generate_content");
  });
});


describe("OperatorAbortError", () => {
  it("names the cancellation error type like the other typed wire errors", () => {
    const err = new OperatorAbortError();
    expect(err.name).toBe("OperatorAbortError");
    expect(err).toBeInstanceOf(Error);
  });
});
