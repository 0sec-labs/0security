import { afterEach, describe, expect, it, vi } from "vitest";
import { PiAiRuntime } from "./runtime.js";
import { chatFixture, responsesFixture } from "./chat-fixtures.js";
import { DEFAULT_ANTHROPIC_MODEL, DEFAULT_OPENAI_MODEL } from "../providers/provider-config.js";

const messages = [{ role: "user" as const, content: [{ type: "text" as const, text: "fixture" }] }];
const completion = (content: string, init?: RequestInit) => chatFixture(init, { content, usage: { prompt_tokens: 1, completion_tokens: 1 } });
const environment = () => ({ "ZERO_FORCE_PROVIDER": "", "ZERO_SELECTED_PROVIDER": "", "ZERO_SUPPRESS_PROVIDER_STARTUP_LOG": "1", "ZERO_LLM_FALLBACK": "" });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("isolated child runtimes", () => {
  it("requires a usable Azure Entra route before approving an automatic child model", async () => {
    const parent = (endpoint: string) => new PiAiRuntime({
      type: "api", provider: "openai", model: "gpt-4o-mini", timeout: 1000, autoRoute: true,
      env: { ...environment(), OPENAI_API_KEY: "fixture-openai-key", AZURE_OPENAI_AUTH: "entra",
        AZURE_OPENAI_BASE_URL: endpoint },
    }, { sealedEnv: true });
    const selection = { model: "DeepSeek-V4-Pro" };
    await expect(parent("https://gateway.example.test/v1").forkForSubagent(1000, selection)).rejects.toThrow(/is not reachable/);
    const child = await parent("https://fixture.openai.azure.com/openai/v1").forkForSubagent(1000, selection);
    expect(child.resolvedProvider()).toBe("azure");
    expect(child.getConfigurationDiagnostics().valid).toBe(true);
  });

  it("restores the configured wire for a worker that changes models", async () => {
    const parent = new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-6-luna", timeout: 1000, agentModels: { review: "gpt-4o-mini" },
      env: { ...environment(), OPENAI_API_KEY: "fixture-key", OPENAI_BASE_URL: "https://selection.fixture/v1", OPENAI_WIRE_API: "chat_completions" } });
    const binding = JSON.parse(JSON.stringify(parent.exportPrivateWorkerBinding()));
    const restored = PiAiRuntime.fromPrivateWorkerBinding(binding);
    expect(restored.resolvedWireApi()).toBe("responses");
    const [direct, worker] = await Promise.all([
      parent.forkForSubagent(1000, { model: "gpt-4o-mini" }),
      restored.forkForSubagent(1000, { model: "gpt-4o-mini" }),
    ]);
    expect(direct.resolvedWireApi()).toBe("chat_completions");
    expect(worker.resolvedWireApi()).toBe(direct.resolvedWireApi());
    expect(worker.connectionIdentity()).toBe(direct.connectionIdentity());
  });

  it("inherits each parent's resolved route and credentials despite caller and ambient mutation", async () => {
    const azureEnv = { ...environment(), AZURE_OPENAI_API_KEY: "azure-original", AZURE_OPENAI_BASE_URL: "https://azure.fixture/openai/v1", AZURE_OPENAI_WIRE_API: "chat_completions" };
    const openaiEnv = { ...environment(), OPENAI_API_KEY: "openai-original", OPENAI_BASE_URL: "https://openai.fixture/v1" };
    const azure = new PiAiRuntime({ type: "api", provider: "azure", model: "azure-model", timeout: 1000, env: azureEnv });
    const openai = new PiAiRuntime({ type: "api", provider: "openai", model: "openai-model", timeout: 1000, env: openaiEnv });
    azureEnv.AZURE_OPENAI_API_KEY = "changed";
    openaiEnv.OPENAI_BASE_URL = "https://unexpected.fixture";
    vi.stubEnv("ZERO_FORCE_PROVIDER", "deepseek");
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body));
      if (url === "https://azure.fixture/openai/v1/chat/completions" && headers.get("api-key") === "azure-original" && body.model === "azure-model") return completion("azure accepted", init);
      if (url === "https://openai.fixture/v1/chat/completions" && headers.get("authorization") === "Bearer openai-original" && body.model === "openai-model") return completion("openai accepted", init);
      return Response.json({ error: "wrong account or route" }, { status: 401 });
    });
    const children = await Promise.all([azure.forkForSubagent(1000), openai.forkForSubagent(1000)]);
    const results = await Promise.all(children.map(child => child.executeNative("system", messages, [])));
    expect(results.map(result => result.content)).toEqual([[{ type: "text", text: "azure accepted" }], [{ type: "text", text: "openai accepted" }]]);
  });

  it("keeps the captured output limit in a restored worker and its child", async () => {
    const parent = new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-6-luna", timeout: 1000,
      env: { ...environment(), OPENAI_API_KEY: "fixture-key", ZERO_MAX_COMPLETION_TOKENS: "128" } });
    const binding = parent.exportPrivateWorkerBinding();
    vi.stubEnv("ZERO_MAX_COMPLETION_TOKENS", "1024");
    const restored = PiAiRuntime.fromPrivateWorkerBinding(binding);
    expect(restored.outputTokenLimit).toBe(128);
    expect((await restored.forkForSubagent(1000)).outputTokenLimit).toBe(128);

    delete binding.env.ZERO_MAX_COMPLETION_TOKENS;
    const older = PiAiRuntime.fromPrivateWorkerBinding(binding);
    expect((await older.forkForSubagent(1000)).outputTokenLimit).toBe(older.outputTokenLimit);
    expect(older.outputTokenLimit).not.toBe(1024);
    parent.applyPrivateWorkerBinding(binding);
    expect(parent.outputTokenLimit).toBe(128);
    binding.env.ZERO_MAX_COMPLETION_TOKENS = "1024";
    expect(() => parent.applyPrivateWorkerBinding(binding)).toThrow(/checkpoint does not match/);
    expect(parent.outputTokenLimit).toBe(128);
    parent.applyPrivateWorkerBinding(binding, { replaceSelection: true });
    expect(parent.outputTokenLimit).toBe(1024);
  });

  it("preserves the conversation on restore and only changes it on selection replacement", () => {
    const config = { type: "api", provider: "openai", model: "gpt-6-luna", timeout: 1000,
      env: { ...environment(), OPENAI_API_KEY: "fixture-key" } } as const;
    const parent = new PiAiRuntime(config);
    const original = parent.exportPrivateWorkerBinding();
    const replacement = new PiAiRuntime(config).exportPrivateWorkerBinding();
    const restored = PiAiRuntime.fromPrivateWorkerBinding(original);

    expect(restored.exportPrivateWorkerBinding().opencodeConversationId).toBe(original.opencodeConversationId);
    expect(() => restored.applyPrivateWorkerBinding(replacement)).toThrow(/checkpoint does not match/);
    expect(restored.exportPrivateWorkerBinding().opencodeConversationId).toBe(original.opencodeConversationId);
    restored.applyPrivateWorkerBinding(replacement, { replaceSelection: true });
    expect(restored.exportPrivateWorkerBinding().opencodeConversationId).toBe(replacement.opencodeConversationId);
  });

  it.each(["ZERO_REQUIRE_REQUEST_ADMISSION", "ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] as const)(
    "preserves %s while adopting a private worker checkpoint", key => {
      const parent = new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-6-luna", timeout: 1000,
        env: { ...environment(), OPENAI_API_KEY: "fixture-key", [key]: "1" } });
      const binding = parent.exportPrivateWorkerBinding();
      binding.env[key] = "0";
      expect(() => parent.applyPrivateWorkerBinding(binding)).toThrow(/checkpoint does not match/);
      delete binding.env[key];
      parent.applyPrivateWorkerBinding(binding);
      expect(parent.exportPrivateWorkerBinding().env[key]).toBe("1");
    },
  );

  it("keeps the configured wire when a host adopts an older checkpoint", async () => {
    const parent = new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-6-luna", timeout: 1000, agentModels: { review: "gpt-4o-mini" },
      env: { ...environment(), OPENAI_API_KEY: "fixture-key", OPENAI_BASE_URL: "https://selection.fixture/v1", OPENAI_WIRE_API: "chat_completions" } });
    const binding = parent.exportPrivateWorkerBinding();
    expect(() => parent.applyPrivateWorkerBinding({ ...binding, connectionWireApi: "responses" })).toThrow(/checkpoint does not match/);
    delete binding.connectionWireApi;
    parent.applyPrivateWorkerBinding(binding);
    expect(parent.resolvedWireApi()).toBe("responses");
    expect((await parent.forkForSubagent(1000, { model: "gpt-4o-mini" })).resolvedWireApi()).toBe("chat_completions");
  });

  it("keeps child failures on the parent account while preserving the root's configured fallback", async () => {
    vi.stubEnv("ZERO_LLM_429_MAX_RETRIES", "0");
    const parent = new PiAiRuntime({ type: "api", provider: "openai", model: "primary", timeout: 1000, env: { ...environment(), OPENAI_API_KEY: "primary-key", OPENAI_BASE_URL: "https://primary.fixture/v1", "ZERO_LLM_FALLBACK": "deepseek:secondary", DEEPSEEK_API_KEY: "secondary-key", DEEPSEEK_BASE_URL: "https://secondary.fixture/v1" } });
    const [first, second] = await Promise.all([parent.forkForSubagent(1000), parent.forkForSubagent(1000)]);
    vi.stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return body.model === "primary" ? new Response("quota", { status: 429 }) : completion("fallback accepted", init);
    });
    expect(await first!.execute("fixture")).toMatchObject({ exitCode: 1 });
    expect(first!.resolvedModel()).toBe("primary");
    expect(second!.resolvedModel()).toBe("primary");
    expect(parent.resolvedModel()).toBe("primary");
    expect(await parent.execute("fixture")).toMatchObject({ exitCode: 0, output: "fallback accepted" });
    expect(parent.resolvedModel()).toBe("secondary");
  });

  it("applies approved overrides before role routing, inherits unmapped roles, and forces single-model descendants", async () => {
    const config = { type: "api" as const, provider: "openai" as const, model: "parent", agentModels: { review: "review-model", work: "work-model" }, timeout: 1000, env: { ...environment(), OPENAI_API_KEY: "same-account", OPENAI_BASE_URL: "https://selection.fixture/v1", OPENAI_WIRE_API: "chat_completions" } };
    const parent = new PiAiRuntime(config);
    const forced = new PiAiRuntime({ ...config, singleModel: true });
    vi.stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return completion(`executed ${body.model}`, init);
    });
    const selected = await parent.forkForSubagent(1000, { role: "review", model: "work-model" });
    const forcedChild = await forced.forkForSubagent(1000, { role: "review", model: "unapproved" });
    const children = [
      selected,
      await parent.forkForSubagent(1000, { role: "unknown" }),
      await parent.forkForSubagent(1000, { role: "toString" }),
      forcedChild,
      await selected.forkForSubagent(1000, { role: "review" }),
      await forcedChild.forkForSubagent(1000, { role: "work" }),
    ];
    const results = await Promise.all(children.map(child => child.executeNative("system", messages, [])));
    expect(results.map(result => result.content)).toEqual([
      [{ type: "text", text: "executed work-model" }],
      [{ type: "text", text: "executed parent" }],
      [{ type: "text", text: "executed parent" }],
      [{ type: "text", text: "executed parent" }],
      [{ type: "text", text: "executed review-model" }],
      [{ type: "text", text: "executed parent" }],
    ]);
  });

  it("reselects the child wire without changing the pinned provider or the parent's model", async () => {
    const parent = new PiAiRuntime({
      type: "api", provider: "azure", model: "gpt-5.6-sol", timeout: 1000,
      agentModels: { review: "azure-chat" },
      env: { ...environment(), AZURE_OPENAI_API_KEY: "azure-account", AZURE_OPENAI_BASE_URL: "https://azure.fixture/openai/v1", AZURE_OPENAI_WIRE_API: "chat_completions", OPENAI_API_KEY: "unrelated-account" },
    });
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (new Headers(init?.headers).get("api-key") !== "azure-account") return new Response(null, { status: 401 });
      const body = JSON.parse(String(init?.body));
      if (url === "https://azure.fixture/openai/v1/chat/completions" && body.model === "azure-chat") return completion("child chat accepted", init);
      if (url === "https://azure.fixture/openai/v1/responses" && body.model === "gpt-5.6-sol") {
        return responsesFixture("parent responses accepted");
      }
      return new Response(null, { status: 400 });
    });
    const child = await parent.forkForSubagent(1000, { role: "review" });
    expect(await child.executeNative("system", messages, [])).toMatchObject({ content: [{ type: "text", text: "child chat accepted" }] });
    expect(await parent.executeNative("system", messages, [])).toMatchObject({ content: [{ type: "text", text: "parent responses accepted" }] });
  });

  it("auto-routes an accessible model, refuses an unreachable one, and keeps fixed pins and singleModel unchanged", async () => {
    // Two providers configured (openai primary + anthropic). No Z_AI_API_KEY,
    // so any glm model is unreachable.
    const env = { ...environment(), OPENAI_API_KEY: "openai-key", OPENAI_BASE_URL: "https://openai.fixture/v1", ANTHROPIC_API_KEY: "anthropic-key" };
    const base = { type: "api" as const, provider: "openai" as const, model: "parent", timeout: 1000, env };

    // "auto" role: the orchestrator's selection.model is accepted because its
    // provider (anthropic) has creds. "auto" never becomes a real model id.
    const auto = new PiAiRuntime({ ...base, agentModels: { review: "auto" } });
    const accessible = auto.accessibleModels();
    expect(accessible).toContain("parent");
    expect(accessible).toContain(DEFAULT_OPENAI_MODEL);
    expect(accessible).toContain(DEFAULT_ANTHROPIC_MODEL);
    expect(accessible).not.toContain("glm-5.3");

    const autoChild = await auto.forkForSubagent(1000, { role: "review", model: "claude-sonnet-4-6" });
    expect(autoChild.resolvedModel()).toBe("claude-sonnet-4-6");

    // Under auto, an unreachable model (no Z_AI_API_KEY) is still refused.
    await expect(auto.forkForSubagent(1000, { role: "review", model: "glm-5.3" })).rejects.toThrow("not reachable");

    // autoRoute flag auto-routes any UNMAPPED role the same way.
    const global = new PiAiRuntime({ ...base, autoRoute: true });
    expect((await global.forkForSubagent(1000, { role: "anything", model: "claude-sonnet-4-6" })).resolvedModel()).toBe("claude-sonnet-4-6");

    // Non-auto role: an accessible-but-unpinned model is refused exactly as before.
    const pinned = new PiAiRuntime({ ...base, agentModels: { review: "gpt-4o" } });
    await expect(pinned.forkForSubagent(1000, { role: "review", model: "claude-sonnet-4-6" })).rejects.toThrow("not operator-approved");

    // singleModel still forces the parent model even when the role is auto.
    const forced = new PiAiRuntime({ ...base, singleModel: true, agentModels: { review: "auto" } });
    expect((await forced.forkForSubagent(1000, { role: "review", model: "claude-sonnet-4-6" })).resolvedModel()).toBe("parent");
  });

  it("cannot extend the parent request timeout", async () => {
    vi.useFakeTimers();
    const parent = new PiAiRuntime({ type: "api", provider: "openai", model: "fixture", timeout: 25, env: { ...environment(), OPENAI_API_KEY: "fixture", OPENAI_BASE_URL: "https://timeout.fixture/v1" } });
    const child = await parent.forkForSubagent(60_000);
    vi.stubGlobal("fetch", (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    const pending = child.execute("fixture");
    await vi.advanceTimersByTimeAsync(26);
    expect(await pending).toMatchObject({ exitCode: 1, timedOut: true });
  });
});

