import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelProvider, normalizeModel } from "../../shared/index.js";
import { PiAiRuntime } from "./runtime.js";
import { parseLlmFallbackChain, resolveFailoverProvider } from "../providers/fallback.js";
import { chatFixture, type ChatFixtureReply } from "./chat-fixtures.js";
import type { NativeMessage, NativeToolDef } from "../types.js";

const messages: NativeMessage[] = [{ role: "user", content: [{ type: "text", text: "Inspect the source" }] }];
const tools: NativeToolDef[] = [{ name: "read_file", description: "Read source", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const answer: ChatFixtureReply = { content: "AI API answer", usage: { prompt_tokens: 12, completion_tokens: 4 } };
const reply = (): typeof fetch => async (_url, init) => chatFixture(init, answer);
const BASE_ENV = { ZERO_LLM_FALLBACK: "", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_CODEX_AUTH_JSON_PATH: "/nonexistent/0-test/auth.json" } as const;
const ENV = { AIAPI_NETWORK_API_KEY: "synthetic-aiapi-key", ...BASE_ENV };
type Config = Omit<ConstructorParameters<typeof PiAiRuntime>[0], "type" | "timeout">;
function make(config: Config) { return new PiAiRuntime({ type: "api", timeout: 1000, ...config }); }

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (/^(?:ZERO_|OPENAI_|OPENROUTER_|ANTHROPIC_|AZURE_OPENAI_|DEEPSEEK_|Z_AI_|KIMI_|QWEN_|XAI_|OPENCODE_|TOGETHER_|GMI_|AIAPI_NETWORK_|VOIGHT_)/.test(key)) vi.stubEnv(key, undefined);
  }
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("AI API (aiapi.network) transport", () => {
  it("strips the routing prefix, sends the Bearer key and completes a tool round trip", async () => {
    const replies: ChatFixtureReply[] = [
      { content: null, toolCalls: [{ id: "call-read", name: "read_file", arguments: '{"path":"src/main.ts"}' }] },
      answer,
    ];
    let turn = 0;
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => chatFixture(init, replies[Math.min(turn++, 1)]!));
    vi.stubGlobal("fetch", fetchMock);
    const rt = make({ model: "aiapi-network/glm-5.3-flash", env: { ...ENV, Z_AI_API_KEY: "synthetic-zai-key" } });
    expect(rt.resolvedProvider()).toBe("aiapi-network");
    const first = await rt.executeNative("Review", messages, tools);
    expect(first).toMatchObject({ stopReason: "tool_use", content: expect.arrayContaining([{ type: "tool_use", id: "call-read", name: "read_file", input: { path: "src/main.ts" } }]) });
    const second = await rt.executeNative("Review", [...messages,
      { role: "assistant", content: first.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call-read", content: "export const answer = 42;" }] },
    ], tools);
    expect(second).toMatchObject({ content: [{ type: "text", text: "AI API answer" }], stopReason: "end_turn" });
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe("https://api.aiapi.network/v1/chat/completions");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer synthetic-aiapi-key");
      expect(JSON.parse(String(init?.body)).model).toBe("glm-5.3-flash");
    }
  });

  it("sends no OpenAI account headers from the environment", async () => {
    vi.stubEnv("OPENAI_ORG_ID", "synthetic-org");
    vi.stubEnv("OPENAI_PROJECT_ID", "synthetic-project");
    vi.stubEnv("OPENAI_CUSTOM_HEADERS", "X-Other-Secret: synthetic-secret\nAuthorization: Bearer synthetic-other-key");
    const fetchMock = vi.fn<typeof fetch>(reply());
    vi.stubGlobal("fetch", fetchMock);
    await make({ provider: "aiapi-network", env: ENV }).executeNative("Review", messages, []);
    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
    for (const name of ["openai-organization", "openai-project", "x-other-secret"]) expect(headers.has(name)).toBe(false);
    expect(headers.get("Authorization")).toBe("Bearer synthetic-aiapi-key");
  });

  it.each([
    ["https://gateway.example/v1/", "https://gateway.example/v1/chat/completions"],
    ["https://gateway.example", "https://gateway.example/v1/chat/completions"],
    ["https://gateway.example/", "https://gateway.example/v1/chat/completions"],
  ])("uses AIAPI_NETWORK_BASE_URL %s", async (baseUrl, expected) => {
    const fetchMock = vi.fn<typeof fetch>(reply());
    vi.stubGlobal("fetch", fetchMock);
    await make({ provider: "aiapi-network", env: { ...ENV, AIAPI_NETWORK_BASE_URL: baseUrl } }).executeNative("Review", messages, []);
    expect(fetchMock.mock.calls[0][0]).toBe(expected);
  });

  it("lists text models only", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ object: "list", data: [
      { id: "deepseek-v4.1-flash", type: "text", context_length: 1000000 },
      { id: "no-type-model" },
      { id: "null-type-model", type: null },
      { id: "text-embedding-3-small", type: "embeddings" },
    ] }));
    vi.stubGlobal("fetch", fetchMock);
    expect((await make({ provider: "aiapi-network", env: ENV }).availableModelCatalog()).map(model => model.id)).toEqual(["deepseek-v4.1-flash", "no-type-model", "null-type-model"]);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://api.aiapi.network/v1/models");
  });
});

