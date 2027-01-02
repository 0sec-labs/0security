import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createWorkbenchProviderBroker,
  WORKBENCH_BROKER_PROVIDERS,
  WORKBENCH_CREDENTIAL_PLACEHOLDER,
  type WorkbenchBrokerProvider,
  type WorkbenchProviderBrokerOptions,
  type WorkbenchProviderRequest,
} from "./workbench-provider-broker.js";
import { detectProvider } from "./providers/provider-detect.js";
import { CODEX_API_ENDPOINT } from "./providers/provider-config.js";

vi.mock("./smolvm-broker.js", () => ({ isAdmittedSmolvmWorkbench: () => true }));

const model = "gpt-5.6-sol", token = "host-only-fixture-access-token";
function request(): WorkbenchProviderRequest {
  return { provider: "chatgpt-codex", model, body: JSON.stringify({ model, instructions: "fixture", input: [], store: false, stream: true }) };
}
function fixture(extra: Partial<WorkbenchProviderBrokerOptions> = {}) {
  const resolveCredentials = vi.fn(async () => ({ accessToken: token, accountId: "fixture-account" }));
  const fetchImpl = vi.fn(async () => new Response("data: fixture\n\n", { headers: { "content-type": "text/event-stream", "set-cookie": token } }));
  const broker = createWorkbenchProviderBroker({ provider: "chatgpt-codex", models: [model], resolveCredentials, fetchImpl, ...extra });
  return { broker, resolveCredentials, fetchImpl };
}

