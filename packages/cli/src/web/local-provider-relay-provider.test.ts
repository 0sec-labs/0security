import { beforeEach, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ createRuntime: vi.fn(), createBroker: vi.fn(), credentials: vi.fn(async () => ({ accessToken: "local-private-token" })) }));
vi.mock("./operator-services.js", () => ({ createWebConsoleRuntime: fixture.createRuntime }));
vi.mock("@0/engine", () => ({ createWorkbenchProviderBroker: fixture.createBroker }));
import { createLocalRelayProvider } from "./local-provider-relay.js";

beforeEach(() => {
  vi.clearAllMocks();
  fixture.createRuntime.mockResolvedValue({ runtime: { resolvedProvider: () => "chatgpt-codex", resolvedModel: () => "selected", modelSelection: () => ({ agentModels: { audit: "auto", verify: "worker-model" } }), workbenchCredentialResolver: () => fixture.credentials, workbenchBrokerRoute: () => ({ baseUrl: "https://chatgpt.com/backend-api/codex/responses", wireApi: "responses" }) }, info: { configured: true, diagnostics: { valid: true }, model: "selected" } });
  fixture.createBroker.mockImplementation(options => ({ grant: { provider: options.provider, models: options.models, protocol: 1, limits: {} }, request: vi.fn(), close: vi.fn() }));
});
it("binds exact local model routing to a private credential resolver without serializing credentials", async () => {
  const selection = { providerId: "chatgpt-codex", model: "selected" };
  const provider = await createLocalRelayProvider(selection);
  expect(fixture.createRuntime).toHaveBeenCalledWith(selection);
  expect(fixture.createBroker).toHaveBeenCalledWith(expect.objectContaining({ provider: "chatgpt-codex", models: ["selected", "worker-model"], resolveCredentials: fixture.credentials }));
  expect(fixture.credentials).not.toHaveBeenCalled();
  expect(provider.transport.models).toEqual(["selected", "worker-model"]);
  expect(JSON.stringify(provider)).not.toContain("local-private-token");
});
it("refuses disconnected local accounts and pre-cancelled grants without creating a broker", async () => {
  fixture.createRuntime.mockResolvedValueOnce({ runtime: { resolvedProvider: () => "chatgpt-codex", resolvedModel: () => "selected" }, info: { configured: false, diagnostics: { valid: false } } });
  await expect(createLocalRelayProvider()).rejects.toThrow(/connected ChatGPT Codex/);
  expect(fixture.createBroker).not.toHaveBeenCalled();
  const signal = AbortSignal.abort();
  await expect(createLocalRelayProvider({}, signal)).rejects.toThrow();
  expect(fixture.createRuntime).toHaveBeenCalledTimes(1);
});

it("selects local Codex when no provider is pinned and refuses explicit unsupported providers before resolution", async () => {
  await createLocalRelayProvider();
  expect(fixture.createRuntime).toHaveBeenCalledWith({ providerId: "chatgpt-codex" });
  await expect(createLocalRelayProvider({ providerId: "deepseek" })).rejects.toThrow(/Choose a local/);
  expect(fixture.createRuntime).toHaveBeenCalledTimes(1);
  expect(fixture.credentials).not.toHaveBeenCalled();
});


it.each([
  ["openai", "https://api.openai.com/v1"],
  ["azure", "https://fixture.openai.azure.com/openai/v1"],
])("binds the local %s Responses account only to a canonical endpoint", async (providerId, baseUrl) => {
  const captured = await fixture.createRuntime();
  captured.runtime.resolvedProvider = () => providerId;
  captured.runtime.workbenchBrokerRoute = () => ({ baseUrl, wireApi: "responses" });
  const relay = await createLocalRelayProvider({ providerId, model: "selected" }, undefined, "triage-model");
  expect(relay.grant.models).toEqual(["selected", "worker-model", "triage-model"]);
  expect(relay.grant.provider).toBe(providerId);
  expect(fixture.createBroker).toHaveBeenCalledWith(expect.objectContaining({ provider: providerId, baseUrl, wireApi: "responses" }));
  captured.runtime.workbenchBrokerRoute = () => ({ baseUrl, wireApi: "chat_completions" });
  await expect(createLocalRelayProvider({ providerId, model: "selected" })).rejects.toThrow(/Responses endpoint/);
  expect(fixture.createBroker).toHaveBeenCalledOnce();
  expect(fixture.credentials).not.toHaveBeenCalled();
});