describe("AI API (aiapi.network) provider selection", () => {
  it("never claims a model family and never outranks another key", () => {
    expect(make({ model: "glm-5.3-flash", env: { ...ENV, Z_AI_API_KEY: "synthetic-zai-key" } }).resolvedProvider()).toBe("z-ai");
    for (const [key, provider] of [["OPENAI_API_KEY", "openai"], ["OPENROUTER_API_KEY", "openrouter"], ["DEEPSEEK_API_KEY", "deepseek"], ["ANTHROPIC_API_KEY", "anthropic"], ["TOGETHER_API_KEY", "together"], ["GMI_API_KEY", "gmi"]] as const) {
      expect(make({ env: { ...ENV, [key]: "synthetic-other-key" } }).resolvedProvider()).toBe(provider);
    }
  });

  it("is used when it is the only configured credential", () => {
    const rt = make({ env: ENV });
    expect(rt.resolvedProvider()).toBe("aiapi-network");
    expect(rt.resolvedModel()).toBe("deepseek-v4.1-flash");
  });

  it("keeps the connection when forking a subagent", async () => {
    const child = await make({ model: "aiapi-network/deepseek-v4.1-flash", env: ENV }).forkForSubagent(500);
    expect(child.resolvedProvider()).toBe("aiapi-network");
    expect(child.resolvedModel()).toBe("deepseek-v4.1-flash");
  });

  it("requires its own nonblank credential", async () => {
    expect(resolveFailoverProvider("aiapi-network", "deepseek-v4.1-flash", { OPENAI_API_KEY: "synthetic-other-key" })).toBeUndefined();
    expect(resolveFailoverProvider("aiapi-network", "deepseek-v4.1-flash", ENV))
      .toEqual({ apiKey: "synthetic-aiapi-key", baseUrl: "https://api.aiapi.network/v1", wireApi: "chat_completions" });
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const result = await make({ model: "aiapi-network/deepseek-v4.1-flash", env: { ...BASE_ENV, OPENAI_API_KEY: "synthetic-other-key" } }).executeNative("Review", messages, []);
    expect(result.error).toMatch(/requires AIAPI_NETWORK_API_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts the fallback chain and attributes the prefixed id", () => {
    expect(parseLlmFallbackChain({ ZERO_LLM_FALLBACK: "aiapi-network:deepseek-v4.1-flash" }))
      .toMatchObject([{ provider: "aiapi-network", model: "deepseek-v4.1-flash" }]);
    expect(modelProvider("aiapi-network/deepseek-v4.1-flash")).toBe("aiapi-network");
    expect(normalizeModel("aiapi-network/deepseek-v4.1-flash")).toBe("deepseek-v4.1-flash");
  });
});
