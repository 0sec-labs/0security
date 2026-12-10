import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PiAiRuntime } from "./runtime.js";
import { chatFixture, responsesFixture } from "./chat-fixtures.js";
import { createWorkbenchProviderBroker } from "../workbench-provider-broker.js";

const environment = () => ({ "ZERO_FORCE_PROVIDER": "", "ZERO_SELECTED_PROVIDER": "", "ZERO_SUPPRESS_PROVIDER_STARTUP_LOG": "1", "ZERO_LLM_FALLBACK": "" });

const messages = [{ role: "user" as const, content: [{ type: "text" as const, text: "fixture" }] }];
type Seen = { url: string; authorization: string | null; body: { model: string } };
/** Answers chat completions and Responses requests, recording what actually reached the provider. */
function recordWire(): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, authorization: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
    return url.endsWith("/responses") ? responsesFixture("ok") : chatFixture(init, { content: "ok", usage: { prompt_tokens: 1, completion_tokens: 1 } });
  });
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("keeps a restored worker sealed across reconnect and reconfiguration", async () => {
  const primary = new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-4o-mini", timeout: 1000, env: {
    ...environment(), OPENAI_API_KEY: "fixture-captured-key", OPENAI_BASE_URL: "https://captured.fixture/v1", OPENAI_WIRE_API: "chat_completions",
  } });
  const worker = PiAiRuntime.fromPrivateWorkerBinding(primary.exportPrivateWorkerBinding());
  const identity = worker.connectionIdentity();
  vi.stubEnv("OPENAI_API_KEY", "fixture-ambient-key");
  vi.stubEnv("OPENAI_BASE_URL", "https://ambient.fixture/v1");
  expect(() => worker.refreshConnection({})).toThrow(/no configured credentials/);
  expect(() => worker.reconfigure({ provider: "openai", env: {} })).toThrow(/no configured credentials/);
  expect(worker.connectionIdentity()).toBe(identity);

  const seen = recordWire();
  worker.refreshConnection({ OPENAI_API_KEY: "fixture-explicit-key", OPENAI_BASE_URL: "https://explicit.fixture/v1", OPENAI_WIRE_API: "chat_completions" });
  expect(await worker.executeNative("", messages, [])).toMatchObject({ stopReason: "end_turn" });
  expect(seen).toMatchObject([{ url: "https://explicit.fixture/v1/chat/completions", authorization: "Bearer fixture-explicit-key" }]);
});

it("preserves the live connection when an Azure Entra replacement endpoint is invalid", () => {
  const azure = { ...environment(), AZURE_OPENAI_AUTH: "entra",
    AZURE_OPENAI_BASE_URL: "https://fixture.openai.azure.com/openai/v1", AZURE_OPENAI_MODEL: "fixture-deployment" };
  const runtime = new PiAiRuntime({ type: "api", provider: "azure", timeout: 1000, env: azure });
  expect(runtime.getConfigurationDiagnostics().valid).toBe(true);
  const identity = runtime.connectionIdentity();
  const invalid = { ...azure, AZURE_OPENAI_BASE_URL: "https://gateway.example.test/v1" };

  const candidates = (env: Record<string, string>) => new PiAiRuntime({
    type: "api", provider: "openai", model: "gpt-4o-mini", timeout: 1000,
    env: { ...env, OPENAI_API_KEY: "fixture-openai-key" },
  }, { sealedEnv: true }).accessibleProviders();
  expect(candidates(invalid)).not.toContain("azure");
  expect(candidates({ ...azure, AZURE_OPENAI_MODEL: "" })).not.toContain("azure");
  expect(candidates(azure)).toContain("azure");

  expect(() => PiAiRuntime.fromPrivateWorkerBinding({ ...runtime.exportPrivateWorkerBinding(), baseUrl: invalid.AZURE_OPENAI_BASE_URL })).toThrow(/Entra ID sign-in/);
  expect(() => runtime.refreshConnection(invalid)).toThrow(/Entra ID sign-in/);
  expect(() => runtime.reconfigure({ env: invalid })).toThrow(/Entra ID sign-in/);
  expect(runtime.connectionIdentity()).toBe(identity);
  expect(runtime.getConfigurationDiagnostics().valid).toBe(true);
});

