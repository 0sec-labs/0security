/**
 * kimi, z-ai, qwen and OpenCode (Zen, Go) through pi-ai, against a mocked fetch (no network, no credentials).
 * Each scenario asserts the exact request on the wire (URL, auth, body fields) and the result mapped from the reply.
 * The wire fixtures below were captured from the removed legacy client, whose requests these routes must keep sending.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiAiRuntime } from "./runtime.js";
import { resolvePiRoute } from "./route.js";
import { chatJsonToSse, messagesJsonToSse } from "./json-wire.js";
import type { NativeMessage, NativeRuntime, NativeToolDef, RuntimeConfig } from "../types.js";

interface Call { url: string; method: string; headers: Headers; body: Record<string, any> | undefined }
type Reply = (call: Call) => Response;

const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
const sse = (events: unknown[]): Response =>
  new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

let calls: Call[] = [];
function installFetch(replies: Reply[]): void {
  calls = [];
  let i = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input instanceof Request ? input.url : input), method: (init?.method ?? "GET").toUpperCase(),
      headers: new Headers(init?.headers as HeadersInit), body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return replies[Math.min(i++, replies.length - 1)]!(call);
  }));
}

const user = (text: string): NativeMessage => ({ role: "user", content: [{ type: "text", text }] });
const tool: NativeToolDef = { name: "echo", description: "echo", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } };
const history: NativeMessage[] = [
  user("go"),
  { role: "assistant", content: [{ type: "tool_use", id: "call_9", name: "echo", input: { text: "x" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "call_9", content: "x-result" }] },
];

const messagesReply = (content: unknown[], stop = "end_turn", usage: Record<string, number> = { input_tokens: 12, output_tokens: 5 }): Reply =>
  () => json({ id: "msg_1", type: "message", role: "assistant", model: "m", content, stop_reason: stop, usage });
const chatReply = (message: Record<string, unknown>, finish = "stop", usage: Record<string, unknown> = { prompt_tokens: 12, completion_tokens: 5 }): Reply =>
  () => json({ id: "c1", choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }], usage });

interface Route {
  name: string; provider: string; keyEnv: string; baseEnv?: string; base?: string; model: string;
  url: string; auth: [string, string]; kind: "messages" | "chat" | "responses" | "google"; label: string;
}
const ZEN = "https://opencode.ai/zen/v1";
const GO_OPENAI = "https://opencode.ai/inference/go/openai/v1";
const GO_ANTHROPIC = "https://opencode.ai/inference/go/anthropic/v1";
const routes: Route[] = [
  { name: "kimi", provider: "kimi", keyEnv: "KIMI_API_KEY", model: "k3", url: "https://api.kimi.com/coding/v1/messages", auth: ["x-api-key", "key-1"], kind: "messages", label: "Kimi (Moonshot)" },
  { name: "z-ai", provider: "z-ai", keyEnv: "Z_AI_API_KEY", model: "glm-5.3", url: "https://api.z.ai/api/anthropic/v1/messages", auth: ["x-api-key", "key-1"], kind: "messages", label: "Z.ai (GLM)" },
  { name: "qwen", provider: "qwen", keyEnv: "QWEN_API_KEY", model: "qwen3.8-max", url: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions", auth: ["authorization", "Bearer key-1"], kind: "chat", label: "Qwen (Alibaba Model Studio)" },
  { name: "opencode zen chat", provider: "opencode", keyEnv: "OPENCODE_API_KEY", model: "big-pickle", url: `${ZEN}/chat/completions`, auth: ["authorization", "Bearer key-1"], kind: "chat", label: "OpenCode Zen" },
  { name: "opencode zen messages", provider: "opencode", keyEnv: "OPENCODE_API_KEY", model: "claude-sonnet-5-5", url: `${ZEN}/messages`, auth: ["x-api-key", "key-1"], kind: "messages", label: "OpenCode Zen" },
  { name: "opencode zen responses", provider: "opencode", keyEnv: "OPENCODE_API_KEY", model: "gpt-5.5", url: `${ZEN}/responses`, auth: ["authorization", "Bearer key-1"], kind: "responses", label: "OpenCode Zen" },
  { name: "opencode zen google", provider: "opencode", keyEnv: "OPENCODE_API_KEY", model: "gemini-3.8-flash", url: `${ZEN}/models/gemini-3.8-flash:generateContent`, auth: ["x-goog-api-key", "key-1"], kind: "google", label: "OpenCode Zen" },
  { name: "opencode go chat", provider: "opencode", keyEnv: "OPENCODE_API_KEY", baseEnv: "OPENCODE_BASE_URL", base: GO_OPENAI, model: "glm-5.3", url: `${GO_OPENAI}/chat/completions`, auth: ["authorization", "Bearer key-1"], kind: "chat", label: "OpenCode Zen" },
  { name: "opencode go messages", provider: "opencode", keyEnv: "OPENCODE_API_KEY", baseEnv: "OPENCODE_BASE_URL", base: GO_ANTHROPIC, model: "qwen3.8-max", url: `${GO_ANTHROPIC}/messages`, auth: ["x-api-key", "key-1"], kind: "messages", label: "OpenCode Zen" },
];

function config(r: Route, extra: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    type: "api", timeout: 5_000, provider: r.provider as RuntimeConfig["provider"], model: r.model,
    env: { [r.keyEnv]: "key-1", ...(r.baseEnv ? { [r.baseEnv]: r.base! } : {}), ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "", ZERO_LLM_MAX_RETRIES: "1", ZERO_LLM_429_MAX_RETRIES: "1" },
    ...extra,
  };
}

const replyFor = (r: Route, text: string, usage?: { in: number; out: number; cached?: number }): Reply => {
  const u = usage ?? { in: 12, out: 5 };
  if (r.kind === "messages") return messagesReply([{ type: "text", text }], "end_turn", { input_tokens: u.in, output_tokens: u.out, ...(u.cached ? { cache_read_input_tokens: u.cached } : {}) });
  if (r.kind === "chat") return chatReply({ content: text }, "stop", { prompt_tokens: u.in, completion_tokens: u.out, ...(u.cached ? { prompt_tokens_details: { cached_tokens: u.cached } } : {}) });
  if (r.kind === "google") return () => json({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: u.in, candidatesTokenCount: u.out, ...(u.cached ? { cachedContentTokenCount: u.cached } : {}) } });
  const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  return () => sse([
    { type: "response.created", response: { id: "r1", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.content_part.added", output_index: 0, item_id: "msg_1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { id: "r1", status: "completed", output: [message], usage: { input_tokens: u.in, output_tokens: u.out, ...(u.cached ? { input_tokens_details: { cached_tokens: u.cached } } : {}) } } },
  ]);
};

const impls = { "pi-ai": (c: RuntimeConfig): NativeRuntime => new PiAiRuntime(c) };
const saved = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/^(KIMI|Z_AI|QWEN|OPENCODE|OPENAI|ANTHROPIC|OPENROUTER|DEEPSEEK|XAI|AZURE_OPENAI|TOGETHER|GMI|AIAPI_NETWORK|VOIGHT)_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_|REASONING_EFFORT|RUNTIME|ZAI|REQUIRE|PROMPT_CACHE|MAX_COMPLETION)/.test(k)) delete process.env[k];
});
afterEach(() => { vi.unstubAllGlobals(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

it.each([12, "12"])("settles bounded Gemini JSON using validated provider counts (prompt tokens %j)", async promptTokenCount => {
  const route = routes.find(item => item.kind === "google")!;
  installFetch([() => json({
    candidates: [{ content: { parts: [{ text: "checked" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount, toolUsePromptTokenCount: 3, candidatesTokenCount: 4, thoughtsTokenCount: 2, totalTokenCount: 21 },
  })]);
  const base = config(route);
  const runtime = new PiAiRuntime({
    ...base, env: { ...base.env, ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1", ZERO_MAX_COMPLETION_TOKENS: "24" },
  }, { requestOptions: { onPayload: payload => ({ ...(payload as object), config: { maxOutputTokens: 4096, candidateCount: 10 } }) } });
  const result = await runtime.executeNative("Review the supplied settings.", [user("Check retention.")], []);
  const posts = calls.filter(call => call.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]?.body).toMatchObject({ generationConfig: { maxOutputTokens: 24 } });
  expect(result.stopReason).toBe("end_turn");
  if (typeof promptTokenCount === "number") expect(result.usage).toMatchObject({ inputTokens: 15, outputTokens: 6 });
  else expect(result.usage).toBeUndefined();
});

describe.each(routes)("$name", (route) => {
  it("is served by pi-ai (resolvePiRoute accepts it)", () => {
    const resolved = resolvePiRoute(config(route), { ...config(route).env } as NodeJS.ProcessEnv);
    expect(resolved).toMatchObject({ zeroProvider: route.provider, model: route.model, label: route.label });
  });

  describe.each(Object.keys(impls) as Array<keyof typeof impls>)("%s", (impl) => {
    it("posts to the documented URL with the documented auth header", async () => {
      installFetch([replyFor(route, "hello")]);
      const result = await impls[impl](config(route)).executeNative("SYS", [user("hi")], []);
      expect(result.error).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: "hello" }]);
      expect(result.stopReason).toBe("end_turn");
      const post = calls.filter((c) => c.method === "POST");
      expect(post).toHaveLength(1);
      expect(post[0]!.url).toBe(route.url);
      expect(post[0]!.headers.get(route.auth[0])).toBe(route.auth[1]);
    });

    it("maps usage including cache reads to total prompt tokens", async () => {
      installFetch([replyFor(route, "hello", { in: 100, out: 7, cached: 40 })]);
      const result = await impls[impl](config(route)).executeNative("SYS", [user("hi")], []);
      const cached = route.kind === "messages" ? 140 : 100; // Messages subtracts cache from input_tokens; the others include it
      expect(result.usage).toMatchObject({ inputTokens: cached, outputTokens: 7, cachedInputTokens: 40 });
    });

    it("round-trips a tool call and replays the history", async () => {
      const toolReply: Reply = route.kind === "messages"
        ? messagesReply([{ type: "tool_use", id: "call_1", name: "echo", input: { text: "x" } }], "tool_use")
        : route.kind === "chat"
          ? chatReply({ content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "echo", arguments: "{\"text\":\"x\"}" } }] }, "tool_calls")
          : route.kind === "google"
            ? () => json({ candidates: [{ content: { parts: [{ functionCall: { id: "call_1", name: "echo", args: { text: "x" } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } })
            : () => {
              const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "echo", arguments: "{\"text\":\"x\"}", status: "completed" };
              return sse([
                { type: "response.created", response: { id: "r1", status: "in_progress" } },
                { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } },
                { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: call.arguments },
                { type: "response.output_item.done", output_index: 0, item: call },
                { type: "response.completed", response: { id: "r1", status: "completed", output: [call], usage: { input_tokens: 3, output_tokens: 2 } } },
              ]);
            };
      installFetch([toolReply, replyFor(route, "done")]);
      const rt = impls[impl](config(route));
      const first = await rt.executeNative("SYS", [user("go")], [tool]);
      expect(first.stopReason).toBe("tool_use");
      expect(first.content.find((b) => b.type === "tool_use")).toMatchObject({ name: "echo", input: { text: "x" } });
      const second = await rt.executeNative("SYS", history, [tool]);
      expect(second.stopReason).toBe("end_turn");
      const sent = JSON.stringify(calls.filter((c) => c.method === "POST")[1]!.body);
      expect(sent).toContain("x-result");
      expect(sent).toContain("call_9");
    });

    it("401 is a labelled error and is not retried", async () => {
      installFetch([() => json({ error: { message: "bad key key-1" } }, 401)]);
      const result = await impls[impl](config(route)).executeNative("", [user("a")], []);
      expect(result.stopReason).toBe("error");
      expect(result.error).toContain("401");
      expect(result.error).toContain(route.label);
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });

    it("retries a 503 once and then succeeds", async () => {
      installFetch([() => json({ error: { message: "unavailable" } }, 503, { "retry-after": "0" }), replyFor(route, "after")]);
      const result = await impls[impl](config(route)).executeNative("", [user("a")], []);
      expect(result.content).toEqual([{ type: "text", text: "after" }]);
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
    });

    it("an already-aborted signal sends nothing", async () => {
      installFetch([replyFor(route, "x")]);
      const controller = new AbortController();
      controller.abort();
      const result = await impls[impl](config(route)).executeNative("", [user("a")], [], undefined, controller.signal);
      expect(result.cancelled).toBe(true);
      expect(calls).toHaveLength(0);
    });
  });

  it("puts the captured request on the wire (URL, auth headers, body fields)", async () => {
    installFetch([replyFor(route, "ok")]);
    await new PiAiRuntime(config(route)).executeNative("SYS", history, [tool]);
    const post = calls.find((c) => c.method === "POST")!;
    const body = post.body as any;
    expect(post.url).toBe(route.url);
    const wireHeaders = Object.fromEntries([...post.headers.entries()].filter(([k]) => ["content-type", "anthropic-version", route.auth[0]].includes(k)));
    const echoMessages = { name: "echo", description: "echo", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } };
    if (route.kind === "responses") {
      expect(wireHeaders).toEqual({ authorization: "Bearer key-1", "content-type": "application/json" });
      expect(body.model).toBe("gpt-5.5");
      expect(body.max_output_tokens).toBe(8192);
      expect(body.stream).toBe(true);
      expect(body.store).toBeUndefined();
      expect(body.input[0]).toEqual({ role: "system", content: [{ type: "input_text", text: "SYS" }] });
      expect(body.tools.map((t: any) => [t.name, t.type])).toEqual([["echo", "function"]]);
    } else if (route.kind === "google") {
      expect(wireHeaders).toEqual({ "content-type": "application/json", "x-goog-api-key": "key-1" });
      expect(body.generationConfig).toEqual({ maxOutputTokens: 8192 });
      expect(body.systemInstruction).toEqual({ parts: [{ text: "SYS" }] });
      expect(body.tools[0].functionDeclarations.map((d: any) => d.name)).toEqual(["echo"]);
    } else if (route.kind === "chat") {
      expect(wireHeaders).toEqual({ authorization: "Bearer key-1", "content-type": "application/json" });
      expect(body.model).toBe(route.model);
      expect(body.max_tokens ?? body.max_completion_tokens).toBe(8192);
      expect(body.stream).toBeUndefined();
      expect(body.system).toBeUndefined();
      expect(body.thinking).toBeUndefined();
      expect(body.reasoning_effort).toBeUndefined();
      expect(body.tools).toEqual([{ type: "function", function: { name: "echo", description: "echo", parameters: echoMessages.input_schema } }]);
      expect(body.messages).toHaveLength(4);
      expect(body.messages[0]).toMatchObject({ content: "SYS" });
    } else {
      expect(wireHeaders).toEqual({ "anthropic-version": "2023-06-01", "content-type": "application/json", "x-api-key": "key-1" });
      expect(body.model).toBe(route.model);
      expect(body.max_tokens ?? body.max_completion_tokens).toBe(8192);
      expect(body.stream).toBeUndefined();
      expect(body.system).toEqual("SYS");
      expect(body.thinking).toEqual(route.name === "z-ai" ? { type: "enabled" } : undefined);
      expect(body.reasoning_effort).toEqual(route.name === "z-ai" ? "low" : undefined);
      expect(body.tools).toEqual([echoMessages]);
      expect(body.messages).toHaveLength(3);
    }
  });
});

describe("route specifics", () => {
  const zai = routes[1]!;
  it("z-ai enables thinking; kimi sends none", async () => {
    const out: Record<string, unknown> = {};
    for (const route of [zai, routes[0]!]) {
      installFetch([replyFor(route, "ok")]);
      await new PiAiRuntime(config(route)).executeNative("S", [user("a")], []);
      out[route.name] = { thinking: calls[0]!.body!.thinking, effort: calls[0]!.body!.reasoning_effort };
    }
    expect(out["z-ai"]).toEqual({ thinking: { type: "enabled" }, effort: "low" });
    expect(out["kimi"]).toEqual({ thinking: undefined, effort: undefined });
  });

  it("never sends cache_control to kimi or z-ai by default", async () => {
    installFetch([replyFor(zai, "ok")]);
    await new PiAiRuntime(config(zai)).executeNative("S", history, [tool]);
    expect(JSON.stringify(calls[0]!.body)).not.toContain("cache_control");
  });

  it("ZERO_PROMPT_CACHE_EXTRA_PROVIDERS opts z-ai into cache_control", async () => {
    process.env["ZERO_PROMPT_CACHE_EXTRA_PROVIDERS"] = "z-ai";
    installFetch([replyFor(zai, "ok")]);
    await new PiAiRuntime(config(zai)).executeNative("S", history, [tool]);
    const sent = calls[0]!.body as any;
    expect(sent.system[0].cache_control).toEqual({ type: "ephemeral" });
    delete process.env["ZERO_PROMPT_CACHE_EXTRA_PROVIDERS"];
  });

  it("thinking blocks reach onThinking but not the result or the replayed history (kimi/z-ai)", async () => {
    installFetch([messagesReply([{ type: "thinking", thinking: "plan", signature: "s" }, { type: "text", text: "answer" }])]);
    const thinking: string[] = [];
    const result = await new PiAiRuntime(config(zai)).executeNative("S", [user("a")], [], { onThinking: (t) => thinking.push(t) });
    expect(result.content).toEqual([{ type: "text", text: "answer" }]);
    expect(thinking.join("")).toContain("plan");
    expect(result.providerRaw).toBeUndefined();
  });

  it("OpenCode Go sends the session id and user agent on every Go destination, stable across calls and retries", async () => {
    const go = routes.find((r) => r.name === "opencode go chat")!;
    installFetch([() => json({}, 503, { "retry-after": "0" }), replyFor(go, "a"), replyFor(go, "b")]);
    const rt = new PiAiRuntime(config(go));
    await rt.executeNative("", [user("a")], []);
    await rt.executeNative("", [user("b")], []);
    const ids = calls.map((c) => c.headers.get("x-opencode-session"));
    expect(ids[0]).toMatch(/^ses_[a-f0-9-]{36}$/);
    expect(new Set(ids).size).toBe(1);
    expect(calls[0]!.headers.get("user-agent")).toMatch(/^0\//);
    expect(rt.publishedContextWindowTokens()).toBe(1_000_000);
    // The Zen gateway gets neither.
    const zen = routes.find((r) => r.name === "opencode zen chat")!;
    installFetch([replyFor(zen, "a")]);
    await new PiAiRuntime(config(zen)).executeNative("", [user("a")], []);
    expect(calls[0]!.headers.has("x-opencode-session")).toBe(false);
  });

  it("OpenCode Go on the openai provider (custom base URL) also carries the session headers", async () => {
    installFetch([() => sse([{ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] },
      { id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1 } }, "[DONE]"])]);
    const rt = new PiAiRuntime({ type: "api", timeout: 2000, provider: "openai", model: "glm-fixture", env: { OPENAI_API_KEY: "k", OPENAI_BASE_URL: GO_OPENAI, OPENAI_WIRE_API: "chat_completions", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "" } });
    const result = await rt.executeNative("", [user("a")], []);
    expect(result.content).toEqual([{ type: "text", text: "hi" }]);
    expect(calls[0]!.headers.get("x-opencode-session")).toMatch(/^ses_/);
  });

  it("a model change on an OpenCode connection moves to that family's wire (and back)", async () => {
    const rt = new PiAiRuntime(config(routes.find((r) => r.name === "opencode zen chat")!));
    rt.reconfigure({ model: "claude-sonnet-5-5" });
    installFetch([replyFor(routes[4]!, "m")]);
    await rt.executeNative("", [user("a")], []);
    expect(calls[0]!.url).toBe(`${ZEN}/messages`);
    rt.reconfigure({ model: "gemini-3.8-flash" });
    installFetch([replyFor(routes[6]!, "g")]);
    await rt.executeNative("", [user("a")], []);
    expect(calls[0]!.url).toBe(`${ZEN}/models/gemini-3.8-flash:generateContent`);
  });

  it("qwen sends reasoning_effort only when ZERO_REASONING_EFFORT is set", async () => {
    const qwen = routes[2]!;
    installFetch([replyFor(qwen, "a"), replyFor(qwen, "b")]);
    await new PiAiRuntime(config(qwen)).executeNative("", [user("a")], []);
    await new PiAiRuntime(config(qwen, { env: { ...config(qwen).env, ZERO_REASONING_EFFORT: "high" } })).executeNative("", [user("a")], []);
    expect(calls[0]!.body!.reasoning_effort).toBeUndefined();
    expect(calls[1]!.body!.reasoning_effort).toBe("high");
  });

  it("falls back to the next ZERO_LLM_FALLBACK entry when the 429 budget is spent, on a pi-served provider", async () => {
    const qwen = routes[2]!;
    const limited: Reply = () => json({ error: { message: "slow" } }, 429, { "retry-after": "0" });
    installFetch([limited, limited, (c) => (c.url.includes("api.kimi.com") ? messagesReply([{ type: "text", text: "from kimi" }])(c) : limited(c))]);
    const result = await new PiAiRuntime(config(qwen, { env: { ...config(qwen).env, KIMI_API_KEY: "kimi-key", ZERO_LLM_FALLBACK: "kimi:k3" } })).executeNative("", [user("a")], []);
    expect(result.content).toEqual([{ type: "text", text: "from kimi" }]);
  });

  it("plan quota exhaustion is never retried", async () => {
    const qwen = routes[2]!;
    installFetch([() => json({ error: { type: "usage_limit_reached", message: "quota", resets_at: 1 } }, 429)]);
    const result = await new PiAiRuntime(config(qwen)).executeNative("", [user("a")], []);
    expect(result.stopReason).toBe("error");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("gateway admission is checked against the final request body and URL root", async () => {
    const qwen = routes[2]!;
    const catalog = { data: [{ id: "qwen3.8-max", request_admission: { schema: "0-inference-request-admission-v1", counting: "utf8_json_body_plus_framing", max_body_bytes: 50, max_serialized_input_bytes: null, framing: { base_bytes: 0, per_message_bytes: 0, per_tool_bytes: 0 } } }] };
    installFetch([(c) => (c.method === "GET" ? json(catalog) : replyFor(qwen, "x")(c))]);
    const result = await new PiAiRuntime(config(qwen, { env: { ...config(qwen).env, ZERO_REQUIRE_REQUEST_ADMISSION: "1" } })).executeNative("SYS", [user("hello")], []);
    expect(result.error).toMatch(/LOCAL_REQUEST_ADMISSION_LIMIT/);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    expect(calls[0]!.url).toBe("https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/models");
  });
});

describe("JSON to SSE framing", () => {
  it("degrades an unknown Messages block to text and an unknown stop reason to end_turn", async () => {
    const text = await messagesJsonToSse({ content: [{ type: "weird", n: 1 }], stop_reason: "refusal", usage: { input_tokens: 1, output_tokens: 1 } }).text();
    expect(text).toContain("\"stop_reason\":\"end_turn\"");
    expect(text).toContain("weird");
  });
  it("uses reasoning as the text when a chat reply has no content,", async () => {
    const text = await chatJsonToSse({ choices: [{ message: { content: null, reasoning: "thought" }, finish_reason: "stop" }] }, "m").text();
    expect(text).toContain("\"content\":\"thought\"");
    expect(text.trim().endsWith("[DONE]")).toBe(true);
  });
});
