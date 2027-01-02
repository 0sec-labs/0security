import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelProvider, normalizeModel } from "../../shared/index.js";
import { PiAiRuntime } from "./runtime.js";
import { parseLlmFallbackChain, resolveFailoverProvider } from "../providers/fallback.js";
import { chatFixture, type ChatFixtureReply } from "./chat-fixtures.js";
import type { NativeMessage, NativeToolDef } from "../types.js";

const messages: NativeMessage[] = [{ role: "user", content: [{ type: "text", text: "Inspect the source" }] }];
const tools: NativeToolDef[] = [{ name: "read_file", description: "Read source", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const answer: ChatFixtureReply = { content: "Voight answer", usage: { prompt_tokens: 12, completion_tokens: 4 } };
const reply = (): typeof fetch => async (_url, init) => chatFixture(init, answer);
const BASE_ENV = { ZERO_LLM_FALLBACK: "", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_CODEX_AUTH_JSON_PATH: "/nonexistent/0-test/auth.json" } as const;
const ENV = { VOIGHT_API_KEY: "synthetic-voight-key", ...BASE_ENV };
type Config = Omit<ConstructorParameters<typeof PiAiRuntime>[0], "type" | "timeout">;
function make(config: Config) { return new PiAiRuntime({ type: "api", timeout: 1000, ...config }); }

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (/^(?:ZERO_|OPENAI_|OPENROUTER_|ANTHROPIC_|AZURE_OPENAI_|DEEPSEEK_|Z_AI_|KIMI_|QWEN_|XAI_|OPENCODE_|TOGETHER_|GMI_|AIAPI_NETWORK_|VOIGHT_)/.test(key)) vi.stubEnv(key, undefined);
  }
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("Voight transport", () => {
  it("strips the routing prefix, sends the Bearer key and completes a tool round trip", async () => {
    const replies: ChatFixtureReply[] = [
      { content: null, toolCalls: [{ id: "call-read", name: "read_file", arguments: '{"path":"src/main.ts"}' }] },
      answer,
    ];
    let turn = 0;
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => chatFixture(init, replies[Math.min(turn++, 1)]!));
    vi.stubGlobal("fetch", fetchMock);
    const rt = make({ model: "voight/z-ai/glm-5.3-flash", env: { ...ENV, Z_AI_API_KEY: "synthetic-zai-key" } });
    expect(rt.resolvedProvider()).toBe("voight");
    const first = await rt.executeNative("Review", messages, tools);
    expect(first).toMatchObject({ stopReason: "tool_use", content: expect.arrayContaining([{ type: "tool_use", id: "call-read", name: "read_file", input: { path: "src/main.ts" } }]) });
    const second = await rt.executeNative("Review", [...messages,
      { role: "assistant", content: first.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call-read", content: "export const answer = 42;" }] },
    ], tools);
    expect(second).toMatchObject({ content: [{ type: "text", text: "Voight answer" }], stopReason: "end_turn" });
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe("https://gateway.voight.xyz/v1/chat/completions");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer synthetic-voight-key");
      expect(JSON.parse(String(init?.body)).model).toBe("z-ai/glm-5.3-flash");
    }
  });

  it("sends no OpenAI account headers from the environment", async () => {
    vi.stubEnv("OPENAI_ORG_ID", "synthetic-org");
    vi.stubEnv("OPENAI_PROJECT_ID", "synthetic-project");
    vi.stubEnv("OPENAI_CUSTOM_HEADERS", "X-Other-Secret: synthetic-secret\nAuthorization: Bearer synthetic-other-key");
    const fetchMock = vi.fn<typeof fetch>(reply());
    vi.stubGlobal("fetch", fetchMock);
    await make({ provider: "voight", env: ENV }).executeNative("Review", messages, []);
    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
    for (const name of ["openai-organization", "openai-project", "x-other-secret"]) expect(headers.has(name)).toBe(false);
    expect(headers.get("Authorization")).toBe("Bearer synthetic-voight-key");
  });

  it.each([
    ["https://gateway.example/v1/", "https://gateway.example/v1/chat/completions"],
    ["https://gateway.example", "https://gateway.example/v1/chat/completions"],
    ["https://gateway.example/", "https://gateway.example/v1/chat/completions"],
  ])("uses VOIGHT_BASE_URL %s", async (baseUrl, expected) => {
    const fetchMock = vi.fn<typeof fetch>(reply());
    vi.stubGlobal("fetch", fetchMock);
    await make({ provider: "voight", env: { ...ENV, VOIGHT_BASE_URL: baseUrl } }).executeNative("Review", messages, []);
    expect(fetchMock.mock.calls[0][0]).toBe(expected);
  });

  it("lists the models by id", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [
      { id: "qwen/qwen4-35b-a3b", name: "Qwen4 35B-A3B", context_length: 131072 },
      { id: "z-ai/glm-5.4", name: "GLM-5.4", context_length: 1000000 },
    ] }));
    vi.stubGlobal("fetch", fetchMock);
    expect((await make({ provider: "voight", env: ENV }).availableModelCatalog()).map(model => model.id)).toEqual(["qwen/qwen4-35b-a3b", "z-ai/glm-5.4"]);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://gateway.voight.xyz/v1/models");
  });
});

