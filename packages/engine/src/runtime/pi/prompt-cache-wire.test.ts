/**
 * Wire-level assertions for prompt caching through PiAiRuntime: what actually lands in the request body per provider,
 * and what comes back out of `usage`. Complements `prompt-cache.test.ts` (the placement planner in isolation) by
 * proving the two ends are connected. Ported from the legacy llm-api prompt-cache suite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiAiRuntime } from "./runtime.js";
import { chatSse, installStreamFetch, messagesSse } from "./stream-fixtures.js";
import type { NativeMessage, RuntimeConfig } from "../types.js";

const USAGE = { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 900 };
const quiet = { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "" };
const configs: Record<string, () => RuntimeConfig> = {
  anthropic: () => ({ type: "api", timeout: 5000, provider: "anthropic", model: "claude-sonnet-4-5", env: { ...quiet, ANTHROPIC_API_KEY: "sk-ant-cache-0123456789" } }),
  openai: () => ({ type: "api", timeout: 5000, provider: "openai", model: "gpt-4o", env: { ...quiet, OPENAI_API_KEY: "sk-openai-cache", OPENAI_WIRE_API: "chat_completions" } }),
  "z-ai": () => ({ type: "api", timeout: 5000, provider: "z-ai", model: "glm-5.2", env: { ...quiet, Z_AI_API_KEY: "zai-cache-key" } }),
};

/** Count `cache_control` markers anywhere in a request body. */
function countBreakpoints(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((sum, entry) => sum + countBreakpoints(entry), 0);
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return Object.values(record).reduce<number>((sum, entry) => sum + countBreakpoints(entry), "cache_control" in record ? 1 : 0);
  }
  return 0;
}

/** A conversation long enough to exercise bridge breakpoints. */
function longConversation(turns: number): NativeMessage[] {
  const messages: NativeMessage[] = [{ role: "user", content: [{ type: "text", text: "audit this target" }] }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "http_request", input: { url: "/" } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "200 OK" }] });
  }
  return messages;
}

const tool = (name: string) => ({ name, description: name, input_schema: { type: "object", properties: {} } });

const saved = { ...process.env };
let sent: Record<string, any> = {};
async function run(provider: keyof typeof configs, messages: NativeMessage[], tools = [] as ReturnType<typeof tool>[]) {
  const reply = provider === "openai"
    ? () => chatSse("done", { prompt_tokens: 5, completion_tokens: 1 })
    : () => messagesSse([{ type: "text", text: "done" }], "end_turn", USAGE);
  const { inference } = installStreamFetch([reply]);
  const result = await new PiAiRuntime(configs[provider]!()).executeNative("sys", messages, tools);
  sent = inference().at(-1)!.body!;
  return result;
}

beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|Z_AI|KIMI)_|^ZERO_(MODEL|FEATURE_PROMPT_CACHE|PROMPT_CACHE|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_)/.test(k)) delete process.env[k];
  sent = {};
});
afterEach(() => { vi.unstubAllGlobals(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

describe("prompt caching on the wire", () => {
  it("marks the system prompt for a supporting provider (covering tools too)", async () => {
    await run("anthropic", longConversation(1), [tool("http_request")]);
    // `system` becomes a block array, the only shape that accepts a marker.
    expect(sent.system).toMatchObject([{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }]);
  });

  it("marks the newest message so the next turn reads the cache back", async () => {
    await run("anthropic", longConversation(2));
    const last = sent.messages[sent.messages.length - 1];
    expect(last.content[last.content.length - 1].cache_control).toMatchObject({ type: "ephemeral" });
  });

  it("never exceeds the 4-breakpoint API limit on a long conversation", async () => {
    await run("anthropic", longConversation(60), [tool("a"), tool("b")]);
    expect(countBreakpoints(sent)).toBeLessThanOrEqual(4);
    expect(countBreakpoints(sent.system) + countBreakpoints(sent.messages)).toBeGreaterThan(1);
  });

  it("emits NO cache_control for a non-supporting provider and keeps its plain system message", async () => {
    await run("openai", longConversation(30), [tool("a")]);
    expect(countBreakpoints(sent)).toBe(0);
    expect(sent.messages[0]).toMatchObject({ role: expect.stringMatching(/^(system|developer)$/), content: "sys" });
  });

  it("keeps unverified Anthropic-compatible providers uncached by default", async () => {
    await run("z-ai", longConversation(30));
    expect(countBreakpoints(sent)).toBe(0);
    expect(typeof sent.system === "string" || JSON.stringify(sent.system).includes("cache_control") === false).toBe(true);
  });

  it("caches an Anthropic-compatible provider once explicitly opted in", async () => {
    process.env["ZERO_PROMPT_CACHE_EXTRA_PROVIDERS"] = "z-ai";
    await run("z-ai", longConversation(2));
    expect(countBreakpoints(sent)).toBeGreaterThan(0);
  });

  it("emits nothing when the feature flag is off", async () => {
    process.env["ZERO_FEATURE_PROMPT_CACHE"] = "0";
    await run("anthropic", longConversation(30));
    expect(countBreakpoints(sent)).toBe(0);
  });

  it("surfaces cache read/write counts and reports TOTAL prompt tokens", async () => {
    const result = await run("anthropic", longConversation(1));
    // 120 uncached + 30000 read + 900 written = 31020 total prompt tokens.
    expect(result.usage).toEqual({ inputTokens: 31_020, outputTokens: 40, cachedInputTokens: 30_000, cacheWriteTokens: 900 });
  });

  it("re-plans breakpoints over rewritten history after compaction", async () => {
    const grown = longConversation(40);
    await run("anthropic", grown);
    expect(countBreakpoints(sent.messages)).toBeGreaterThan(0);
    const compacted: NativeMessage[] = [grown[0]!, { role: "assistant", content: [{ type: "text", text: "summary of prior turns" }] }, ...grown.slice(-4)];
    await run("anthropic", compacted);
    expect(sent.messages.length).toBe(compacted.length);
    const last = sent.messages[sent.messages.length - 1];
    expect(last.content[last.content.length - 1].cache_control).toMatchObject({ type: "ephemeral" });
    expect(countBreakpoints(sent.system)).toBe(1);
  });

  it("does not persist markers onto the caller's message objects", async () => {
    const messages = longConversation(2);
    await run("anthropic", messages);
    for (const message of messages) for (const block of message.content) expect(block).not.toHaveProperty("cache_control");
  });
});
