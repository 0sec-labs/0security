import { describe, expect, it, vi } from "vitest";
import { createWorkbenchProviderBroker, WORKBENCH_CREDENTIAL_PLACEHOLDER, type WorkbenchBrokerProvider, type WorkbenchProviderBrokerOptions, type WorkbenchProviderRequest } from "./workbench-provider-broker.js";
import { writeFileSync, mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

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

describe("brokered credentials stay outside the sandboxed process", () => {
  const cases: Array<{
    provider: WorkbenchBrokerProvider;
    model: string;
    baseUrl: string;
    wireApi: "responses" | "chat_completions" | "anthropic_messages";
    secret: string;
    body: Record<string, unknown>;
    expectedUrl: string;
    authHeader: string;
    authValue: string;
  }> = [
    {
      provider: "openai", model: "gpt-4o", baseUrl: "https://api.openai.com/v1", wireApi: "chat_completions",
      secret: "sk-openai-fixture-never-in-guest",
      body: { model: "gpt-4o", messages: [{ role: "user", content: "hi" }], stream: true },
      expectedUrl: "https://api.openai.com/v1/chat/completions", authHeader: "authorization", authValue: "Bearer sk-openai-fixture-never-in-guest",
    },
    {
      provider: "anthropic", model: "claude-sonnet-5-5", baseUrl: "https://api.anthropic.com", wireApi: "anthropic_messages",
      secret: "sk-ant-fixture-never-in-guest",
      body: { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hi" }], max_tokens: 32, stream: true },
      expectedUrl: "https://api.anthropic.com/v1/messages", authHeader: "x-api-key", authValue: "sk-ant-fixture-never-in-guest",
    },
    {
      provider: "azure", model: "gpt-5-deployment", baseUrl: "https://example.openai.azure.com/openai/v1", wireApi: "responses",
      secret: "az-fixture-never-in-guest",
      body: { model: "gpt-5-deployment", instructions: "fixture", input: [], store: false, stream: true },
      expectedUrl: "https://example.openai.azure.com/openai/v1/responses", authHeader: "api-key", authValue: "az-fixture-never-in-guest",
    },
    {
      provider: "openrouter", model: "anthropic/claude-sonnet-5.5", baseUrl: "https://openrouter.ai/api/v1", wireApi: "chat_completions",
      secret: "sk-or-fixture-never-in-guest",
      body: { model: "anthropic/claude-sonnet-5.5", messages: [{ role: "user", content: "hi" }], stream: true },
      expectedUrl: "https://openrouter.ai/api/v1/chat/completions", authHeader: "authorization", authValue: "Bearer sk-or-fixture-never-in-guest",
    },
  ];

  it.each(cases)("$provider: guest env/files never see the key while the stub upstream still succeeds", async (entry) => {
    const guestRoot = mkdtempSync(join(tmpdir(), "0-workbench-guest-"));
    const guestEnv: NodeJS.ProcessEnv = {
      ZERO_WORKBENCH_PROVIDER: entry.provider,
      ZERO_WORKBENCH_PROVIDER_MODEL: entry.model,
      ZERO_PROVIDER: entry.provider,
      // Guest may hold only the placeholder; ambient lookalikes must not become wire credentials.
      OPENAI_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      ANTHROPIC_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      AZURE_OPENAI_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      OPENROUTER_API_KEY: WORKBENCH_CREDENTIAL_PLACEHOLDER,
      HOME: guestRoot,
    };
    writeFileSync(join(guestRoot, "notes.txt"), `placeholder=${WORKBENCH_CREDENTIAL_PLACEHOLDER}\n`);
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(entry.expectedUrl);
      expect(new Headers(init?.headers).get(entry.authHeader)).toBe(entry.authValue);
      expect(String(init?.body)).not.toContain(entry.secret);
      return new Response(`data: ${JSON.stringify({ ok: true, echo: entry.secret.slice(0, 4) })}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const broker = createWorkbenchProviderBroker({
      provider: entry.provider, models: [entry.model], baseUrl: entry.baseUrl, wireApi: entry.wireApi,
      resolveCredentials: async () => ({ accessToken: entry.secret }), fetchImpl: fetchImpl as typeof fetch,
    });
    try {
      expect(JSON.stringify(broker.grant)).not.toContain(entry.secret);
      expect(JSON.stringify(guestEnv)).not.toContain(entry.secret);
      for (const name of readdirSync(guestRoot)) {
        expect(readFileSync(join(guestRoot, name), "utf8")).not.toContain(entry.secret);
      }
      const response = await broker.request({
        provider: entry.provider, model: entry.model, body: JSON.stringify(entry.body),
      });
      const text = await response.text();
      expect(text).toContain('"ok":true');
      expect(text).not.toContain(entry.secret);
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally {
      await broker.close();
      rmSync(guestRoot, { recursive: true, force: true });
    }
  });
});