it("requires an explicit Codex credential source when reconfiguring a restored worker", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-worker-home-"));
  try {
    const codex = join(home, ".codex");
    mkdirSync(codex);
    const authPath = join(codex, "auth.json");
    writeFileSync(authPath, JSON.stringify({ tokens: { access_token: "fixture-disk-token", account_id: "fixture-disk-account" } }));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const parent = new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-4o-mini", timeout: 1000,
      env: { ...environment(), OPENAI_API_KEY: "fixture-openai-key" } });
    const worker = PiAiRuntime.fromPrivateWorkerBinding(parent.exportPrivateWorkerBinding());
    const identity = worker.connectionIdentity();
    expect(() => worker.reconfigure({ provider: "chatgpt-codex", env: {} })).toThrow(/credential|auth/i);
    expect(worker.connectionIdentity()).toBe(identity);
    worker.reconfigure({ provider: "chatgpt-codex", env: { ZERO_CODEX_AUTH_JSON_PATH: authPath } });
    expect(worker.resolvedProvider()).toBe("chatgpt-codex");
    expect(worker.exportPrivateWorkerBinding().codexAuthState?.accountId).toBe("fixture-disk-account");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("binds the host workbench credential closure to the selected account across ambient and runtime switches", async () => {
  vi.stubEnv("ZERO_CHATGPT_ACCESS_TOKEN", "synthetic-broker-ambient-b");
  vi.stubEnv("ZERO_CHATGPT_ACCOUNT_ID", "broker-account-b");
  const runtime = new PiAiRuntime({ type: "api", provider: "chatgpt-codex", model: "gpt-5.6-sol", env: {
    ...environment(), ZERO_CHATGPT_ACCESS_TOKEN: "synthetic-broker-selected-a", ZERO_CHATGPT_ACCOUNT_ID: "broker-account-a",
    ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: "",
  } });
  const resolveCredentials = runtime.workbenchCredentialResolver();
  vi.stubEnv("ZERO_CHATGPT_ACCESS_TOKEN", "synthetic-broker-ambient-c");
  vi.stubEnv("ZERO_CHATGPT_ACCOUNT_ID", "broker-account-c");
  // An already-granted workspace must not inherit a later reconnect of the
  // original runtime object, either: the closure captures state, not `this`.
  runtime.reconfigure({ provider: "chatgpt-codex", env: {
    ...environment(), ZERO_CHATGPT_ACCESS_TOKEN: "synthetic-broker-reconnected-b", ZERO_CHATGPT_ACCOUNT_ID: "broker-account-b",
    ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: "",
  } });
  let calls = 0;
  const broker = createWorkbenchProviderBroker({ provider: "chatgpt-codex", models: ["gpt-5.6-sol"], resolveCredentials,
    fetchImpl: async (_url, options) => {
      calls++;
      const headers = new Headers(options?.headers);
      expect(headers.get("authorization")).toBe("Bearer synthetic-broker-selected-a");
      expect(headers.get("chatgpt-account-id")).toBe("broker-account-a");
      return new Response("data: captured account\n\n");
    },
  });
  try {
    expect(typeof resolveCredentials).toBe("function");
    expect(JSON.stringify(broker.grant)).not.toContain("synthetic-broker");
    for (let index = 0; index < 2; index++) {
      await (await broker.request({ provider: "chatgpt-codex", model: "gpt-5.6-sol",
        body: JSON.stringify({ model: "gpt-5.6-sol", instructions: "fixture", input: [], store: false, stream: true }),
      })).text();
    }
    expect(calls).toBe(2);
  } finally { await broker.close(); }
  const openai = new PiAiRuntime({ type: "api", provider: "openai", env: { ...environment(), OPENAI_API_KEY: "fixture-api-key" } });
  expect(await openai.workbenchCredentialResolver()()).toEqual({ accessToken: "fixture-api-key" });
  expect(openai.workbenchBrokerRoute()).toMatchObject({ baseUrl: "https://api.openai.com/v1" });
});