it("grants the qualified Azure Chat wire for one key-authenticated deployment", async () => {
  const captured = await fixture.createRuntime();
  const model = "DeepSeek-V4-Pro";
  const route = { baseUrl: "https://fixture.services.ai.azure.com/openai/v1", wireApi: "chat_completions" };
  const binding = { ...route, provider: "azure", model, apiKey: "local-private-token", env: {} };
  captured.runtime.resolvedProvider = () => "azure";
  captured.runtime.resolvedModel = () => model;
  captured.runtime.modelSelection = () => ({ agentModels: {} });
  captured.runtime.workbenchBrokerRoute = () => route;
  captured.runtime.exportPrivateWorkerBinding = () => binding;
  captured.info.model = model;
  const selection = { providerId: "azure", model };
  const relay = await createLocalRelayProvider(selection);
  expect(relay).toMatchObject({ wireApi: "chat_completions", grant: { provider: "azure", models: [model] } });
  expect(fixture.createBroker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...route, azureChatJson: true }));
  expect(JSON.stringify(relay)).not.toContain(binding.apiKey);
  await expect(createLocalRelayProvider(selection, undefined, "other")).rejects.toThrow(/qualified Chat Completions/);
  binding.apiKey = "entra-id";
  await expect(createLocalRelayProvider(selection)).rejects.toThrow(/qualified Chat Completions/);
  expect(fixture.createBroker).toHaveBeenCalledOnce();
});

it("grants a streamed OpenAI Chat wire for GPT-4o mini without exposing the credential", async () => {
  const captured = await fixture.createRuntime();
  const model = "gpt-4o-mini";
  const route = { baseUrl: "https://api.openai.com/v1", wireApi: "chat_completions" };
  const binding = { ...route, provider: "openai", model, apiKey: "local-private-token", env: {} };
  captured.runtime.resolvedProvider = () => "openai";
  captured.runtime.resolvedModel = () => model;
  captured.runtime.modelSelection = () => ({ agentModels: {} });
  captured.runtime.workbenchBrokerRoute = () => route;
  captured.runtime.exportPrivateWorkerBinding = () => binding;
  captured.info.model = model;
  const selection = { providerId: "openai", model };
  const relay = await createLocalRelayProvider(selection);
  expect(relay).toMatchObject({ wireApi: "chat_completions", grant: { provider: "openai", models: [model] } });
  expect(fixture.createBroker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...route, azureChatJson: false }));
  expect(JSON.stringify(relay)).not.toContain(binding.apiKey);
  await expect(createLocalRelayProvider(selection, undefined, "other")).rejects.toThrow(/qualified Chat Completions/);
  binding.baseUrl = route.baseUrl = "https://custom.example/v1";
  await expect(createLocalRelayProvider(selection)).rejects.toThrow(/qualified Chat Completions/);
});

it("relays the local Anthropic Messages account only through the canonical endpoint", async () => {
  const captured = await fixture.createRuntime();
  const route = { baseUrl: "https://api.anthropic.com", wireApi: "anthropic_messages" };
  captured.runtime.resolvedProvider = () => "anthropic";
  captured.runtime.workbenchBrokerRoute = () => route;
  const relay = await createLocalRelayProvider({ providerId: "anthropic" });
  expect(relay).toMatchObject({ wireApi: "anthropic_messages", grant: { provider: "anthropic", models: ["selected", "worker-model"] } });
  expect(fixture.createBroker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...route, resolveCredentials: fixture.credentials }));
  expect(fixture.credentials).not.toHaveBeenCalled();
  expect(JSON.stringify(relay)).not.toContain("local-private-token");
  route.baseUrl = "https://custom.example";
  captured.runtime.modelSelection = () => ({ agentModels: {} });
  captured.runtime.exportPrivateWorkerBinding = () => ({ ...route, provider: "anthropic" });
  await expect(createLocalRelayProvider({ providerId: "anthropic" })).rejects.toThrow(/canonical Responses endpoint/);
});
