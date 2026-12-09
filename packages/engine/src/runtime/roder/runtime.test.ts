import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetChatGptCodexAuthStateForTests } from "../providers/codex-auth.js";
import { BEDROCK_CREDENTIAL_CHAIN_MARKER } from "../providers/provider-config.js";
import type { NativeMessage, NativeToolDef } from "../types.js";
import { RoderClient, shutdownAllRoderClients, type RoderInferRequest } from "./client.js";
import { resolveRoderRoute } from "./route.js";
import { RoderRuntime, isRoderRuntimeSelected } from "./runtime.js";
import { __resetRoderWasmCacheForTests, type RoderWasmCore } from "./wasm.js";

const userMsg = (text: string): NativeMessage => ({ role: "user", content: [{ type: "text", text }] });
const tool: NativeToolDef = {
  name: "echo",
  description: "echo",
  input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
};

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "roder-runtime-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeMockWasmCore(): RoderWasmCore {
  return {
    roder_runtime_version: () => "0.4.45-wasm-mock",
    map_request_json: (raw) => {
      const req = JSON.parse(raw) as RoderInferRequest;
      return JSON.stringify({
        ok: true,
        value: {
          url: `${req.base_url}/v1/messages`,
          method: "POST",
          headers: { "x-api-key": req.api_key, ...req.headers },
          body: JSON.stringify({ model: req.model, prompt_cache_key: req.prompt_cache_key }),
          stream_state: { text: "" },
        },
      });
    },
    parse_stream_chunk_json: (raw) => {
      const { id, state, chunk } = JSON.parse(raw) as { id: string; state: { text: string }; chunk: string };
      return JSON.stringify({
        ok: true,
        value: {
          state: { text: `${state.text}${chunk}` },
          events: [{ id, type: "text_delta", text: chunk }],
        },
      });
    },
    finish_stream_json: (raw) => {
      const { id, state, duration_ms } = JSON.parse(raw) as {
        id: string;
        state: { text: string };
        duration_ms: number;
      };
      return JSON.stringify({
        ok: true,
        value: {
          terminal: {
            id,
            type: "done",
            content: [{ type: "text", text: state.text }],
            stop_reason: "end_turn",
            usage: { input_tokens: 15, output_tokens: 5, cached_input_tokens: 3, cache_write_tokens: 0 },
            duration_ms,
          },
        },
      });
    },
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  __resetChatGptCodexAuthStateForTests();
  __resetRoderWasmCacheForTests();
  await shutdownAllRoderClients();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("RoderRuntime fauxResponses offline test seam", () => {
  it("streams text, thinking, tool_use, usage, cancel, timeout, errors, and legacy execute()", async () => {
    const rt = new RoderRuntime(
      { type: "api", timeout: 5_000, model: "faux-1" },
      {
        fauxResponses: [
          {
            text: "hello world",
            usage: { input_tokens: 11, output_tokens: 4, cached_input_tokens: 0, cache_write_tokens: 0 },
          },
          {
            thinking: "need echo",
            tool_calls: [{ id: "call_1", name: "echo", input: { text: "x" } }],
            stop_reason: "tool_use",
          },
          { error: "bad request" },
          { text: "pong" },
        ],
      },
    );
    expect(await rt.isAvailable()).toBe(true);
    expect(rt.getConfigurationDiagnostics().valid).toBe(true);

    const deltas: Array<[string, string]> = [];
    const onUsage = vi.fn();
    const r1 = await rt.executeNative("sys", [userMsg("hi")], [], { onDelta: (s, t) => deltas.push([s, t]), onUsage });
    expect(r1.stopReason).toBe("end_turn");
    expect(r1.content).toEqual([{ type: "text", text: "hello world" }]);
    expect(deltas).toEqual([["assistant_response", "hello world"]]);
    expect(r1.usage).toEqual({ inputTokens: 11, outputTokens: 4 });
    expect(onUsage).toHaveBeenCalledTimes(1);

    const thinking: string[] = [];
    const reasoning: string[] = [];
    const r2 = await rt.executeNative("sys", [userMsg("go")], [tool], {
      onThinking: (t) => thinking.push(t),
      onDelta: (s, t) => { if (s === "reasoning") reasoning.push(t); },
    });
    expect(r2.stopReason).toBe("tool_use");
    expect(r2.content).toEqual([{ type: "tool_use", id: "call_1", name: "echo", input: { text: "x" } }]);
    expect(thinking.join("")).toBe("need echo");
    expect(reasoning.join("")).toBe("need echo");

    const r3 = await rt.executeNative("sys", [userMsg("err")], []);
    expect(r3.stopReason).toBe("error");
    expect(r3.error).toContain("bad request");

    const legacy = await rt.execute("ping", { systemPrompt: "s" });
    expect(legacy).toMatchObject({ output: "pong", exitCode: 0, timedOut: false });

    const slowRt = new RoderRuntime(
      { type: "api", timeout: 60, model: "faux-1" },
      { fauxResponses: [{ delay_ms: 2_000, text: "slow" }, { delay_ms: 2_000, text: "slow" }] },
    );
    const preAborted = new AbortController();
    preAborted.abort();
    expect(await slowRt.executeNative("", [userMsg("a")], [], undefined, preAborted.signal)).toMatchObject({
      cancelled: true,
      stopReason: "error",
    });

    const midAbort = new AbortController();
    const pendingCancel = slowRt.executeNative("", [userMsg("a")], [], undefined, midAbort.signal);
    setTimeout(() => midAbort.abort(), 15);
    expect(await pendingCancel).toMatchObject({ cancelled: true, stopReason: "error" });

    const timedOut = await slowRt.executeNative("", [userMsg("a")], []);
    expect(timedOut).toMatchObject({ timedOut: true, stopReason: "error" });
    expect(timedOut.cancelled).toBeUndefined();
  });
});

describe("RoderRuntime backend selection (WASM core, ZERO_RODER_PATH, and fail-fast)", () => {
  it("fails fast naming ZERO_RODER_PATH and ZERO_RODER_WASM_PATH when neither is set", async () => {
    const rt = new RoderRuntime({
      type: "api",
      timeout: 5_000,
      provider: "anthropic",
      apiKey: "sk-ant-test-0123456789",
      model: "claude-sonnet-4-5",
      env: { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_RODER_PATH: "", ZERO_RODER_WASM_PATH: "" },
    });
    expect(await rt.isAvailable()).toBe(false);
    const diag = rt.getConfigurationDiagnostics();
    expect(diag.valid).toBe(false);
    expect(diag.fatalError).toMatch(/ZERO_RODER_PATH/);
    expect(diag.fatalError).toMatch(/ZERO_RODER_WASM_PATH/);

    const res = await rt.executeNative("sys", [userMsg("hi")], []);
    expect(res.stopReason).toBe("error");
    expect(res.error).toMatch(/ZERO_RODER_PATH/);
    expect(res.error).toMatch(/ZERO_RODER_WASM_PATH/);
  });

  it("executes in-process via injected wasmCore + httpClient seam and via ZERO_RODER_WASM_PATH", async () => {
    const httpClient = vi.fn(async () => new Response("wasm streamed reply", { status: 200 }));
    const rt = new RoderRuntime(
      {
        type: "api",
        timeout: 5_000,
        provider: "anthropic",
        apiKey: "sk-ant-wasm-0123456789",
        model: "claude-sonnet-4-5",
        env: { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1" },
      },
      { wasmCore: makeMockWasmCore(), httpClient: httpClient as unknown as typeof fetch },
    );

    expect(await rt.isAvailable()).toBe(true);
    expect(rt.getConfigurationDiagnostics().valid).toBe(true);
    const deltas: string[] = [];
    const res = await rt.executeNative("sys", [userMsg("hi")], [], {
      onDelta: (scope, text) => { if (scope === "assistant_response") deltas.push(text); },
    });
    expect(res.stopReason).toBe("end_turn");
    expect(res.content).toEqual([{ type: "text", text: "wasm streamed reply" }]);
    expect(deltas.join("")).toBe("wasm streamed reply");
    expect(res.usage).toEqual({ inputTokens: 15, outputTokens: 5, cachedInputTokens: 3 });

    // Load from ZERO_RODER_WASM_PATH on disk (taking precedence even when ZERO_RODER_PATH is unset).
    const dir = makeTempDir();
    const modPath = join(dir, "roder_wasm.cjs");
    writeFileSync(
      modPath,
      `module.exports = {
        roder_runtime_version: () => "0.4.45-disk",
        map_request_json: (raw) => {
          const req = JSON.parse(raw);
          return JSON.stringify({ ok: true, value: { url: req.base_url + "/v1/messages", method: "POST", body: "{}" } });
        },
        parse_stream_chunk_json: (raw) => {
          const { id, chunk } = JSON.parse(raw);
          return JSON.stringify({ ok: true, value: { state: chunk, events: [{ id, type: "text_delta", text: chunk }] } });
        },
        finish_stream_json: (raw) => {
          const { id, state, duration_ms } = JSON.parse(raw);
          return JSON.stringify({ ok: true, value: { terminal: { id, type: "done", content: [{ type: "text", text: state }], stop_reason: "end_turn", duration_ms } } });
        },
      };`,
      "utf8",
    );
    const diskRt = new RoderRuntime(
      {
        type: "api",
        timeout: 5_000,
        provider: "anthropic",
        apiKey: "sk-ant-disk-0123456789",
        model: "claude-sonnet-4-5",
        env: { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_RODER_WASM_PATH: modPath },
      },
      { httpClient: vi.fn(async () => new Response("from disk wasm", { status: 200 })) as unknown as typeof fetch },
    );
    expect(await diskRt.isAvailable()).toBe(true);
    const diskRes = await diskRt.executeNative("sys", [userMsg("hi")], []);
    expect(diskRes.content).toEqual([{ type: "text", text: "from disk wasm" }]);
  });

  it("spawns an operator-supplied executable via ZERO_RODER_PATH over NDJSON stdio", async () => {
    const dir = makeTempDir();
    const fakeBin = join(dir, "roder-0sec");
    writeFileSync(
      fakeBin,
      `#!${process.execPath}
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  for (;;) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const req = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (req.type === "infer") {
      process.stdout.write(JSON.stringify({ id: req.id, type: "text_delta", text: "from external bin" }) + "\\n");
      process.stdout.write(JSON.stringify({
        id: req.id,
        type: "done",
        content: [{ type: "text", text: "from external bin" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 9, output_tokens: 3, cached_input_tokens: 0, cache_write_tokens: 0 },
        duration_ms: 2,
      }) + "\\n");
    }
  }
});
`,
      "utf8",
    );
    chmodSync(fakeBin, 0o755);

    const rt = new RoderRuntime({
      type: "api",
      timeout: 5_000,
      provider: "anthropic",
      apiKey: "sk-ant-bin-0123456789",
      model: "claude-sonnet-4-5",
      env: { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_RODER_PATH: fakeBin, ZERO_RODER_WASM_PATH: "" },
    });
    expect(await rt.isAvailable()).toBe(true);
    expect(rt.getConfigurationDiagnostics().valid).toBe(true);
    const res = await rt.executeNative("sys", [userMsg("hello")], []);
    expect(res.stopReason).toBe("end_turn");
    expect(res.content).toEqual([{ type: "text", text: "from external bin" }]);
    expect(res.usage).toEqual({ inputTokens: 9, outputTokens: 3 });
  });
});

describe("RoderRuntime routes, guardrails, and review regression fixes", () => {
  const cleanEnv = {
    ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
    ZERO_CODEX_AUTH_JSON_PATH: "/nonexistent/auth.json",
  } as NodeJS.ProcessEnv;

  it("resolves supported providers and refuses unsupported routes", () => {
    expect(isRoderRuntimeSelected({})).toBe(false);
    expect(isRoderRuntimeSelected({ ZERO_RUNTIME: "pi-ai" })).toBe(false);
    expect(isRoderRuntimeSelected({ ZERO_RUNTIME: "roder" })).toBe(true);
    expect(isRoderRuntimeSelected({ ZERO_RUNTIME: "roder" }, { ZERO_RUNTIME: "pi-ai" })).toBe(false);

    expect(
      resolveRoderRoute({ type: "api", timeout: 1, provider: "anthropic", apiKey: "sk-ant-x", model: "claude-sonnet-4-5" }, cleanEnv),
    ).toMatchObject({ roderProvider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" });

    expect(
      resolveRoderRoute({ type: "api", timeout: 1, provider: "openrouter", apiKey: "sk-or-x", model: "openrouter/anthropic/claude-sonnet-4.5" }, cleanEnv),
    ).toMatchObject({ roderProvider: "openrouter", api: "openai-completions", model: "anthropic/claude-sonnet-4.5" });

    expect(
      resolveRoderRoute({ type: "api", timeout: 1, provider: "google", apiKey: "g-key", model: "gemini-2.5-flash" }, cleanEnv),
    ).toMatchObject({ roderProvider: "google", api: "google-generative-ai", apiKey: "g-key" });

    expect(
      resolveRoderRoute({ type: "api", timeout: 1, provider: "openai", apiKey: "sk-x", model: "gpt-6-luna" }, cleanEnv),
    ).toMatchObject({ roderProvider: "openai", api: "openai-responses" });

    expect(
      resolveRoderRoute({ type: "api", timeout: 1, provider: "chatgpt-codex", model: "gpt-6-luna" }, {
        ...cleanEnv,
        ZERO_CHATGPT_ACCESS_TOKEN: "eyJ.eyJ9.sig",
      }),
    ).toMatchObject({ roderProvider: "chatgpt-codex", api: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex" });

    for (const [provider, model] of [
      ["z-ai", "glm-5.3"],
      ["kimi", "k3"],
      ["qwen", "qwen3.8-max"],
      ["opencode", "muse-spark-1.3-contributor-free"],
      ["azure", "gpt-5"],
    ] as const) {
      expect(() =>
        resolveRoderRoute(
          { type: "api", timeout: 1, provider, model },
          {
            ...cleanEnv,
            Z_AI_API_KEY: "x",
            KIMI_API_KEY: "x",
            QWEN_API_KEY: "x",
            OPENCODE_API_KEY: "x",
            AZURE_OPENAI_API_KEY: "x",
            AZURE_OPENAI_BASE_URL: "https://x.openai.azure.com",
            AZURE_OPENAI_MODEL: "gpt-5",
          },
        ),
      ).toThrow(/does not support provider/);
    }
    expect(() =>
      resolveRoderRoute({ type: "api", timeout: 1, provider: "openai", apiKey: "k", cyberAccessProgram: "standard" }, cleanEnv),
    ).toThrow(/cyber access/);
  });

  it("enforces forkForSubagent operator guardrails (singleModel, agentModels) and distinct per-conversation cache keys", async () => {
    const seenReqs: Array<Omit<RoderInferRequest, "type">> = [];
    const fakeClient = {
      infer: vi.fn(async (req: Omit<RoderInferRequest, "type">) => {
        seenReqs.push(req);
        return { id: req.id, type: "done", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", duration_ms: 1 };
      }),
    } as unknown as RoderClient;

    const rt = new RoderRuntime(
      {
        type: "api",
        timeout: 5_000,
        provider: "anthropic",
        apiKey: "sk-ant-fork-0123456789",
        model: "claude-sonnet-4-5",
        agentModels: { scout: "claude-haiku-4-5" },
        env: { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_MAX_COMPLETION_TOKENS: "777" },
      },
      { client: fakeClient },
    );

    expect(rt.outputTokenLimit).toBe(777);
    const childSame = await rt.forkForSubagent(1_000);
    expect(childSame.resolvedModel()).toBe("claude-sonnet-4-5");
    expect((await rt.forkForSubagent(1_000, { role: "scout" })).resolvedModel()).toBe("claude-haiku-4-5");
    await expect(rt.forkForSubagent(1_000, { model: "claude-opus-4-5" })).rejects.toThrow(/not operator-approved/);

    // singleModel forces parent model regardless of requested role/model.
    rt.reconfigure({ singleModel: true });
    expect((await rt.forkForSubagent(1_000, { role: "scout", model: "claude-haiku-4-5" })).resolvedModel()).toBe(
      "claude-sonnet-4-5",
    );

    await rt.executeNative("sys", [userMsg("one")], []);
    await childSame.executeNative("sys", [userMsg("two")], []);
    expect(seenReqs).toHaveLength(2);
    expect(seenReqs[0]!.prompt_cache_key).toBeTruthy();
    expect(seenReqs[0]!.prompt_cache_key).toBe(seenReqs[0]!.session_id);
    expect(seenReqs[0]!.prompt_cache_key).not.toBe(seenReqs[1]!.prompt_cache_key);
  });

  it("handles empty/whitespace ZERO_REASONING_EFFORT without disabling reasoningConfiguration and inherits across forks", async () => {
    const baseCfg = {
      type: "api" as const,
      timeout: 5_000,
      provider: "chatgpt-codex" as const,
      model: "gpt-6-luna",
      env: {
        ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
        ZERO_CHATGPT_ACCESS_TOKEN:
          "eyJ.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjdC0xIn19.sig",
      },
    };
    const parent = new RoderRuntime({ ...baseCfg, env: { ...baseCfg.env, ZERO_REASONING_EFFORT: "medium" } });
    expect(parent.reasoningConfiguration()?.effort).toBe("medium");
    parent.setReasoningEffort("high");
    const child = await parent.forkForSubagent(5_000);
    expect(child.reasoningConfiguration()?.effort).toBe("high");

    for (const emptyVal of ["", "   "]) {
      const rt = new RoderRuntime({ ...baseCfg, env: { ...baseCfg.env, ZERO_REASONING_EFFORT: emptyVal } });
      expect(rt.reasoningConfiguration()?.effort).toBe("medium");
      expect(() => rt.setReasoningEffort("high")).not.toThrow();
      expect(rt.reasoningConfiguration()?.effort).toBe("high");
    }
  });

  it("classifies safetyTimeout as timedOut: true (never cancelled: true) even when child replies cancelled", async () => {
    vi.useFakeTimers();
    const fakeClient = {
      infer: vi.fn(
        (req: { id: string; provider: string }, opts?: { signal?: AbortSignal }) =>
          new Promise((resolve) => {
            opts?.signal?.addEventListener(
              "abort",
              () =>
                resolve({
                  id: req.id,
                  type: "error",
                  kind: "cancelled",
                  message: `${req.provider} request cancelled by operator`,
                  retryable: false,
                  cancelled: true,
                  timed_out: false,
                }),
              { once: true },
            );
          }),
      ),
    } as unknown as RoderClient;

    const runtime = new RoderRuntime(
      {
        type: "api",
        timeout: 50,
        provider: "anthropic",
        apiKey: "sk-ant-safety-0123456789",
        model: "claude-sonnet-4-5",
        env: { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1" },
      },
      { client: fakeClient },
    );

    const pending = runtime.executeNative("sys", [userMsg("hi")], []);
    await vi.advanceTimersByTimeAsync(5_100);
    const result = await pending;
    expect(result.timedOut).toBe(true);
    expect(result.cancelled).toBeUndefined();
    expect(result.stopReason).toBe("error");

    const opAbort = new AbortController();
    const pendingOp = runtime.executeNative("sys", [userMsg("hi")], [], undefined, opAbort.signal);
    opAbort.abort();
    const opResult = await pendingOp;
    expect(opResult.cancelled).toBe(true);
    expect(opResult.timedOut).toBeUndefined();
  });

  it("shares live ChatGptCodexAuthState singleflight across parallel forks and deduplicates rehydrated bindings", async () => {
    const mkJwt = (expDelta: number): string =>
      "eyJ." +
      Buffer.from(
        JSON.stringify({
          exp: Math.floor(Date.now() / 1000) + expDelta,
          "https://api.openai.com/auth": { chatgpt_account_id: "acct_sf_1" },
        }),
      ).toString("base64url") +
      ".sig";
    const expiredJwt = mkJwt(-60);
    const freshJwt = mkJwt(3600);

    let refreshCount = 0;
    const seenTokens: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("/oauth/token")) {
          refreshCount += 1;
          await new Promise((r) => setTimeout(r, 20));
          return new Response(
            JSON.stringify({ access_token: freshJwt, refresh_token: `rt_rotated_${refreshCount}_999`, expires_in: 3600 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`unexpected url: ${url}`);
      }),
    );

    const fakeClient = {
      infer: vi.fn(async (req: { id: string; codex_auth?: { access_token?: string } }) => {
        seenTokens.push(req.codex_auth?.access_token ?? "");
        return { id: req.id, type: "done", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", duration_ms: 1 };
      }),
    } as unknown as RoderClient;

    const parent = new RoderRuntime(
      {
        type: "api",
        timeout: 5_000,
        provider: "chatgpt-codex",
        model: "gpt-6-luna",
        env: {
          ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
          ZERO_CHATGPT_ACCESS_TOKEN: expiredJwt,
          ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: "rt_initial_secret_999999",
          ZERO_CHATGPT_ACCOUNT_ID: "acct_sf_1",
        },
      },
      { client: fakeClient },
    );

    const [childA, childB] = await Promise.all([parent.forkForSubagent(5_000), parent.forkForSubagent(5_000)]);
    const [resA, resB] = await Promise.all([
      childA.executeNative("sys", [userMsg("a")], []),
      childB.executeNative("sys", [userMsg("b")], []),
    ]);
    expect(resA.stopReason).toBe("end_turn");
    expect(resB.stopReason).toBe("end_turn");
    expect(refreshCount).toBe(1);
    expect(seenTokens).toEqual([freshJwt, freshJwt]);

    const binding = parent.exportPrivateWorkerBinding();
    const w1 = RoderRuntime.fromPrivateWorkerBinding(JSON.parse(JSON.stringify(binding)));
    const w2 = RoderRuntime.fromPrivateWorkerBinding(JSON.parse(JSON.stringify(binding)));
    expect((w1 as unknown as { codexAuthState?: unknown }).codexAuthState).toBe(
      (w2 as unknown as { codexAuthState?: unknown }).codexAuthState,
    );
  });

  it("preserves ZERO_RODER_PATH & ZERO_RODER_WASM_PATH in worker bindings and redacts secrets without mangling Bedrock marker", async () => {
    const rt = new RoderRuntime({
      type: "api",
      timeout: 5_000,
      provider: "anthropic",
      apiKey: "sk-ant-binding-0123456789",
      model: "claude-sonnet-4-5",
      env: {
        ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
        ZERO_RUNTIME: "roder",
        ZERO_RODER_PATH: "/custom/roder-0sec",
        ZERO_RODER_WASM_PATH: "/custom/roder_wasm.cjs",
      },
    });
    const binding = rt.exportPrivateWorkerBinding();
    expect(binding.runtimeKind).toBe("roder");
    expect(binding.env).toMatchObject({
      ZERO_RUNTIME: "roder",
      ZERO_RODER_PATH: "/custom/roder-0sec",
      ZERO_RODER_WASM_PATH: "/custom/roder_wasm.cjs",
    });

    const validJwt =
      "eyJ." +
      Buffer.from(
        JSON.stringify({
          exp: Math.floor(Date.now() / 1000) + 3600,
          "https://api.openai.com/auth": { chatgpt_account_id: "acct_redact_1" },
        }),
      ).toString("base64url") +
      ".sig";
    const codexRefreshSecret = "rt_super_secret_refresh_token_12345";
    const codexRt = new RoderRuntime(
      {
        type: "api",
        timeout: 5_000,
        provider: "chatgpt-codex",
        model: "gpt-6-luna",
        env: {
          ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
          ZERO_CHATGPT_ACCESS_TOKEN: validJwt,
          ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: codexRefreshSecret,
        },
      },
      {
        client: {
          infer: vi.fn(async (req: { id: string }) => ({
            id: req.id,
            type: "error",
            kind: "provider_error",
            message: `echoed ${codexRefreshSecret}`,
            retryable: false,
            cancelled: false,
            timed_out: false,
          })),
        } as unknown as RoderClient,
      },
    );
    const codexErr = await codexRt.executeNative("sys", [userMsg("hi")], []);
    expect(codexErr.error).not.toContain(codexRefreshSecret);
    expect(codexErr.error).toContain("[redacted]");

    const awsSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const awsSession = "IQoJb3JpZ2luX2VjECSessionTokenSecret12345";
    const bedrockRt = new RoderRuntime(
      {
        type: "api",
        timeout: 5_000,
        provider: "bedrock",
        model: "global.anthropic.claude-sonnet-4-5-20250929-v1:0",
        env: {
          ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
          AWS_ACCESS_KEY_ID: "AKIATESTONLY",
          AWS_SECRET_ACCESS_KEY: awsSecret,
          AWS_SESSION_TOKEN: awsSession,
          AWS_REGION: "us-east-1",
        },
      },
      {
        client: {
          infer: vi.fn(async (req: { id: string }) => ({
            id: req.id,
            type: "error",
            kind: "provider_error",
            message: `bedrock via ${BEDROCK_CREDENTIAL_CHAIN_MARKER} secret=${awsSecret} session=${awsSession}`,
            retryable: false,
            cancelled: false,
            timed_out: false,
          })),
        } as unknown as RoderClient,
      },
    );
    const bedrockErr = await bedrockRt.executeNative("sys", [userMsg("hi")], []);
    expect(bedrockErr.error).toContain(BEDROCK_CREDENTIAL_CHAIN_MARKER);
    expect(bedrockErr.error).not.toContain(awsSecret);
    expect(bedrockErr.error).not.toContain(awsSession);
  });

  it("rotates conversationId and retries once on pre-output stale previous_response_id errors", async () => {
    const validJwt =
      "hdr." +
      Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_ws_retry" } })).toString(
        "base64url",
      ) +
      ".sig";
    const baseCfg = {
      type: "api" as const,
      timeout: 5_000,
      provider: "chatgpt-codex" as const,
      model: "gpt-6-luna",
      env: {
        ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
        ZERO_CHATGPT_ACCESS_TOKEN: validJwt,
        ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: "",
      },
    };

    // 1. Pre-output Invalid `previous_response_id`. rotates session_id / prompt_cache_key and succeeds.
    const seenSessionIds: Array<string | undefined> = [];
    const retryNotices: unknown[] = [];
    let attempt = 0;
    const rtOk = new RoderRuntime(baseCfg, {
      client: {
        infer: vi.fn(async (req: RoderInferRequest) => {
          seenSessionIds.push(req.session_id);
          attempt++;
          if (attempt === 1) {
            return {
              id: req.id,
              type: "error" as const,
              kind: "stream_error",
              message: "Responses stream error (error): Invalid `previous_response_id`.",
              retryable: false,
              cancelled: false,
              timed_out: false,
            };
          }
          return {
            id: req.id,
            type: "done" as const,
            content: [{ type: "text" as const, text: "recovered" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 3, cached_input_tokens: 0, cache_write_tokens: 0 },
            duration_ms: 12,
          };
        }),
      } as unknown as RoderClient,
    });
    const okRes = await rtOk.executeNative("sys", [userMsg("hi")], [], {
      onRetry: (n) => retryNotices.push(n),
    });
    expect(okRes.stopReason).toBe("end_turn");
    expect(okRes.content).toEqual([{ type: "text", text: "recovered" }]);
    expect(seenSessionIds).toHaveLength(2);
    expect(seenSessionIds[0]).toBeTruthy();
    expect(seenSessionIds[1]).toBeTruthy();
    expect(seenSessionIds[1]).not.toBe(seenSessionIds[0]);
    expect(retryNotices).toHaveLength(1);

    // 2. Does NOT retry once output has already streamed before the error.
    let partialCalls = 0;
    const rtPartial = new RoderRuntime(baseCfg, {
      client: {
        infer: vi.fn(async (req: RoderInferRequest, opts?: { onEvent?: (ev: unknown) => void }) => {
          partialCalls++;
          opts?.onEvent?.({ id: req.id, type: "text_delta", text: "partial" });
          return {
            id: req.id,
            type: "error" as const,
            kind: "stream_error",
            message: "Responses stream error (error): Invalid `previous_response_id`.",
            retryable: false,
            cancelled: false,
            timed_out: false,
          };
        }),
      } as unknown as RoderClient,
    });
    const partialRes = await rtPartial.executeNative("sys", [userMsg("hi")], []);
    expect(partialRes.stopReason).toBe("error");
    expect(partialCalls).toBe(1);

    // 3. Bounded to 1 retry (two consecutive stale errors fail cleanly).
    let boundedCalls = 0;
    const rtBounded = new RoderRuntime(baseCfg, {
      client: {
        infer: vi.fn(async (req: RoderInferRequest) => {
          boundedCalls++;
          return {
            id: req.id,
            type: "error" as const,
            kind: "stream_error",
            message: "previous_response_not_found",
            retryable: false,
            cancelled: false,
            timed_out: false,
          };
        }),
      } as unknown as RoderClient,
    });
    const boundedRes = await rtBounded.executeNative("sys", [userMsg("hi")], []);
    expect(boundedRes.stopReason).toBe("error");
    expect(boundedCalls).toBe(2);

    // 4. Respects ZERO_REQUIRE_RETRY_SAFE_RECEIPT=1 (no automatic retry).
    let receiptCalls = 0;
    const rtReceipt = new RoderRuntime(
      {
        ...baseCfg,
        env: { ...baseCfg.env, ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1" },
      },
      {
        client: {
          infer: vi.fn(async (req: RoderInferRequest) => {
            receiptCalls++;
            return {
              id: req.id,
              type: "error" as const,
              kind: "stream_error",
              message: "Responses stream error (error): Invalid `previous_response_id`.",
              retryable: false,
              cancelled: false,
              timed_out: false,
            };
          }),
        } as unknown as RoderClient,
      },
    );
    const receiptRes = await rtReceipt.executeNative("sys", [userMsg("hi")], []);
    expect(receiptRes.stopReason).toBe("error");
    expect(receiptCalls).toBe(1);

    // 5. Does NOT retry safety refusals or unrelated errors.
    let refusalCalls = 0;
    const rtRefusal = new RoderRuntime(baseCfg, {
      client: {
        infer: vi.fn(async (req: RoderInferRequest) => {
          refusalCalls++;
          return {
            id: req.id,
            type: "error" as const,
            kind: "api_error",
            message: "This content was flagged for possible cybersecurity risk.",
            retryable: false,
            cancelled: false,
            timed_out: false,
          };
        }),
      } as unknown as RoderClient,
    });
    const refusalRes = await rtRefusal.executeNative("sys", [userMsg("hi")], []);
    expect(refusalRes.stopReason).toBe("error");
    expect(refusalCalls).toBe(1);
  });
});