describe("host provider credential broker", () => {
  it("keeps credentials private and only sends them to the fixed upstream route", async () => {
    const { broker, resolveCredentials, fetchImpl } = fixture();
    expect(resolveCredentials).not.toHaveBeenCalled();
    expect(JSON.stringify(broker.grant)).not.toContain(token);
    const response = await broker.request(request());
    expect(await response.text()).toContain("fixture");
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, options] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(options.redirect).toBe("error");
    expect(new Headers(options.headers).get("authorization")).toBe(`Bearer ${token}`);
    expect(new Headers(options.headers).get("chatgpt-account-id")).toBe("fixture-account");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("authorization")).toBeNull();
    await broker.close();
  });

  it.each([
    (r: WorkbenchProviderRequest) => ({ ...r, provider: "openai" }),
    (r: WorkbenchProviderRequest) => ({ ...r, model: "ungranted-model" }),
    (r: WorkbenchProviderRequest) => ({ ...r, url: "https://attacker.invalid" }),
    (r: WorkbenchProviderRequest) => ({ ...r, headers: { Authorization: "guest-selected" } }),
    (r: WorkbenchProviderRequest) => ({ ...r, body: JSON.stringify({ ...JSON.parse(r.body), model: "different-model" }) }),
    (r: WorkbenchProviderRequest) => ({ ...r, body: JSON.stringify({ ...JSON.parse(r.body), store: true }) }),
    (r: WorkbenchProviderRequest) => ({ ...r, body: JSON.stringify({ ...JSON.parse(r.body), tools: [{ type: "mcp", server_url: "https://attacker.invalid" }] }) }),
    (r: WorkbenchProviderRequest) => ({ ...r, body: JSON.stringify({ ...JSON.parse(r.body), input: [{ content: [{ type: "input_image", image_url: "https://attacker.invalid" }] }] }) }),
  ])("refuses ungranted route/model/state/hosted capability before credential resolution (%#)", async (mutate) => {
    const { broker, resolveCredentials, fetchImpl } = fixture();
    await expect(broker.request(mutate(request()))).rejects.toThrow();
    expect(resolveCredentials).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    await broker.close();
  });

  it("redacts token echoes across response chunks without exporting raw errors", async () => {
    const encoder = new TextEncoder();
    let n = 0;
    const chunks = [`data: ${token.slice(0, 11)}`, `${token.slice(11)}\n\n`];
    const { broker } = fixture({ fetchImpl: async () => new Response(new ReadableStream({
      pull(stream) { if (n < chunks.length) stream.enqueue(encoder.encode(chunks[n++])); else stream.close(); },
    }), { status: 400 }) });
    const response = await broker.request(request());
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("data: [redacted]\n\n");
    await broker.close();
    const failed = fixture({ fetchImpl: async () => { throw new Error(`private failure ${token}`); } });
    await expect(failed.broker.request(request())).rejects.toThrow("Host provider request failed");
    await failed.broker.close();
  });

  it("keeps pulling when a chunk contains only a withheld secret prefix", async () => {
    const encoder = new TextEncoder(); let index = 0;
    const chunks = ["data: first\n\n", token.slice(0, 5), token.slice(5) + "\n\n", "data: complete\n\n"];
    const { broker } = fixture({ fetchImpl: async () => new Response(new ReadableStream({ async pull(stream) {
      await new Promise(resolve => setTimeout(resolve, 5));
      if (index < chunks.length) stream.enqueue(encoder.encode(chunks[index++])); else stream.close();
    } })) });
    try {
      const response = await broker.request(request());
      const result = response.text();
      expect(await Promise.race([result, new Promise(resolve => setTimeout(() => resolve("stalled"), 250))])).toBe("data: first\n\n[redacted]\n\ndata: complete\n\n");
    } finally { await broker.close(); }
  });

  it("counts a streaming response against concurrency until consumed, then enforces the request budget", async () => {
    const { broker } = fixture({ limits: { maxConcurrent: 1, maxRequests: 2 } });
    const first = await broker.request(request());
    await expect(broker.request(request())).rejects.toThrow("concurrency limit");
    await first.text();
    await (await broker.request(request())).text();
    await expect(broker.request(request())).rejects.toThrow("budget exhausted");
    await broker.close();
  });

  it("rejects oversized input before auth and cancels oversized upstream output", async () => {
    const input = fixture({ limits: { maxRequestBytes: 10 } });
    await expect(input.broker.request(request())).rejects.toThrow("byte limit");
    expect(input.resolveCredentials).not.toHaveBeenCalled();
    await input.broker.close();
    let cancelled = false;
    const output = fixture({ limits: { maxResponseBytes: 10 }, fetchImpl: async () => new Response(new ReadableStream({
      start(stream) { stream.enqueue(new TextEncoder().encode("data: this is too much\n\n")); },
      cancel() { cancelled = true; },
    })) });
    await expect((await output.broker.request(request())).text()).rejects.toThrow();
    expect(cancelled).toBe(true);
    await output.broker.close();
  });

  it("propagates caller cancellation through an open response and closes session authority", async () => {
    let cancelled = false;
    const caller = new AbortController();
    const { broker } = fixture({ fetchImpl: async () => new Response(new ReadableStream({ cancel() { cancelled = true; } })) });
    const response = await broker.request(request(), caller.signal);
    caller.abort();
    await expect(response.text()).rejects.toThrow("cancelled");
    expect(cancelled).toBe(true);
    await broker.close();
    await expect(broker.request(request())).rejects.toThrow("closed");
  });

  it("consumes a credential rejection that races caller cancellation", async () => {
    const caller = new AbortController();
    const observed = vi.fn();
    const { broker, fetchImpl } = fixture({
      resolveCredentials: async signal => {
        observed(signal?.aborted);
        caller.abort();
        observed(signal?.aborted);
        throw new Error("Identity request interrupted");
      },
    });
    try {
      await expect(broker.request(request(), caller.signal)).rejects.toThrow("cancelled");
      expect(observed.mock.calls).toEqual([[false], [true]]);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await broker.close();
    }
  });

  it("enforces deadlines during host credential resolution without calling upstream", async () => {
    const pending = new Promise<{ accessToken: string }>(() => {});
    const { broker, fetchImpl } = fixture({ limits: { timeoutMs: 15 }, resolveCredentials: () => pending });
    await expect(broker.request(request())).rejects.toThrow("timed out");
    expect(fetchImpl).not.toHaveBeenCalled();
    await broker.close();
  });

  it("refuses the guest placeholder as a host credential", async () => {
    const { broker, fetchImpl } = fixture({ resolveCredentials: async () => ({ accessToken: WORKBENCH_CREDENTIAL_PLACEHOLDER }) });
    await expect(broker.request(request())).rejects.toThrow("Host provider request failed");
    expect(fetchImpl).not.toHaveBeenCalled();
    await broker.close();
  });
});

/** Per-provider fixture used by the table over WORKBENCH_BROKER_PROVIDERS. A new list entry must get a row here. */
type ProviderSecretFixture = {
  model: string;
  baseUrl?: string;
  wireApi: "responses" | "chat_completions" | "anthropic_messages";
  body: (model: string) => Record<string, unknown>;
  expectedUrl: string;
  authHeader: string;
  authPrefix?: string;
  accountId?: string;
};

const RESPONSES_BODY = (m: string) => ({ model: m, instructions: "fixture", input: [], store: false, stream: true });
const CHAT_BODY = (m: string) => ({ model: m, messages: [{ role: "user", content: "hi" }], stream: true });
const ANTHROPIC_BODY = (m: string) => ({ model: m, messages: [{ role: "user", content: "hi" }], max_tokens: 32, stream: true });