describe("Voight provider selection", () => {
  it("never claims a model family and never outranks another key", () => {
    expect(make({ model: "z-ai/glm-5.3-flash", env: { ...ENV, Z_AI_API_KEY: "synthetic-zai-key" } }).resolvedProvider()).toBe("z-ai");
    for (const [key, provider] of [["OPENAI_API_KEY", "openai"], ["OPENROUTER_API_KEY", "openrouter"], ["DEEPSEEK_API_KEY", "deepseek"], ["ANTHROPIC_API_KEY", "anthropic"], ["TOGETHER_API_KEY", "together"], ["GMI_API_KEY", "gmi"], ["AIAPI_NETWORK_API_KEY", "aiapi-network"]] as const) {
      expect(make({ env: { ...ENV, [key]: "synthetic-other-key" } }).resolvedProvider()).toBe(provider);
    }
  });

  it("is used when it is the only configured credential", () => {
    const rt = make({ env: ENV });
    expect(rt.resolvedProvider()).toBe("voight");
    expect(rt.resolvedModel()).toBe("qwen/qwen4-35b-a3b");
  });

  it("keeps the connection when forking a subagent", async () => {
    const child = await make({ model: "voight/qwen/qwen4-35b-a3b", env: ENV }).forkForSubagent(500);
    expect(child.resolvedProvider()).toBe("voight");
    expect(child.resolvedModel()).toBe("qwen/qwen4-35b-a3b");
  });

  it("requires its own nonblank credential", async () => {
    expect(resolveFailoverProvider("voight", "qwen/qwen4-35b-a3b", { OPENAI_API_KEY: "synthetic-other-key" })).toBeUndefined();
    expect(resolveFailoverProvider("voight", "qwen/qwen4-35b-a3b", ENV))
      .toEqual({ apiKey: "synthetic-voight-key", baseUrl: "https://gateway.voight.xyz/v1", wireApi: "chat_completions" });
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const result = await make({ model: "voight/qwen/qwen4-35b-a3b", env: { ...BASE_ENV, OPENAI_API_KEY: "synthetic-other-key" } }).executeNative("Review", messages, []);
    expect(result.error).toMatch(/requires VOIGHT_API_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts the fallback chain and attributes the prefixed id", () => {
    expect(parseLlmFallbackChain({ ZERO_LLM_FALLBACK: "voight:qwen/qwen4-35b-a3b" }))
      .toMatchObject([{ provider: "voight", model: "qwen/qwen4-35b-a3b" }]);
    expect(modelProvider("voight/qwen/qwen4-35b-a3b")).toBe("voight");
    expect(normalizeModel("voight/qwen/qwen4-35b-a3b")).toBe("qwen4-35b-a3b");
  });
});