describe("live runtime reconfiguration", () => {
  it("inherits supported effort in same-model forks and resets it on model changes", async () => {
    const runtime = new PiAiRuntime({ type: "api", provider: "openai", model: "gpt-6.1-sol", timeout: 1000,
      env: { ...environment(), OPENAI_API_KEY: "synthetic-key" } });
    runtime.setReasoningEffort("max");
    const fork = await runtime.forkForSubagent(1000);
    expect(fork.reasoningConfiguration()?.effort).toBe("max");
    expect(() => runtime.setReasoningEffort("none")).toThrow("not supported");
    runtime.reconfigure({ model: "gpt-6-luna" });
    expect(runtime.reasoningConfiguration()?.effort).toBe("medium");
    runtime.setReasoningEffort("none");
    expect(runtime.reasoningConfiguration()?.effort).toBe("none");
    runtime.reconfigure({ model: "gpt-4o" });
    expect(runtime.reasoningConfiguration()).toBeNull();
    expect(() => runtime.setReasoningEffort("high")).toThrow("not supported");
  });

  it("replaces the frozen agentModels map without touching provider or model", async () => {
    const seen = recordWire();
    const runtime = new PiAiRuntime({
      type: "api", provider: "openai", model: "primary", timeout: 1000,
      agentModels: { review: "old-review" },
      env: { ...environment(), OPENAI_API_KEY: "key", OPENAI_BASE_URL: "https://openai.fixture/v1" },
    });
    runtime.reconfigure({ agentModels: { review: "new-review", exploit: "new-exploit" }, singleModel: true });

    const selection = runtime.modelSelection();
    expect(selection.agentModels).toEqual({ review: "new-review", exploit: "new-exploit" });
    expect(selection.singleModel).toBe(true);
    // Provider / account / model are untouched: this only steers future forks.
    expect(runtime.resolvedProvider()).toBe("openai");
    expect(runtime.resolvedModel()).toBe("primary");
    await runtime.executeNative("system", messages, []);
    expect(seen[0]).toMatchObject({ url: "https://openai.fixture/v1/chat/completions", authorization: "Bearer key", body: { model: "primary" } });
    // A fork resolves roles against the replaced map, not the old one.
    const child = await runtime.forkForSubagent(1000, { role: "review" });
    expect(child.resolvedModel()).toBe("primary");
  });

  it("re-resolves model and wire for a same-provider model change", async () => {
    const seen = recordWire();
    const runtime = new PiAiRuntime({
      type: "api", provider: "openai", model: "primary", timeout: 1000,
      env: { ...environment(), OPENAI_API_KEY: "key", OPENAI_BASE_URL: "https://openai.fixture/v1" },
    });
    await runtime.executeNative("system", messages, []);
    expect(seen[0]!.url).toBe("https://openai.fixture/v1/chat/completions");

    // gpt-5.6-luna on openai is the exact pair that speaks Responses, so a
    // same-provider model change must re-run wire resolution.
    runtime.reconfigure({ model: "gpt-5.6-luna" });
    expect(runtime.resolvedProvider()).toBe("openai");
    expect(runtime.resolvedModel()).toBe("gpt-5.6-luna");
    await runtime.executeNative("system", messages, []);
    expect(seen[1]).toMatchObject({ url: "https://openai.fixture/v1/responses", body: { model: "gpt-5.6-luna" } });
  });

  it("drops role pins that name the previous provider's models on a provider switch", () => {
    const env = { ...environment(), OPENAI_API_KEY: "openai-key", DEEPSEEK_API_KEY: "deepseek-key" };
    const runtime = new PiAiRuntime({ type: "api", provider: "openai", model: "primary", timeout: 1000, agentModels: { audit: "old-audit" }, env });
    runtime.reconfigure({ provider: "deepseek", model: "deepseek-v4-flash", env });
    expect(runtime.modelSelection().agentModels).toEqual({});
  });

  it("re-detects the provider account and endpoint after a live switch", async () => {
    const seen = recordWire();
    const runtime = new PiAiRuntime({
      type: "api", provider: "openai", model: "primary", timeout: 1000,
      env: { ...environment(), OPENAI_API_KEY: "openai-key", OPENAI_BASE_URL: "https://openai.fixture/v1" },
    });
    runtime.reconfigure({
      provider: "deepseek",
      model: "deepseek-v4-flash",
      env: { ...environment(), DEEPSEEK_API_KEY: "deepseek-key", DEEPSEEK_BASE_URL: "https://deepseek.fixture/v1" },
    });
    expect(runtime.resolvedProvider()).toBe("deepseek");
    expect(runtime.resolvedModel()).toBe("deepseek-v4-flash");
    await runtime.executeNative("system", messages, []);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: "https://deepseek.fixture/v1/chat/completions", authorization: "Bearer deepseek-key", body: { model: "deepseek-v4-flash" } });
  });

  it("retains same-provider picks but drops an omitted model on a provider-only reconnect", () => {
    vi.stubEnv("ZERO_MODEL", undefined);
    const runtime = new PiAiRuntime({
      type: "api", provider: "openai", model: "operator-platform-model",
      env: { ...environment(), OPENAI_API_KEY: "synthetic-reconnect-platform" },
    });
    runtime.reconfigure({ singleModel: true });
    expect(runtime.resolvedModel()).toBe("operator-platform-model");
    const env = {
      ...environment(), DEEPSEEK_API_KEY: "synthetic-reconnect-deepseek",
      DEEPSEEK_BASE_URL: "https://deepseek.fixture/v1",
    };
    const fresh = new PiAiRuntime({ type: "api", provider: "deepseek", env });
    runtime.reconfigure({ provider: "deepseek", env });
    expect(runtime.getConfigurationDiagnostics().provider).toBe("deepseek");
    expect(runtime.resolvedModel()).toBe(fresh.resolvedModel());
    expect(runtime.resolvedModel()).not.toBe("operator-platform-model");
  });
});