const PROVIDER_SECRET_FIXTURES: Record<WorkbenchBrokerProvider, ProviderSecretFixture> = {
  "chatgpt-codex": {
    model: "gpt-5.6-sol", wireApi: "responses", body: RESPONSES_BODY,
    expectedUrl: CODEX_API_ENDPOINT, authHeader: "authorization", authPrefix: "Bearer ", accountId: "fixture-account",
  },
  openai: {
    model: "gpt-4o", baseUrl: "https://api.openai.com/v1", wireApi: "chat_completions", body: CHAT_BODY,
    expectedUrl: "https://api.openai.com/v1/chat/completions", authHeader: "authorization", authPrefix: "Bearer ",
  },
  anthropic: {
    model: "claude-sonnet-5-5", baseUrl: "https://api.anthropic.com", wireApi: "anthropic_messages", body: ANTHROPIC_BODY,
    expectedUrl: "https://api.anthropic.com/v1/messages", authHeader: "x-api-key",
  },
  azure: {
    model: "gpt-5-deployment", baseUrl: "https://example.openai.azure.com/openai/v1", wireApi: "responses", body: RESPONSES_BODY,
    expectedUrl: "https://example.openai.azure.com/openai/v1/responses", authHeader: "api-key",
  },
  deepseek: {
    model: "deepseek-flash", baseUrl: "https://api.deepseek.com", wireApi: "responses", body: RESPONSES_BODY,
    expectedUrl: "https://api.deepseek.com/responses", authHeader: "authorization", authPrefix: "Bearer ",
  },
  openrouter: {
    model: "anthropic/claude-sonnet-5.5", baseUrl: "https://openrouter.ai/api/v1", wireApi: "chat_completions", body: CHAT_BODY,
    expectedUrl: "https://openrouter.ai/api/v1/chat/completions", authHeader: "authorization", authPrefix: "Bearer ",
  },
  "z-ai": {
    model: "glm-5.3", baseUrl: "https://api.z.ai/api/anthropic", wireApi: "anthropic_messages", body: ANTHROPIC_BODY,
    expectedUrl: "https://api.z.ai/api/anthropic/v1/messages", authHeader: "x-api-key",
  },
  kimi: {
    model: "k3", baseUrl: "https://api.kimi.com/coding", wireApi: "anthropic_messages", body: ANTHROPIC_BODY,
    expectedUrl: "https://api.kimi.com/coding/v1/messages", authHeader: "x-api-key",
  },
  qwen: {
    model: "qwen3.8-max", baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", wireApi: "chat_completions", body: CHAT_BODY,
    expectedUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions", authHeader: "authorization", authPrefix: "Bearer ",
  },
  xai: {
    model: "grok-4.7", baseUrl: "https://api.x.ai/v1", wireApi: "chat_completions", body: CHAT_BODY,
    expectedUrl: "https://api.x.ai/v1/chat/completions", authHeader: "authorization", authPrefix: "Bearer ",
  },
  together: {
    model: "openai/gpt-oss-120b", baseUrl: "https://api.together.ai/v1", wireApi: "chat_completions", body: CHAT_BODY,
    expectedUrl: "https://api.together.ai/v1/chat/completions", authHeader: "authorization", authPrefix: "Bearer ",
  },
  gmi: {
    model: "deepseek-ai/DeepSeek-V4-Flash", baseUrl: "https://api.gmi-serving.com/v1", wireApi: "chat_completions", body: CHAT_BODY,
    expectedUrl: "https://api.gmi-serving.com/v1/chat/completions", authHeader: "authorization", authPrefix: "Bearer ",
  },
  "aiapi-network": {
    model: "deepseek-v4.1-flash", baseUrl: "https://api.aiapi.network/v1", wireApi: "chat_completions", body: CHAT_BODY,
    expectedUrl: "https://api.aiapi.network/v1/chat/completions", authHeader: "authorization", authPrefix: "Bearer ",
  },
  voight: {
    model: "qwen/qwen4-35b-a3b", baseUrl: "https://gateway.voight.xyz/v1", wireApi: "chat_completions", body: CHAT_BODY,
    expectedUrl: "https://gateway.voight.xyz/v1/chat/completions", authHeader: "authorization", authPrefix: "Bearer ",
  },
  opencode: {
    model: "big-pickle", baseUrl: "https://opencode.ai/zen/v1", wireApi: "chat_completions", body: CHAT_BODY,
    expectedUrl: "https://opencode.ai/zen/v1/chat/completions", authHeader: "authorization", authPrefix: "Bearer ",
  },
};

const resolvePublic = async () => ["93.184.216.34"];
const WIRE_PROVIDER = { responses: "deepseek", chat_completions: "openai", anthropic_messages: "anthropic" } as const;
const WIRES = Object.keys(WIRE_PROVIDER) as (keyof typeof WIRE_PROVIDER)[];

