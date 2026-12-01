import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createWorkbenchProviderBroker,
  WORKBENCH_BROKER_PROVIDERS,
  WORKBENCH_CREDENTIAL_PLACEHOLDER,
  type WorkbenchBrokerProvider,
  type WorkbenchProviderBrokerOptions,
  type WorkbenchProviderRequest,
} from "./workbench-provider-broker.js";
import { writeFileSync, mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CODEX_API_ENDPOINT } from "./llm-api/provider-config.js";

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
  opencode: {
    model: "big-pickle", baseUrl: "https://opencode.ai/zen/v1", wireApi: "chat_completions", body: CHAT_BODY,
    expectedUrl: "https://opencode.ai/zen/v1/chat/completions", authHeader: "authorization", authPrefix: "Bearer ",
  },
};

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
  afterEach(() => {
    for (const spy of Object.values(logSpies)) spy.mockClear();
  });
  afterAll(() => {
    for (const spy of Object.values(logSpies)) spy.mockRestore();
  });

  it.each([...WORKBENCH_BROKER_PROVIDERS])("%s: guest env/files/logs never see the key while the stub upstream still succeeds", async (provider) => {
    const entry = PROVIDER_SECRET_FIXTURES[provider];
    const secret = `fixture-secret-${provider}-never-in-guest`;
    const guestRoot = mkdtempSync(join(tmpdir(), "0-workbench-guest-"));
    const guestEnv: NodeJS.ProcessEnv = {
      ZERO_WORKBENCH_PROVIDER: provider,
      ZERO_WORKBENCH_PROVIDER_MODEL: entry.model,
      ZERO_PROVIDER: provider,
      OPENAI_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      ANTHROPIC_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      AZURE_OPENAI_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      OPENROUTER_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      DEEPSEEK_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      Z_AI_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      KIMI_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      QWEN_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      XAI_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      TOGETHER_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      OPENCODE_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      ZERO_CHATGPT_ACCESS_TOKEN: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      HOME: guestRoot,
    };
    writeFileSync(join(guestRoot, "notes.txt"), `placeholder=${WORKBENCH_CREDENTIAL_PLACEHOLDER}\n`);
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(entry.expectedUrl);
      const expectedAuth = `${entry.authPrefix ?? ""}${secret}`;
      expect(new Headers(init?.headers).get(entry.authHeader)).toBe(expectedAuth);
      expect(String(init?.body)).not.toContain(secret);
      // Upstream echoes the full secret so redaction and guest isolation are exercised.
      return new Response(`data: ${JSON.stringify({ ok: true, leaked: secret })}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const broker = createWorkbenchProviderBroker({
      provider, models: [entry.model], baseUrl: entry.baseUrl, wireApi: entry.wireApi,
      resolveCredentials: async () => ({ accessToken: secret, accountId: entry.accountId }),
      fetchImpl: fetchImpl as typeof fetch,
    });
    try {
      expect(JSON.stringify(broker.grant)).not.toContain(secret);
      expect(JSON.stringify(guestEnv)).not.toContain(secret);
      for (const name of readdirSync(guestRoot)) {
        expect(readFileSync(join(guestRoot, name), "utf8")).not.toContain(secret);
      }
      const response = await broker.request({
        provider, model: entry.model, body: JSON.stringify(entry.body(entry.model)),
      });
      const text = await response.text();
      expect(text).toContain('"ok":true');
      expect(text).toContain("[redacted]");
      expect(text).not.toContain(secret);
      expect(fetchImpl).toHaveBeenCalledOnce();
      const logged = Object.values(logSpies).flatMap(spy => spy.mock.calls).map(args => args.map(String).join(" ")).join("\n");
      expect(logged).not.toContain(secret);
    } finally {
      await broker.close();
      rmSync(guestRoot, { recursive: true, force: true });
    }
  });
});
