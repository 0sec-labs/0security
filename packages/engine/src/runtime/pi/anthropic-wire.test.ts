/**
 * The Anthropic Messages wire shared by the real `anthropic` provider and the two Anthropic-compatible endpoints,
 * z-ai (GLM) and kimi (Moonshot), through PiAiRuntime against a stubbed fetch; plus the pure wire-shape helpers that
 * decide the routing and the thinking fragment. Ported from the legacy llm-api anthropic-wire suite.
 *
 * Kimi and z-ai ride `/v1/messages` (x-api-key + anthropic-version) ONLY by being absent from `isOpenAICompat` and
 * matched by the positive `isAnthropicWire` predicate; their `wireApi` field is a dead "chat_completions" default.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webPentestPrompt } from "../../agent/prompts.js";
import { PiAiRuntime } from "./runtime.js";
import { anthropicThinkingField, isAnthropicWire, isOpenAICompat, type WireSource } from "../providers/wire-shape.js";
import { installStreamFetch, messagesSse, type StreamReply } from "./stream-fixtures.js";
import type { NativeMessage, RuntimeConfig } from "../types.js";

const user = (text: string): NativeMessage => ({ role: "user", content: [{ type: "text", text }] });
const messagesReply = (content: Array<Record<string, any>>, stop = "end_turn", usage: Record<string, number> = { input_tokens: 10, output_tokens: 5 }): StreamReply =>
  () => new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "m", content, stop_reason: stop, usage }), { status: 200, headers: { "content-type": "application/json" } });
const streamReply = (content: Array<Record<string, any>>, stop = "end_turn", usage: Record<string, number> = { input_tokens: 10, output_tokens: 5 }): StreamReply =>
  () => messagesSse(content, stop, usage);

const quiet = { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "", ZERO_LLM_MAX_RETRIES: "1", ZERO_LLM_429_MAX_RETRIES: "1", ZERO_CODEX_AUTH_JSON_PATH: "/tmp/0-anthropic-wire-test-no-auth.json" };
const kimi = (): RuntimeConfig => ({ type: "api", timeout: 5000, provider: "kimi", model: "k3", env: { ...quiet, KIMI_API_KEY: "kimi-test-key" } });
const zai = (model = "glm-5.2"): RuntimeConfig => ({ type: "api", timeout: 5000, provider: "z-ai", model, env: { ...quiet, Z_AI_API_KEY: "wire-guard-key" } });
const claude = (model = "claude-opus-4-8"): RuntimeConfig => ({ type: "api", timeout: 5000, provider: "anthropic", model, env: { ...quiet, ANTHROPIC_API_KEY: ["anthropic", "test", "key"].join("-") } });

const saved = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/^(KIMI|Z_AI|ANTHROPIC|OPENAI|OPENROUTER|AZURE_OPENAI)_|^ZERO_(MODEL|ZAI|FEATURE|CHATGPT|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_)/.test(k)) delete process.env[k];
});
afterEach(() => { vi.unstubAllGlobals(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

describe("kimi (Moonshot) wire round-trip", () => {
  it.each([
    ["the default base", undefined],
    ["a legacy KIMI_BASE_URL that still ends in /v1", "https://api.kimi.com/coding/v1"],
    ["a trailing slash after /v1", "https://api.kimi.com/coding/v1/"],
  ])("posts to https://api.kimi.com/coding/v1/messages for %s", async (_name, base) => {
    const { inference } = installStreamFetch([messagesReply([{ type: "text", text: "ok" }])]);
    const cfg = kimi();
    if (base) cfg.env = { ...cfg.env, KIMI_BASE_URL: base };
    await new PiAiRuntime(cfg).executeNative("S", [user("a")], []);
    expect(inference()[0]!.url).toBe("https://api.kimi.com/coding/v1/messages");
  });

  it("routes to /v1/messages with x-api-key + anthropic-version, never a Bearer header", async () => {
    const { inference } = installStreamFetch([messagesReply([{ type: "text", text: "ok" }])]);
    await new PiAiRuntime(kimi()).executeNative("S", [user("a")], []);
    const call = inference()[0]!;
    expect(call.url.endsWith("/v1/messages")).toBe(true);
    expect(call.headers.get("x-api-key")).toBe("kimi-test-key");
    expect(call.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(call.headers.get("authorization")).toBeNull();
  });

  it("builds an Anthropic body and parses the Anthropic response", async () => {
    const { inference } = installStreamFetch([messagesReply([
      { type: "text", text: "probing" },
      { type: "tool_use", id: "tu_1", name: "http_request", input: { url: "https://target.test/" } },
    ], "tool_use", { input_tokens: 100, output_tokens: 25 })]);
    const result = await new PiAiRuntime(kimi()).executeNative("SYSTEM PROMPT", [user("audit this target")], [
      { name: "http_request", description: "send a request", input_schema: { type: "object", properties: { url: { type: "string" } } } },
    ]);
    const body = inference()[0]!.body!;
    expect(body.model).toBe("k3");
    // Top-level `system`, `messages` and `tools` carrying `input_schema` (NOT the OpenAI `functions` shape).
    expect(JSON.stringify(body.system)).toContain("SYSTEM PROMPT");
    expect(body.messages[0].role).toBe("user");
    expect(body.messages[0].content[0]).toMatchObject({ type: "text", text: "audit this target" });
    expect(body.tools[0].name).toBe("http_request");
    expect(body.tools[0].input_schema).toMatchObject({ type: "object", properties: { url: { type: "string" } } });
    expect(result.content).toEqual([
      { type: "text", text: "probing" },
      { type: "tool_use", id: "tu_1", name: "http_request", input: { url: "https://target.test/" } },
    ]);
    expect(result.stopReason).toBe("tool_use");
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 25 });
  });

  it("keeps every target credential shape out of the provider request", async () => {
    const { inference } = installStreamFetch([messagesReply([{ type: "text", text: "done" }], "end_turn", { input_tokens: 1, output_tokens: 1 })]);
    const rt = new PiAiRuntime(kimi());
    const authCases = [
      { auth: { type: "bearer" as const, token: "provider-wire-bearer-canary" }, secrets: ["provider-wire-bearer-canary"] },
      { auth: { type: "cookie" as const, value: "sid=provider-wire-cookie-canary" }, secrets: ["sid=provider-wire-cookie-canary"] },
      { auth: { type: "basic" as const, username: "provider-wire-user-canary", password: "provider-wire-password-canary" }, secrets: ["provider-wire-user-canary", "provider-wire-password-canary"] },
      { auth: { type: "header" as const, name: "X-Provider-Wire-Key", value: "provider-wire-header-canary" }, secrets: ["provider-wire-header-canary"] },
    ];
    for (const { auth, secrets } of authCases) {
      await rt.executeNative(webPentestPrompt("https://target.test", { auth }), [user("audit the authorized target")], []);
      const sent = JSON.stringify(inference().at(-1)!.body);
      expect(sent).toContain("Authenticated requests are configured");
      for (const secret of secrets) expect(sent).not.toContain(secret);
    }
  });
});

describe("routing guard: z-ai and kimi never fall onto the OpenAI wire", () => {
  const source = (provider: WireSource["provider"], model: string): WireSource => ({ provider, model, apiKey: "wire-guard-key", baseUrl: "https://x.invalid", wireApi: "chat_completions" });

  it.each([["z-ai", "glm-5.2"], ["kimi", "k3"]] as const)("%s is Anthropic wire, not isOpenAICompat, despite its inert chat_completions wireApi", (provider, model) => {
    const route = source(provider, model);
    expect(isOpenAICompat(route)).toBe(false);
    expect(isAnthropicWire(route)).toBe(true);
  });

  it.each([["z-ai", () => zai()], ["kimi", () => kimi()]] as const)("%s requests /v1/messages with x-api-key on the wire", async (_name, config) => {
    const { inference } = installStreamFetch([messagesReply([{ type: "text", text: "ok" }])]);
    await new PiAiRuntime(config()).executeNative("S", [user("a")], []);
    const call = inference()[0]!;
    expect(call.url.endsWith("/v1/messages")).toBe(true);
    expect(call.headers.get("x-api-key")).toBe(config().env!["KIMI_API_KEY"] ?? "wire-guard-key");
    expect(call.headers.get("authorization")).toBeNull();
  });
});

describe("anthropicThinkingField()", () => {
  const field = (provider: WireSource["provider"], model = "glm-5.3"): Record<string, unknown> =>
    anthropicThinkingField({ provider, model, apiKey: "test-key", baseUrl: "https://x.invalid", wireApi: "anthropic_messages" });

  it("maps the default legacy budget to GLM-5.3 low reasoning effort", () => {
    expect(field("z-ai")).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "low" });
  });
  it("maps a larger legacy budget to GLM-5.3 high reasoning effort", () => {
    process.env["ZERO_ZAI_THINKING_BUDGET"] = "4096";
    expect(field("z-ai")).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "high" });
  });
  it("keeps GLM-5.3 thinking enabled when the legacy budget is 0", () => {
    process.env["ZERO_ZAI_THINKING_BUDGET"] = "0";
    expect(field("z-ai")).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "low" });
  });
  it("keeps the Anthropic budget fragment for an explicit GLM-5.2 override", () => {
    process.env["ZERO_ZAI_THINKING_BUDGET"] = "4096";
    expect(field("z-ai", "glm-5.2")).toEqual({ thinking: { type: "enabled", budget_tokens: 4096 } });
  });
  it("returns an empty fragment for kimi (K3 reasons natively, no body param)", () => {
    expect(field("kimi")).toEqual({});
  });
  it("enables adaptive thinking for real Anthropic while retained reasoning is on", () => {
    expect(field("anthropic")).toEqual({ thinking: { type: "adaptive" } });
  });
  it("turns Claude adaptive thinking off for a retained-reasoning A/B run", () => {
    process.env["ZERO_FEATURE_RETAINED_REASONING"] = "0";
    expect(field("anthropic")).toEqual({});
  });
});

describe("Claude retained thinking", () => {
  const rawContent = [
    { type: "thinking", thinking: "", signature: "opaque-thinking-signature" },
    { type: "redacted_thinking", data: "opaque-redacted-block" },
    { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "/workspace/target.c" } },
  ];
  const toolResult: NativeMessage = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "int main(void) { return 0; }" }] };

  it("replays the thinking, signature and redacted block ahead of the tool call", async () => {
    const { inference } = installStreamFetch([streamReply(rawContent, "tool_use"), streamReply([{ type: "text", text: "done" }], "end_turn", { input_tokens: 12, output_tokens: 3 })]);
    const rt = new PiAiRuntime(claude());
    const first = await rt.executeNative("SYSTEM", [user("inspect the target")], []);
    expect(first.providerRaw).toBeDefined();
    expect(JSON.stringify(first.providerRaw!.output)).toContain("opaque-thinking-signature");
    expect(JSON.stringify(first.providerRaw!.output)).toContain("opaque-redacted-block");
    expect(inference()[0]!.body!.thinking).toMatchObject({ type: "adaptive" });

    await rt.executeNative("SYSTEM", [user("inspect the target"), { role: "assistant", content: first.content, providerRaw: first.providerRaw }, toolResult], []);
    const assistant = (inference()[1]!.body!.messages as Array<{ role: string; content: any[] }>)[1]!;
    expect(assistant.role).toBe("assistant");
    // Order is preserved and the opaque blocks survive untouched; tool_use comes last.
    const types = assistant.content.map((b) => b.type);
    expect(types.at(-1)).toBe("tool_use");
    expect(types).toContain("redacted_thinking");
    expect(JSON.stringify(assistant.content)).toContain("opaque-thinking-signature");
    expect(assistant.content.find((b) => b.type === "redacted_thinking")).toEqual({ type: "redacted_thinking", data: "opaque-redacted-block" });
    expect(assistant.content.find((b) => b.type === "tool_use")).toMatchObject({ id: "toolu_1", name: "read_file", input: { path: "/workspace/target.c" } });
  });

  it("strips raw Claude thinking on a model mismatch and reconstructs the visible turn", async () => {
    const { inference } = installStreamFetch([streamReply(rawContent, "tool_use"), streamReply([{ type: "text", text: "done" }])]);
    const first = await new PiAiRuntime(claude()).executeNative("SYSTEM", [user("inspect the target")], []);
    expect(first.providerRaw).toBeDefined();
    await new PiAiRuntime(claude("claude-sonnet-4-5")).executeNative("SYSTEM", [
      user("inspect the target"),
      { role: "assistant", content: first.content, providerRaw: first.providerRaw },
      toolResult,
    ], []);
    const assistant = (inference()[1]!.body!.messages as Array<{ role: string; content: unknown }>)[1]!;
    expect(JSON.stringify(assistant.content)).not.toContain("opaque-thinking-signature");
    expect(JSON.stringify(assistant.content)).not.toContain("opaque-redacted-block");
    expect(assistant).toMatchObject({ role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "/workspace/target.c" } }] });
  });
});