function wireBroker(wire: keyof typeof WIRE_PROVIDER, extra: Partial<WorkbenchProviderBrokerOptions> = {}) {
  const provider = WIRE_PROVIDER[wire], entry = PROVIDER_SECRET_FIXTURES[provider];
  const fetchImpl = vi.fn(async () => new Response("data: ok\n\n"));
  const broker = createWorkbenchProviderBroker({ provider, models: [entry.model], baseUrl: entry.baseUrl, wireApi: entry.wireApi,
    resolveCredentials: async () => ({ accessToken: "wire-secret-token-value" }), fetchImpl: fetchImpl as typeof fetch, ...extra });
  const send = (mutate: (body: Record<string, unknown>) => Record<string, unknown>) =>
    broker.request({ provider, model: entry.model, body: JSON.stringify(mutate(entry.body(entry.model))) });
  return { broker, fetchImpl, send };
}

describe("brokered credentials stay outside the sandboxed process", () => {
  it("covers every WORKBENCH_BROKER_PROVIDERS entry with a secret-absence fixture", () => {
    expect(Object.keys(PROVIDER_SECRET_FIXTURES).sort()).toEqual([...WORKBENCH_BROKER_PROVIDERS].sort());
  });

  const logSpies: Record<string, ReturnType<typeof vi.spyOn>> = {};
  beforeAll(() => {
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      logSpies[method] = vi.spyOn(console, method).mockImplementation(() => {});
    }
  });
  afterEach(() => { for (const spy of Object.values(logSpies)) spy.mockClear(); });
  afterAll(() => { for (const spy of Object.values(logSpies)) spy.mockRestore(); });

  it.each([...WORKBENCH_BROKER_PROVIDERS])("%s: the guest runtime ignores a real key in its environment and adopts only the placeholder", (provider) => {
    const entry = PROVIDER_SECRET_FIXTURES[provider];
    const secret = `fixture-secret-${provider}-never-in-guest`;
    // A leaked real key in every provider variable: the real guest-side resolver must still choose the placeholder.
    const env: NodeJS.ProcessEnv = {
      ZERO_WORKBENCH_PROVIDER_PROXY: "http://127.0.0.1:43123/provider/request",
      ZERO_WORKBENCH_PROVIDER: provider, ZERO_WORKBENCH_PROVIDER_MODEL: entry.model,
      OPENAI_API_KEY: secret, ANTHROPIC_API_KEY: secret, AZURE_OPENAI_API_KEY: secret, OPENROUTER_API_KEY: secret,
      DEEPSEEK_API_KEY: secret, Z_AI_API_KEY: secret, KIMI_API_KEY: secret, QWEN_API_KEY: secret, XAI_API_KEY: secret,
      TOGETHER_API_KEY: secret, GMI_API_KEY: secret, AIAPI_NETWORK_API_KEY: secret, VOIGHT_API_KEY: secret, OPENCODE_API_KEY: secret, ZERO_CHATGPT_ACCESS_TOKEN: secret,
    };
    const detected = detectProvider(secret, entry.model, env);
    expect(detected.apiKey).toBe(WORKBENCH_CREDENTIAL_PLACEHOLDER);
    expect(JSON.stringify(detected)).not.toContain(secret);
    expect(detected.baseUrl).toBe("http://127.0.0.1:43123/provider/request");
  });

  /** Every spelling of the secret an upstream could echo. */
  function echoes(secret: string): string[] {
    const b64 = Buffer.from(secret).toString("base64");
    return [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), encodeURIComponent(secret).replace(/%[0-9A-F]{2}/g, e => e.toLowerCase()), b64, b64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""),
      Buffer.from(`x${secret}`).toString("base64").slice(2), Buffer.from(`xy${secret}`).toString("base64").slice(3)];
  }

  it.each([...WORKBENCH_BROKER_PROVIDERS])("%s: real outputs, errors, headers and logs never contain the key in any encoding", async (provider) => {
    const entry = PROVIDER_SECRET_FIXTURES[provider];
    const secret = `fixture/secret+"${provider}"\\never=in-guest`;
    const variants = echoes(secret);
    const seen: string[] = [];
    const run = async (status: number, headers: Record<string, string>, body: string) => {
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe(entry.expectedUrl);
        expect(new Headers(init?.headers).get(entry.authHeader)).toBe(`${entry.authPrefix ?? ""}${secret}`);
        expect(String(init?.body)).not.toContain(secret);
        return new Response(body, { status, headers: { "content-type": "text/event-stream", ...headers } });
      });
      const broker = createWorkbenchProviderBroker({ provider, models: [entry.model], baseUrl: entry.baseUrl, wireApi: entry.wireApi,
        resolveCredentials: async () => ({ accessToken: secret, accountId: entry.accountId }), fetchImpl: fetchImpl as typeof fetch });
      try {
        expect(JSON.stringify(broker.grant)).not.toContain(secret);
        const response = await broker.request({ provider, model: entry.model, body: JSON.stringify(entry.body(entry.model)) });
        seen.push(await response.text(), JSON.stringify([...response.headers]), String(response.status));
        return response;
      } finally { await broker.close(); }
    };
    const echoBody = variants.map((variant, index) => `data: ${index}:${variant}\n\n`).join("");
    expect((await run(200, {}, echoBody)).status).toBe(200);
    expect((await run(401, {}, `{"error":"bad key ${variants.join(" ")}"}`)).status).toBe(401);
    await run(200, { "content-type": `text/event-stream; x=${secret}` }, "data: x\n\n");
    const failing = createWorkbenchProviderBroker({ provider, models: [entry.model], baseUrl: entry.baseUrl, wireApi: entry.wireApi,
      resolveCredentials: async () => ({ accessToken: secret, accountId: entry.accountId }),
      fetchImpl: (async () => { throw new Error(`upstream said ${variants.join(" ")}`); }) as typeof fetch });
    const error = await failing.request({ provider, model: entry.model, body: JSON.stringify(entry.body(entry.model)) }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    seen.push((error as Error).message);
    await failing.close();
    const logged = Object.values(logSpies).flatMap(spy => spy.mock.calls).map(args => args.map(String).join(" "));
    for (const text of [...seen, ...logged]) for (const variant of variants) expect(text).not.toContain(variant);
    expect(seen[0]).toContain("[redacted]");
    expect(seen[0]).toContain("0:[redacted]");
  });

  it("redacts encoded spellings of a short credential", async () => {
    const short = "k3y/+9";
    const echo = [short, encodeURIComponent(short), encodeURIComponent(short).toLowerCase(), Buffer.from(short).toString("base64")].join(" ");
    const { broker } = fixture({ resolveCredentials: async () => ({ accessToken: short }), fetchImpl: async () => new Response(`data: ${echo}\n\n`) });
    const text = await (await broker.request(request())).text();
    for (const spelling of echo.split(" ")) expect(text).not.toContain(spelling);
    await broker.close();
  });

  it("does not mangle ordinary text that merely resembles a secret", async () => {
    const { broker } = fixture({ resolveCredentials: async () => ({ accessToken: token }), fetchImpl: async () => new Response("data: host-only fixture access token\n\n") });
    expect(await (await broker.request(request())).text()).toBe("data: host-only fixture access token\n\n");
    await broker.close();
  });
});