describe("prefixed child models normalize to the provider that serves them", () => {
  const openRouterWire = (model: string) => ({ url: "https://openrouter.ai/api/v1/chat/completions", model });

  it("reroutes a cross-provider prefixed role pin to its natural provider and strips the prefix", async () => {
    // Scan role-loop construction (agentic-scanner roleRuntime): a root
    // runtime resolved on provider A forks per role with agentModels pins;
    // a pin carrying another provider's routing prefix must dispatch to THAT
    // provider with the bare catalog id, not verbatim to the parent's endpoint.
    const parent = new PiAiRuntime({
      type: "api", provider: "openai", model: "parent", timeout: 1000,
      agentModels: { review: "openrouter/z-ai/glm-5.3-flash", report: "openrouter/z-ai/glm-5.3-flash" },
      env: { ...environment(), OPENAI_API_KEY: "openai-key", OPENAI_BASE_URL: "https://openai.fixture/v1", OPENROUTER_API_KEY: "or-key", ZERO_MAX_COMPLETION_TOKENS: "128" },
    });
    const restored = PiAiRuntime.fromPrivateWorkerBinding(parent.exportPrivateWorkerBinding());
    vi.stubEnv("ZERO_MAX_COMPLETION_TOKENS", "2048");
    vi.stubEnv("OPENROUTER_API_KEY", "ambient-or-key");
    const seen: Array<{ url: string; model: string }> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.max_completion_tokens ?? body.max_tokens).toBe(128);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer or-key");
      seen.push({ url: String(input), model: body.model });
      return completion("rerouted accepted", init);
    });
    for (const [runtime, role] of [[parent, "review"], [restored, "report"]] as const) {
      const child = await runtime.forkForSubagent(1000, { role });
      expect(await child.executeNative("system", messages, [])).toMatchObject({ content: [{ type: "text", text: "rerouted accepted" }] });
      expect(child.resolvedProvider()).toBe("openrouter");
      expect(child.resolvedModel()).toBe("z-ai/glm-5.3-flash");
    }
    expect(seen).toEqual([openRouterWire("z-ai/glm-5.3-flash"), openRouterWire("z-ai/glm-5.3-flash")]);
    // The parent's own route is untouched by the children's reroute.
    expect(parent.resolvedProvider()).toBe("openai");
    expect(parent.resolvedModel()).toBe("parent");
  });

  it("keeps the bare catalog id when an openrouter parent forks with a prefixed model", async () => {
    const parent = new PiAiRuntime({
      type: "api", provider: "openrouter", model: "z-ai/glm-5.3-flash", timeout: 1000,
      env: { ...environment(), OPENROUTER_API_KEY: "or-key" },
    });
    const child = await parent.forkForSubagent(1000, { model: "openrouter/z-ai/glm-5.3-flash" });
    expect(child.resolvedProvider()).toBe("openrouter");
    expect(child.resolvedModel()).toBe("z-ai/glm-5.3-flash");
    const seen: Array<{ url: string; model: string }> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), model: JSON.parse(String(init?.body)).model });
      return completion("bare accepted", init);
    });
    expect(await child.executeNative("system", messages, [])).toMatchObject({ content: [{ type: "text", text: "bare accepted" }] });
    expect(seen).toEqual([openRouterWire("z-ai/glm-5.3-flash")]);
  });

  it("strips the routing prefix on an openrouter failover entry", async () => {
    vi.stubEnv("ZERO_LLM_429_MAX_RETRIES", "0");
    const parent = new PiAiRuntime({
      type: "api", provider: "openai", model: "primary", timeout: 1000,
      env: { ...environment(), OPENAI_API_KEY: "primary-key", OPENAI_BASE_URL: "https://primary.fixture/v1", "ZERO_LLM_FALLBACK": "openrouter:openrouter/z-ai/glm-5.3-flash", OPENROUTER_API_KEY: "or-key" },
    });
    const seen: Array<{ url: string; model: string }> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, model: JSON.parse(String(init?.body)).model });
      return url.startsWith("https://primary.fixture/") ? new Response("quota", { status: 429 }) : completion("fallback accepted", init);
    });
    expect(await parent.execute("fixture")).toMatchObject({ exitCode: 0, output: "fallback accepted" });
    expect(seen[1]).toEqual(openRouterWire("z-ai/glm-5.3-flash"));
    expect(parent.resolvedModel()).toBe("z-ai/glm-5.3-flash");
  });
});
