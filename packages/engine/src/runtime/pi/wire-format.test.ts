/**
 * Request and reply shapes on the OpenAI Responses, OpenAI chat-completions and OpenCode Gemini wires through
 * PiAiRuntime: how history is serialized, how tool calls and usage are parsed, and how failures surface.
 * The provider is mocked at the HTTP boundary (stubbed fetch); no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiAiRuntime } from "./runtime.js";
import type { NativeContentBlock, NativeMessage, RuntimeConfig } from "../types.js";
import { chatText, chatToolCall, installFetch, json, responsesReply, user } from "./wire-fixtures.js";

const origEnv = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/_API_KEY$|_BASE_URL$|^OPENAI_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_|REASONING_EFFORT|MAX_COMPLETION)/.test(k)) delete process.env[k];
  process.env["ZERO_CODEX_AUTH_JSON_PATH"] = "/tmp/0-provider-test-no-auth.json";
  process.env["ZERO_SUPPRESS_PROVIDER_STARTUP_LOG"] = "1";
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const key of Object.keys(process.env)) if (!(key in origEnv)) delete process.env[key];
  Object.assign(process.env, origEnv);
});

const openai = (wire: "responses" | "chat_completions", extra: Partial<RuntimeConfig> = {}): PiAiRuntime =>
  new PiAiRuntime({
    type: "api", timeout: 5000, provider: "openai", model: wire === "responses" ? "gpt-5.5" : "gpt-5-chat-fixture",
    env: { OPENAI_API_KEY: "test-key", OPENAI_WIRE_API: wire, ZERO_LLM_FALLBACK: "", ZERO_LLM_MAX_RETRIES: "1", ZERO_LLM_429_MAX_RETRIES: "1" },
    ...extra,
  });

const toolTurn = (id: string, name: string, input: Record<string, unknown>, result: string, text?: string): NativeMessage[] => [
  { role: "assistant", content: [...(text ? [{ type: "text" as const, text }] : []), { type: "tool_use", id, name, input }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result }] },
];

describe("Responses API message format", () => {
  it("converts tool_use blocks to top-level function_call items", async () => {
    const { posts } = installFetch([responsesReply({ text: "done" })]);
    const messages = [user("test prompt"), ...toolTurn("call_123", "http_request", { url: "https://example.com" }, '{"status":200}', "I'll call a tool")];
    await openai("responses").executeNative("system prompt", messages, []);
    const input = posts()[0]!.body!.input as any[];
    const assistant = input.find((i) => i.role === "assistant");
    // The Responses API rejects `input_text` on an assistant message with a 400; assistant history is output_text.
    expect(assistant.content[0]).toMatchObject({ type: "output_text", text: "I'll call a tool" });
    const user0 = input.find((i) => i.role === "user");
    expect(user0.content[0].type).toBe("input_text");
    const call = input.find((i) => i.type === "function_call");
    expect(call).toMatchObject({ call_id: "call_123", name: "http_request", arguments: '{"url":"https://example.com"}' });
    const output = input.find((i) => i.type === "function_call_output");
    expect(output).toMatchObject({ call_id: "call_123", output: '{"status":200}' });
    // function_call and its output are top-level items, in order, after the assistant text.
    expect(input.indexOf(call)).toBeGreaterThan(input.indexOf(assistant));
    expect(input.indexOf(output)).toBeGreaterThan(input.indexOf(call));
  });

  it("handles multiple tool calls in one turn", async () => {
    const { posts } = installFetch([responsesReply({ text: "done" })]);
    const messages: NativeMessage[] = [
      user("go"),
      { role: "assistant", content: [
        { type: "tool_use", id: "c1", name: "http_request", input: { url: "https://a.com" } },
        { type: "tool_use", id: "c2", name: "send_prompt", input: { prompt: "hello" } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "result1" }, { type: "tool_result", tool_use_id: "c2", content: "result2" }] },
    ];
    await openai("responses").executeNative("sys", messages, []);
    const items = (posts()[0]!.body!.input as any[]).filter((i) => i.type === "function_call" || i.type === "function_call_output");
    expect(items.map((i) => [i.type, i.call_id])).toEqual([
      ["function_call", "c1"], ["function_call", "c2"], ["function_call_output", "c1"], ["function_call_output", "c2"],
    ]);
  });

  it("regression: every assistant text in a multi-turn history is output_text, everything else input_text (Azure 400 at turn 2+)", async () => {
    const { posts } = installFetch([responsesReply({ text: "ok" })]);
    const messages: NativeMessage[] = [
      user("initial user prompt"),
      ...toolTurn("probe1", "http_request", { url: "https://t.invalid" }, '{"status":200}', "I'll start by probing the target."),
      { role: "assistant", content: [{ type: "text", text: "The target is live. Let me try an SQL injection." }] },
      user("follow-up from user"),
    ];
    await openai("responses").executeNative("system", messages, []);
    const input = posts()[0]!.body!.input as any[];
    let assistantTexts = 0;
    for (const item of input) {
      if (!Array.isArray(item.content)) continue;
      for (const block of item.content) {
        if (block.type === "input_text" || block.type === "output_text") {
          if (item.role === "assistant") { expect(block.type).toBe("output_text"); assistantTexts++; } else expect(block.type).toBe("input_text");
        }
        expect(block.type).not.toMatch(/^function_call/);
      }
    }
    expect(assistantTexts).toBe(2);
  });

  it("parses function_call items from the Responses output into a tool_use turn", async () => {
    installFetch([responsesReply({ call: { id: "fc_001", name: "http_request", args: { url: "https://target.com" } } }, { input_tokens: 50, output_tokens: 20 })]);
    const result = await openai("responses").executeNative("sys", [user("go")], []);
    expect(result.stopReason).toBe("tool_use");
    expect(result.content).toHaveLength(1);
    const toolUse = result.content[0] as Extract<NativeContentBlock, { type: "tool_use" }>;
    // pi-ai carries the item id next to the call id ("call|item"); the call id is the prefix.
    expect(toolUse).toMatchObject({ type: "tool_use", name: "http_request", input: { url: "https://target.com" } });
    expect(toolUse.id.split("|")[0]).toBe("fc_001");
    expect(result.usage).toMatchObject({ inputTokens: 50, outputTokens: 20 });
  });
});

describe("chat completions format", () => {
  it("converts tool_use to OpenAI tool_calls and tool_result to a tool message", async () => {
    const { posts } = installFetch([chatText("ok")]);
    await openai("chat_completions").executeNative("system", [user("hello"), ...toolTurn("tc1", "http_request", { url: "https://x.com" }, "result")], []);
    const msgs = posts()[0]!.body!.messages as any[];
    expect(msgs.map((m) => (m.role === "developer" ? "system" : m.role))).toEqual(["system", "user", "assistant", "tool"]);
    const assistant = msgs.find((m) => m.role === "assistant");
    expect(assistant.tool_calls[0]).toMatchObject({ id: "tc1", function: { name: "http_request", arguments: '{"url":"https://x.com"}' } });
    expect(msgs.find((m) => m.role === "tool")).toMatchObject({ tool_call_id: "tc1", content: "result" });
  });

  it("attaches reasoning_effort on chat completions only when ZERO_REASONING_EFFORT is set, through executeNative and execute", async () => {
    // Regression: the field once went out only on Responses, so OpenAI-compatible providers (DeepSeek direct, where the
    // knob matters) ran at the server default. The default request shape must carry no effort.
    const deepseek = (effort?: string): PiAiRuntime => new PiAiRuntime({
      type: "api", timeout: 5000, provider: "deepseek", model: "deepseek-v4-flash",
      env: { DEEPSEEK_API_KEY: "ds-key", ZERO_LLM_FALLBACK: "", ...(effort ? { ZERO_REASONING_EFFORT: effort } : {}) },
    });
    const { posts } = installFetch([chatText("ok")]);
    await deepseek().executeNative("system", [user("hi")], []);
    expect(posts()[0]!.url).toBe("https://api.deepseek.com/chat/completions");
    expect(posts()[0]!.body!.reasoning_effort).toBeUndefined();
    await deepseek("high").executeNative("system", [user("hi")], []);
    expect(posts()[1]!.body!.reasoning_effort).toBe("high");
    expect((await deepseek("low").execute("prompt")).exitCode).toBe(0);
    expect(posts()[2]!.body!.reasoning_effort).toBe("low");
  });

  it("parses tool_calls from the reply into a tool_use turn", async () => {
    installFetch([chatToolCall("send_prompt", { prompt: "test" })]);
    const result = await openai("chat_completions").executeNative("sys", [user("go")], []);
    expect(result.stopReason).toBe("tool_use");
    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toMatchObject({ type: "tool_use", id: "tc_abc", name: "send_prompt", input: { prompt: "test" } });
    expect(result.usage).toMatchObject({ inputTokens: 30, outputTokens: 10 });
  });

  it("emits onUsage on the chat wire and on the Anthropic-compatible wire (callback-only consumers must see tokens)", async () => {
    const chatUsage: Array<{ inputTokens: number; outputTokens: number }> = [];
    installFetch([chatText("done", { prompt_tokens: 30, completion_tokens: 10 })]);
    const qwen = new PiAiRuntime({ type: "api", timeout: 5000, provider: "qwen", model: "qwen3.8-max", env: { QWEN_API_KEY: "k", ZERO_LLM_FALLBACK: "" } });
    await qwen.executeNative("sys", [user("go")], [], { onUsage: (u) => chatUsage.push(u) } as never);
    expect(chatUsage).toHaveLength(1);
    expect(chatUsage[0]).toMatchObject({ inputTokens: 30, outputTokens: 10 });

    const kimiUsage: Array<{ inputTokens: number; outputTokens: number }> = [];
    installFetch([() => json({ id: "m", type: "message", role: "assistant", model: "k3", content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 41, output_tokens: 9 } })]);
    const kimi = new PiAiRuntime({ type: "api", timeout: 5000, provider: "kimi", model: "k3", env: { KIMI_API_KEY: "k", ZERO_LLM_FALLBACK: "" } });
    await kimi.executeNative("sys", [user("go")], [], { onUsage: (u) => kimiUsage.push(u) } as never);
    expect(kimiUsage).toHaveLength(1);
    expect(kimiUsage[0]).toMatchObject({ inputTokens: 41, outputTokens: 9 });
  });

  it("returns an error result on a 400 API failure, without retry", async () => {
    const { posts } = installFetch([() => json({ error: "bad request" }, 400)]);
    const result = await openai("chat_completions").executeNative("sys", [user("go")], []);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("400");
    expect(posts()).toHaveLength(1);
  });

  it("retries a transient transport failure before failing the native turn", async () => {
    const transportError = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect timed out"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    const { posts } = installFetch([() => { throw transportError; }, chatText("ok")]);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const result = await openai("chat_completions").executeNative("sys", [user("go")], []);
    expect(result.stopReason).toBe("end_turn");
    expect(posts()).toHaveLength(2);
  });
});

describe("OpenCode Gemini generateContent format", () => {
  const zen = (): PiAiRuntime => new PiAiRuntime({ type: "api", timeout: 5000, provider: "opencode", model: "gemini-3.8-flash", env: { OPENCODE_API_KEY: "zen-test", ZERO_LLM_FALLBACK: "" } });
  const readFile = [{ name: "read_file", description: "Read a file", input_schema: { type: "object" as const, properties: { path: { type: "string" } }, required: ["path"] } }];

  it("preserves Gemini function-call metadata through a tool continuation", async () => {
    const { posts } = installFetch([
      () => json({ candidates: [{ content: { parts: [{ functionCall: { id: "upstream-call-1", name: "read_file", args: { path: "README.md" } }, thoughtSignature: "c2lnbmVkLXRob3VnaHQ=" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 } }),
      () => json({ candidates: [{ content: { parts: [{ text: "README inspected." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4 } }),
    ]);
    const runtime = zen();
    const first = await runtime.executeNative("Inspect the repository.", [user("Read README.md")], readFile);
    expect(posts()[0]!.url).toBe("https://opencode.ai/zen/v1/models/gemini-3.8-flash:generateContent");
    expect(posts()[0]!.headers.get("x-goog-api-key")).toBe("zen-test");
    expect(posts()[0]!.body).toMatchObject({
      systemInstruction: { parts: [{ text: "Inspect the repository." }] },
      contents: [{ role: "user", parts: [{ text: "Read README.md" }] }],
      tools: [{ functionDeclarations: [{ name: "read_file", parametersJsonSchema: { type: "object" } }] }],
    });
    expect(first).toMatchObject({
      stopReason: "tool_use", usage: { inputTokens: 7, outputTokens: 3 },
      content: [{ type: "tool_use", id: "upstream-call-1", name: "read_file", input: { path: "README.md" } }],
    });
    if (!first.providerRaw) throw new Error("expected Google provider metadata");

    const second = await runtime.executeNative("Inspect the repository.", [
      user("Read README.md"),
      { role: "assistant", content: first.content, providerRaw: first.providerRaw },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "upstream-call-1", content: "# 0" }] },
    ], readFile);
    expect(posts()[1]!.body).toMatchObject({
      contents: [
        { role: "user", parts: [{ text: "Read README.md" }] },
        { role: "model", parts: [{ functionCall: { id: "upstream-call-1", name: "read_file" }, thoughtSignature: "c2lnbmVkLXRob3VnaHQ=" }] },
        { role: "user", parts: [{ functionResponse: { id: "upstream-call-1", name: "read_file", response: { output: "# 0" } } }] },
      ],
    });
    expect(second).toMatchObject({ stopReason: "end_turn", content: [{ type: "text", text: "README inspected." }], usage: { inputTokens: 11, outputTokens: 4 } });
  });

  it("uses generateContent for prompt-only execute()", async () => {
    const { posts } = installFetch([() => json({ candidates: [{ content: { parts: [{ text: "legacy result" }] }, finishReason: "STOP" }] })]);
    const result = await zen().execute("Summarize this.", { systemPrompt: "Be concise." } as never);
    expect(posts()[0]!.body).toMatchObject({
      systemInstruction: { parts: [{ text: "Be concise." }] },
      contents: [{ role: "user", parts: [{ text: "Summarize this." }] }],
      generationConfig: { maxOutputTokens: 8192 },
    });
    expect(result).toMatchObject({ output: "legacy result", exitCode: 0 });
  });
});

describe("native image transport on the Anthropic and Gemini wires", () => {
  const image = { type: "image" as const, mediaType: "image/png", data: "iVBORw0KGgo=" };
  const messages: NativeMessage[] = [{ role: "user", content: [{ type: "text", text: "Describe this" }, image] }];

  it("sends native base64 image sources to Anthropic", async () => {
    const { posts } = installFetch([() => json({ id: "m", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })]);
    const rt = new PiAiRuntime({ type: "api", timeout: 5000, provider: "anthropic", model: "claude-opus-4-8", env: { ANTHROPIC_API_KEY: "k", ZERO_LLM_FALLBACK: "" } });
    await rt.executeNative("System", messages, []);
    const sent = (posts()[0]!.body!.messages as Array<{ content: unknown[] }>).flatMap((m) => m.content);
    expect(sent).toContainEqual(expect.objectContaining({ type: "image", source: { type: "base64", media_type: "image/png", data: image.data } }));
  });

  it("sends inlineData parts to Gemini", async () => {
    const { posts } = installFetch([() => json({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] })]);
    const rt = new PiAiRuntime({ type: "api", timeout: 5000, provider: "opencode", model: "gemini-3.8-flash", env: { OPENCODE_API_KEY: "zen-test", ZERO_LLM_FALLBACK: "" } });
    await rt.executeNative("System", messages, []);
    const parts = (posts()[0]!.body!.contents as Array<{ parts: unknown[] }>).flatMap((c) => c.parts);
    expect(parts).toContainEqual({ inlineData: { mimeType: "image/png", data: image.data } });
  });
});