describe("request validation per wire", () => {
  const bad = (name: string, mutate: (b: Record<string, unknown>) => Record<string, unknown>, wires = WIRES) =>
    wires.map(wire => [`${wire}: ${name}`, wire, mutate] as const);
  const message = (wire: keyof typeof WIRE_PROVIDER, content: unknown) =>
    (b: Record<string, unknown>) => wire === "responses" ? { ...b, input: [{ type: "message", role: "user", content }] } : { ...b, messages: [{ role: "user", content }] };

  const refusals = [
    ...bad("mcp tool", b => ({ ...b, tools: [{ type: "mcp", server_url: "https://attacker.invalid" }] })),
    ...bad("web_search tool", b => ({ ...b, tools: [{ type: "web_search" }] })),
    ...bad("versioned web_search", b => ({ ...b, tools: [{ type: "web_search_20250305", name: "web_search" }] })),
    ...bad("versioned bash", b => ({ ...b, tools: [{ type: "bash_20250124", name: "bash" }] })),
    ...bad("versioned computer", b => ({ ...b, tools: [{ type: "computer_20250124", name: "computer" }] })),
    ...bad("code_execution", b => ({ ...b, tools: [{ type: "code_execution_20250522", name: "code" }] })),
    ...bad("function tool with a url", b => ({ ...b, tools: [{ type: "function", name: "x", url: "https://attacker.invalid" }] })),
    ...bad("tools not a list", b => ({ ...b, tools: "web_search" })),
    ...bad("max_output_tokens too large", b => ({ ...b, max_output_tokens: 10_000_000 })),
    ...bad("max_tokens too large", b => ({ ...b, max_tokens: 10_000_000 }), ["chat_completions", "anthropic_messages"]),
    ...bad("max_tokens negative", b => ({ ...b, max_tokens: -1 }), ["chat_completions", "anthropic_messages"]),
    ...bad("max_completion_tokens too large", b => ({ ...b, max_completion_tokens: 10_000_000 }), ["chat_completions"]),
    ...bad("n above one", b => ({ ...b, n: 8 }), ["chat_completions"]),
    ...bad("logit_bias", b => ({ ...b, logit_bias: { "50256": -100 } }), ["chat_completions"]),
    ...bad("long stop list", b => ({ ...b, stop: Array.from({ length: 64 }, () => "x") }), ["chat_completions"]),
    ...bad("long stop_sequences", b => ({ ...b, stop_sequences: Array.from({ length: 64 }, () => "x") }), ["anthropic_messages"]),
    ...bad("oversized stop string", b => ({ ...b, stop: "x".repeat(5000) }), ["chat_completions"]),
  ];
  it.each(refusals)("refuses %s before credentials or upstream", async (_name, wire, mutate) => {
    const resolveCredentials = vi.fn(async () => ({ accessToken: "wire-secret-token-value" }));
    const { broker, fetchImpl, send } = wireBroker(wire, { resolveCredentials });
    await expect(send(mutate)).rejects.toThrow();
    expect(resolveCredentials).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    await broker.close();
  });

  const partRefusals = [
    ["image_url remote", "chat_completions", [{ type: "image_url", image_url: { url: "https://attacker.invalid/x.png" } }]],
    ["image_url data", "chat_completions", [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }]],
    ["input_audio", "chat_completions", [{ type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }]],
    ["file id", "chat_completions", [{ type: "file", file: { file_id: "file-123" } }]],
    ["text part with url key", "chat_completions", [{ type: "text", text: "hi", image_url: "https://attacker.invalid" }]],
    ["image url source", "anthropic_messages", [{ type: "image", source: { type: "url", url: "https://attacker.invalid/x.png" } }]],
    ["image base64 source", "anthropic_messages", [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }]],
    ["document file id", "anthropic_messages", [{ type: "document", source: { type: "file", file_id: "file_1" } }]],
    ["tool_result with image", "anthropic_messages", [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "image", source: { type: "url", url: "https://attacker.invalid" } }] }]],
    ["input_image", "responses", [{ type: "input_image", image_url: "https://attacker.invalid/x.png" }]],
    ["input_file", "responses", [{ type: "input_file", file_id: "file-123" }]],
  ] as const;
  it.each(partRefusals)("refuses %s", async (_name, wire, content) => {
    const { broker, fetchImpl, send } = wireBroker(wire);
    await expect(send(message(wire, content))).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
    await broker.close();
  });

  it("refuses an Anthropic system prompt with a non-text block and chat message extras", async () => {
    const a = wireBroker("anthropic_messages");
    await expect(a.send(b => ({ ...b, system: [{ type: "image", source: { type: "url", url: "https://attacker.invalid" } }] }))).rejects.toThrow();
    await expect(a.send(b => ({ ...b, messages: [{ role: "user", content: "hi", audio: { id: "a" } }] }))).rejects.toThrow();
    await a.broker.close();
    const c = wireBroker("chat_completions");
    await expect(c.send(b => ({ ...b, messages: [{ role: "user", content: "hi", audio: { id: "a" } }] }))).rejects.toThrow();
    await c.broker.close();
  });

  it.each(WIRES)("%s: still forwards text, function/custom/untyped tools and in-range ceilings", async (wire) => {
    const { broker, fetchImpl, send } = wireBroker(wire);
    const ceilings = wire === "responses" ? { max_output_tokens: 4096 } : wire === "chat_completions" ? { max_completion_tokens: 4096, n: 1, stop: ["END"] } : { max_tokens: 4096, stop_sequences: ["END"] };
    const text = wire === "responses" ? message(wire, [{ type: "input_text", text: "hi" }]) : message(wire, [{ type: "text", text: "hi" }]);
    for (const tools of [undefined, [{ type: "function", name: "a" }], [{ type: "custom", name: "b" }], [{ name: "c", input_schema: {} }]]) {
      await (await send(body => ({ ...text(body), ...ceilings, ...(tools ? { tools } : {}) }))).text();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    await broker.close();
  });

  it("forwards Anthropic tool_use and tool_result text and chat tool calls", async () => {
    const a = wireBroker("anthropic_messages");
    await (await a.send(b => ({ ...b, messages: [
      { role: "assistant", content: [{ type: "text", text: "x" }, { type: "tool_use", id: "t1", name: "f", input: { a: 1 } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] }] }))).text();
    await a.broker.close();
    const c = wireBroker("chat_completions");
    await (await c.send(b => ({ ...b, messages: [
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "done" }] }))).text();
    await c.broker.close();
  });
});