it("discovers and infers new models with one protocol on the captured subscription account", async () => {
  const env = { ...environment(), ZERO_CHATGPT_ACCESS_TOKEN: "synthetic-account-a", ZERO_CHATGPT_ACCOUNT_ID: "account-a" };
  const runtime = new PiAiRuntime({ type: "api", provider: "chatgpt-codex", model: "gpt-6.1", env });
  vi.stubEnv("ZERO_CHATGPT_ACCESS_TOKEN", "synthetic-account-b");
  vi.stubEnv("ZERO_CHATGPT_ACCOUNT_ID", "account-b");
  let catalogVersion: string | undefined;
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.origin !== "https://chatgpt.com"
        || headers.get("Authorization") !== "Bearer synthetic-account-a"
        || headers.get("ChatGPT-Account-Id") !== "account-a") {
      return new Response(null, { status: 403 });
    }
    const version = headers.get("version") ?? "";
    const [major, minor] = version.split(".").map(Number);
    if (url.pathname.endsWith("/models")) {
      // The real backend hides GPT-6 models below Codex protocol 0.153.
      if (!(major > 0 || major === 0 && minor >= 153)
          || url.searchParams.get("client_version") !== version) {
        return Response.json({ models: [] });
      }
      catalogVersion = version;
      return Response.json({ models: [{ slug: "gpt-6.1" }] });
    }
    if (url.pathname !== "/backend-api/codex/responses"
        || version !== catalogVersion
        || headers.get("x-codex-routing-hint") !== "model=gpt-6.1"
        || JSON.parse(String(init?.body)).model !== "gpt-6.1") {
      return new Response(null, { status: 400 });
    }
    return responsesFixture("subscription reply");
  }));
  expect(await runtime.codexModelCatalog()).toEqual([{ id: "gpt-6.1" }]);
  const result = await runtime.executeNative("Reply briefly.", [{ role: "user", content: [{ type: "text", text: "Hello" }] }], []);
  expect(result.stopReason).toBe("end_turn");
  expect(result.content).toEqual([{ type: "text", text: "subscription reply" }]);
});

it("keeps saved connection identities account-scoped across token rotation and later login changes", () => {
  const codex = (accessToken: string, accountId?: string) => new PiAiRuntime({
    type: "api", provider: "chatgpt-codex", model: "gpt-6.1",
    env: {
      ...environment(), ZERO_CHATGPT_ACCESS_TOKEN: accessToken,
      ZERO_CHATGPT_ACCOUNT_ID: accountId ?? "", ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: "",
    },
  });
  const accountA = codex("synthetic-identity-token-a", "identity-account-a");
  const saved = accountA.connectionIdentity();
  expect(saved).toMatch(/^[a-f0-9]{64}$/);
  expect(codex("synthetic-identity-rotated-a", "identity-account-a").connectionIdentity()).toBe(saved);
  expect(codex("synthetic-identity-token-b", "identity-account-b").connectionIdentity()).not.toBe(saved);
  vi.stubEnv("ZERO_CHATGPT_ACCOUNT_ID", "identity-account-b");
  expect(accountA.connectionIdentity()).toBe(saved);
  expect(codex("synthetic-unidentified-a").connectionIdentity())
    .not.toBe(codex("synthetic-unidentified-b").connectionIdentity());
});


it("explicit reconnect refreshes captured credentials while preserving model, effort, roles and prior forks", async () => {
  const runtime = new PiAiRuntime({ type: "api", timeout: 120_000, provider: "chatgpt-codex", model: "gpt-6.1-sol", agentModels: { review: "gpt-6.1-sol" }, singleModel: true, autoRoute: true,
    env: { ...environment(), ZERO_CHATGPT_ACCESS_TOKEN: "synthetic-old-access", ZERO_CHATGPT_ACCOUNT_ID: "old-account", ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: "" } });
  runtime.setReasoningEffort("high"); const priorIdentity = runtime.connectionIdentity(); const fork = await runtime.forkForSubagent(1000);
  runtime.refreshConnection({ ...environment(), ZERO_CHATGPT_ACCESS_TOKEN: "synthetic-new-access", ZERO_CHATGPT_ACCOUNT_ID: "new-account", ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: "" });
  expect(runtime.resolvedModel()).toBe("gpt-6.1-sol"); expect(runtime.reasoningConfiguration()?.effort).toBe("high");
  expect(runtime.modelSelection()).toEqual({ agentModels: { review: "gpt-6.1-sol" }, singleModel: true, autoRoute: true });
  expect(runtime.connectionIdentity()).not.toBe(priorIdentity); expect(fork.connectionIdentity()).toBe(priorIdentity);
  const fetchMock = vi.fn<typeof fetch>(async (_url, options) => {
    const headers = new Headers(options?.headers); expect(headers.get("Authorization")).toBe("Bearer synthetic-new-access"); expect(headers.get("ChatGPT-Account-Id")).toBe("new-account");
    return Response.json({ models: [{ slug: "gpt-6.1-sol" }] });
  });
  vi.stubGlobal("fetch", fetchMock); await runtime.codexModelCatalog(); expect(fetchMock).toHaveBeenCalled();
});