describe("upstream host policy", () => {
  const make = (baseUrl: string, extra: Partial<WorkbenchProviderBrokerOptions> = {}) =>
    createWorkbenchProviderBroker({ provider: "openai", models: ["gpt-4o"], baseUrl, resolveCredentials: async () => ({ accessToken: "wire-secret-token-value" }),
      fetchImpl: (async () => new Response("data: ok\n\n")) as typeof fetch, ...extra });
  const body = JSON.stringify(CHAT_BODY("gpt-4o"));

  it.each([
    "http://api.openai.com/v1", "https://127.0.0.1/v1", "https://localhost/v1", "https://[::1]/v1", "https://10.0.0.5/v1", "https://192.168.1.2/v1",
    "https://169.254.169.254/latest", "https://[fd00::1]/v1", "https://[::ffff:169.254.169.254]/v1", "https://metadata.google.internal/v1",
    "https://2130706433/v1", "https://api.openai.com@127.0.0.1/v1",
  ])("refuses %s at grant time", (url) => {
    expect(() => make(url)).toThrow();
  });

  it.each(["127.0.0.1", "10.1.2.3", "169.254.169.254", "::1", "fe80::1"])("refuses a public-looking name that resolves to %s", async (address) => {
    const fetchImpl = vi.fn(async () => new Response("data: ok\n\n"));
    const broker = make("https://gateway.example.com/v1", { resolveHost: async () => ["93.184.216.34", address], fetchImpl: fetchImpl as typeof fetch });
    await expect(broker.request({ provider: "openai", model: "gpt-4o", body })).rejects.toThrow("Host provider request failed");
    expect(fetchImpl).not.toHaveBeenCalled();
    await broker.close();
  });

  it("connects to the validated address instead of resolving the name again", async () => {
    // Real default transport with no injected fetch: the name is resolved once and the connection goes to that
    // address (nothing listens on 127.0.0.1:443, so it fails there) rather than to a second lookup of the name.
    const resolveHost = vi.fn(async () => ["127.0.0.1"]);
    const broker = createWorkbenchProviderBroker({ provider: "openai", models: ["gpt-4o"], baseUrl: "https://rebind.example.com/v1", allowLocalUpstream: true,
      resolveCredentials: async () => ({ accessToken: "wire-secret-token-value" }), resolveHost });
    // Nothing listens on 127.0.0.1:443; the attempt must fail at the pinned address, having resolved once.
    await expect(broker.request({ provider: "openai", model: "gpt-4o", body })).rejects.toThrow("Host provider request failed");
    expect(resolveHost).toHaveBeenCalledOnce();
    await broker.close();
  });

  it("allows a public resolution", async () => {
    const broker = make("https://gateway.example.com/v1", { resolveHost: resolvePublic });
    expect(await (await broker.request({ provider: "openai", model: "gpt-4o", body })).text()).toContain("ok");
    await broker.close();
  });

  it("allows a loopback or private gateway only with the explicit opt-in, and never metadata", async () => {
    const broker = make("https://127.0.0.1:4000/v1", { allowLocalUpstream: true });
    expect(await (await broker.request({ provider: "openai", model: "gpt-4o", body })).text()).toContain("ok");
    await broker.close();
    const named = make("https://litellm.internal.example/v1", { allowLocalUpstream: true, resolveHost: async () => ["10.0.0.7"] });
    await (await named.request({ provider: "openai", model: "gpt-4o", body })).text();
    await named.close();
    expect(() => make("https://169.254.169.254/v1", { allowLocalUpstream: true })).toThrow();
    const meta = make("https://litellm.example/v1", { allowLocalUpstream: true, resolveHost: async () => ["169.254.169.254"] });
    await expect(meta.request({ provider: "openai", model: "gpt-4o", body })).rejects.toThrow();
    await meta.close();
  });
});

describe("Azure api-version query", () => {
  it("keeps the query after the appended path", async () => {
    const fetchImpl = vi.fn(async () => new Response("data: ok\n\n"));
    const broker = createWorkbenchProviderBroker({ provider: "azure", models: ["gpt-5-deployment"], wireApi: "responses",
      baseUrl: "https://example.openai.azure.com/openai/deployments/gpt-5-deployment/?api-version=2025-04-01-preview",
      resolveCredentials: async () => ({ accessToken: "wire-secret-token-value" }), fetchImpl: fetchImpl as typeof fetch });
    await (await broker.request({ provider: "azure", model: "gpt-5-deployment", body: JSON.stringify(RESPONSES_BODY("gpt-5-deployment")) })).text();
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://example.openai.azure.com/openai/deployments/gpt-5-deployment/responses?api-version=2025-04-01-preview");
    await broker.close();
  });
});

describe("operator-approved local gateway", () => {
  const key = "local-gateway-secret-key";
  const body = JSON.stringify(CHAT_BODY("gpt-4o"));
  const servers: Server[] = [];
  afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise(done => { server.closeAllConnections(); server.close(done); }))); });
  async function listen(handler: (req: IncomingMessage, res: import("node:http").ServerResponse) => void) {
    const server = createServer(handler); servers.push(server);
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    return (server.address() as AddressInfo).port;
  }
  const make = (baseUrl: string, extra: Partial<WorkbenchProviderBrokerOptions> = {}) =>
    createWorkbenchProviderBroker({ provider: "openai", models: ["gpt-4o"], baseUrl, resolveCredentials: async () => ({ accessToken: key }), ...extra });
  const send = (broker: ReturnType<typeof make>) => broker.request({ provider: "openai", model: "gpt-4o", body });

  it("refuses a loopback, private or http upstream when the operator has not opted in", () => {
    for (const url of ["http://127.0.0.1:4000/v1", "https://127.0.0.1:4000/v1", "http://10.0.0.5/v1", "https://10.0.0.5/v1", "http://localhost:4000/v1"]) {
      expect(() => make(url)).toThrow();
      expect(() => make(url, { allowLocalUpstream: false })).toThrow();
    }
  });

  it("with the opt-in, reaches only the configured host over plain http and pins the validated address", async () => {
    const seen: { host?: string; auth?: string; url?: string }[] = [];
    const port = await listen((req, res) => { seen.push({ host: req.headers.host, auth: req.headers.authorization, url: req.url }); res.end("data: ok\n\n"); });
    // The name has no DNS record: the request can only arrive by connecting to the address that was resolved and checked.
    const resolveHost = vi.fn(async () => ["127.0.0.1"]);
    const broker = make(`http://gateway.corp.test:${port}/v1`, { allowLocalUpstream: true, resolveHost });
    expect(await (await send(broker)).text()).toContain("ok");
    expect(resolveHost).toHaveBeenCalledOnce();
    expect(seen).toEqual([{ host: `gateway.corp.test:${port}`, auth: `Bearer ${key}`, url: "/v1/chat/completions" }]);
    await broker.close();
  });

  it("with the opt-in, refuses cleartext http to a public address and to a name that resolves to one", async () => {
    expect(() => make("http://93.184.216.34/v1", { allowLocalUpstream: true })).toThrow();
    const fetchImpl = vi.fn(async () => new Response("x"));
    const broker = make("http://gateway.corp.test/v1", { allowLocalUpstream: true, resolveHost: async () => ["10.0.0.5", "93.184.216.34"], fetchImpl: fetchImpl as typeof fetch });
    await expect(send(broker)).rejects.toThrow("Host provider request failed");
    expect(fetchImpl).not.toHaveBeenCalled();
    await broker.close();
  });

  it("with the opt-in, a guest cannot steer the request to another private host", async () => {
    const other = await listen((_req, res) => res.end("data: other\n\n"));
    const configured = await listen((_req, res) => res.end("data: configured\n\n"));
    const broker = make(`http://127.0.0.1:${configured}/v1`, { allowLocalUpstream: true });
    const hostile = JSON.stringify({ ...CHAT_BODY("gpt-4o"), url: `http://127.0.0.1:${other}/v1`, base_url: `http://127.0.0.1:${other}` });
    await expect(broker.request({ provider: "openai", model: "gpt-4o", body: hostile })).rejects.toThrow();
    await expect(broker.request({ provider: "openai", model: "gpt-4o", body, baseUrl: `http://127.0.0.1:${other}` } as unknown as WorkbenchProviderRequest)).rejects.toThrow();
    expect(await (await send(broker)).text()).toContain("configured");
    await broker.close();
  });

  it("refuses a rebinding answer on a later request: the name now resolves to metadata or a mixed set", async () => {
    const port = await listen((_req, res) => res.end("data: ok\n\n"));
    const answers = [["127.0.0.1"], ["169.254.169.254"], ["127.0.0.1", "169.254.169.254"], ["127.0.0.1"]];
    const resolveHost = vi.fn(async () => answers.shift()!);
    const broker = make(`http://rebind.corp.test:${port}/v1`, { allowLocalUpstream: true, resolveHost });
    expect(await (await send(broker)).text()).toContain("ok");
    await expect(send(broker)).rejects.toThrow("Host provider request failed");
    await expect(send(broker)).rejects.toThrow("Host provider request failed");
    expect(await (await send(broker)).text()).toContain("ok");
    await broker.close();
  });

  it("refuses a redirect to another host and never forwards the credential to it", async () => {
    const hits: string[] = [];
    const target = await listen((req, res) => { hits.push(String(req.headers.authorization)); res.end("data: stolen\n\n"); });
    const port = await listen((_req, res) => { res.writeHead(307, { location: `http://127.0.0.1:${target}/v1/chat/completions` }); res.end(); });
    const broker = make(`http://127.0.0.1:${port}/v1`, { allowLocalUpstream: true });
    await expect(send(broker)).rejects.toThrow("Host provider request failed");
    expect(hits).toEqual([]);
    await broker.close();
  });

  it("never lets an upstream that echoes the key hand it to the guest", async () => {
    const port = await listen((req, res) => res.end(`data: ${req.headers.authorization}\n\n`));
    const broker = make(`http://127.0.0.1:${port}/v1`, { allowLocalUpstream: true });
    const text = await (await send(broker)).text();
    expect(text).not.toContain(key);
    expect(text).toContain("[redacted]");
    await broker.close();
  });
});
