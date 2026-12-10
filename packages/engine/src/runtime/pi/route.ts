/**
 * Provider/model/credential resolution for PiAiRuntime.
 *
 * Uses `detectProvider` for environment precedence, provider pins and explicit
 * API keys. A
 * granted transport and the guest side of the workbench provider proxy are
 * relay routes (transport.ts): no credential, no endpoint, the request body goes
 * to the host.
 *
 * Azure, ChatGPT Codex and the ChatGPT plan keep the legacy request wire (see
 * provider-routes.ts). The two OAuth routes carry their credential source in
 * `auth`; we refresh tokens with our own code, never pi-ai's `oauth` logins
 * (provider terms for third-party OAuth use are unverified).
 */
import type { GrantedProviderTransport, RuntimeConfig } from "../types.js";
import { resolveWorkbenchProviderProxy } from "../workbench-provider-proxy.js";
import { assertAzureEntraEndpoint, azureEntraEnabled, AZURE_ENTRA_PLACEHOLDER } from "../providers/azure-entra.js";
import { detectProvider, type ApiRuntimeDiagnostics } from "../providers/provider-detect.js";
import { CODEX_API_ENDPOINT, normalizeModelForProvider, opencodeWireApiForModel, parseCodexAzureConfig, type ApiProvider, type WireApi } from "../providers/provider-config.js";
import { getProviderConfigurationDiagnostics, providerLabel } from "../providers/diagnostics.js";
import { readChatGptCodexAuthFile, readChatGptCodexEnv, resolveChatGptCodexAuthState, type ChatGptCodexAuthState } from "../providers/codex-auth.js";
import { captureSiwcConnection, type SiwcConnection } from "../siwc-connection.js";
import { grantedPiRoute, grantedRouteForModel, guestProxyTransport, relayRoute } from "./transport.js";

export type PiApi = "bedrock-converse-stream" | "anthropic-messages" | "openai-responses" | "openai-completions" | "google-generative-ai";

/** Credential sources that are not a static API key: the ChatGPT Codex OAuth state and the verified ChatGPT plan (SIWC) connection. */
export type PiRouteAuth =
  | { kind: "codex"; state: ChatGptCodexAuthState }
  | { kind: "plan"; connection: SiwcConnection }
  /** A host relay: a granted transport, or (with `proxy`) the guest's loopback route to the host broker. */
  | { kind: "grant"; transport: GrantedProviderTransport; proxy?: { url: string; model: string } };

export const CHATGPT_PLAN_BASE_URL = "https://api.openai.com/v1";

export interface PiRoute {
  /** Our provider label (from detectProvider / config). */
  zeroProvider: string;
  /** pi provider id that owns the model: "anthropic" | "openai" | "openrouter" | "google" | "openai-compat" | "amazon-bedrock". */
  piProvider: string;
  api: PiApi;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Human label used in error strings, e.g. "Anthropic". */
  label: string;
  /** Base URL exactly as detectProvider reported it; keeps connection identity hashes identical across runtimes. */
  rawBaseUrl: string;
  /** The connection's wire as detected (before per-model upgrades), so a model change can recompute the route. */
  connWireApi: string;
  /** OAuth-style credential for chatgpt-codex / chatgpt-plan; their `apiKey` is empty. */
  auth?: PiRouteAuth;
  /** The effort the connection itself configured (ZERO_REASONING_EFFORT or the Azure config), before any per-session override. */
  configuredEffort?: string;
}

const OPENAI_COMPAT_LABEL = "OpenAI-compatible";

export class PiRouteError extends Error {
  override readonly name = "PiRouteError";

  constructor(message: string, readonly diagnostics?: ApiRuntimeDiagnostics) {
    super(message);
  }
}

/**
 * Key-based providers whose request/response framing is the legacy JSON wire (see json-wire.ts): kimi and z-ai on
 * Anthropic Messages, qwen on chat completions, OpenCode on the wire its model family documents.
 */
export function isJsonWireProvider(provider: string): boolean {
  return provider === "kimi" || provider === "z-ai" || provider === "qwen" || provider === "opencode";
}

export const DEFAULT_GOOGLE_MODEL = "gemini-2.5-pro";

function envString(env: Readonly<NodeJS.ProcessEnv>, key: string): string | undefined {
  const v = env[key]?.trim();
  return v ? v : undefined;
}

export function resolvePiRoute(config: RuntimeConfig, env: Readonly<NodeJS.ProcessEnv>): PiRoute {
  if (config.provider === "chatgpt-plan") {
    // The verified SIWC connection is host-injected; it never touches ambient env, API keys or the workbench proxy.
    if (!config.siwcConnection || !config.model) throw new PiRouteError("ChatGPT plan requires a verified connection and a model selected from its catalog");
    if (config.apiKey || config.providerTransport) throw new PiRouteError("ChatGPT plan cannot use API keys or Codex transport");
    const connection = captureSiwcConnection(config.siwcConnection);
    return buildPiRoute("chatgpt-plan", { apiKey: "", baseUrl: CHATGPT_PLAN_BASE_URL, wireApi: "responses", auth: { kind: "plan", connection },
      ...(config.env?.["ZERO_REASONING_EFFORT"] ? { reasoningEffort: config.env["ZERO_REASONING_EFFORT"] } : {}) }, config.model);
  }
  if (config.providerTransport) return grantedPiRoute(config);
  const proxy = resolveWorkbenchProviderProxy(env);
  if (proxy) {
    // Guest inference is host-brokered: detection validates the selection against the host grant, the route relays to the proxy.
    const detected = detectProvider(config.apiKey, config.model ?? env["ZERO_MODEL"], env, config.provider as ApiProvider | undefined);
    const model = normalizeModelForProvider(detected.provider, config.model ?? env["ZERO_MODEL"] ?? detected.defaultModel);
    if (!proxy.models.includes(model)) throw new PiRouteError("Model is outside the explicit workbench provider grant");
    const wire = modelWire(detected.provider, detected.wireApi as WireApi, model);
    return relayRoute(detected.provider, wire, model, detected.baseUrl, guestProxyTransport(proxy), proxy);
  }
  const requestedProvider = config.provider ?? (envString(env, "ZERO_SELECTED_PROVIDER") as ApiProvider | "google" | undefined);
  const googleKey = (config.provider === "google" ? config.apiKey : undefined)
    ?? envString(env, "GEMINI_API_KEY") ?? envString(env, "GOOGLE_API_KEY");
  // A SAVED selection (ZERO_SELECTED_PROVIDER=google from the removed Gemini Code Assist sign-in) with no Google key falls
  // through to the configured provider. An unscoped apiKey follows normal provider detection.
  if (requestedProvider === "google" && (config.provider === "google" || (!config.apiKey && googleKey))) {
    const forcedProvider = envString(env, "ZERO_FORCE_PROVIDER");
    if (forcedProvider && forcedProvider !== "google") {
      throw new PiRouteError(`${config.provider ? "RuntimeConfig.provider" : "ZERO_SELECTED_PROVIDER"} conflicts with ZERO_FORCE_PROVIDER`);
    }
    // pi's `google` provider is the Gemini API (API key); Gemini Code Assist OAuth is no longer supported.
    const apiKey = googleKey;
    if (!apiKey) throw new PiRouteError("Google (pi-ai) requires GEMINI_API_KEY or GOOGLE_API_KEY, or RuntimeConfig.apiKey");
    return buildPiRoute("google", { apiKey, baseUrl: envString(env, "GOOGLE_GEMINI_BASE_URL") ?? "https://generativelanguage.googleapis.com/v1beta", wireApi: "google_generate_content" },
      config.model ?? envString(env, "ZERO_MODEL") ?? DEFAULT_GOOGLE_MODEL);
  }
  const detected = detectProvider(config.apiKey, config.model ?? env["ZERO_MODEL"], env, config.provider as ApiProvider | undefined);
  const provider = detected.provider;
  let auth: PiRouteAuth | undefined;
  if (provider === "chatgpt-codex") {
    // OAuth bearer refreshed per request; the "key" is the refresh/access token captured here, shared across runtimes by credential.
    if (!(readChatGptCodexEnv(env) || readChatGptCodexAuthFile(env))) throw new PiRouteError("ChatGPT Codex auth: no credential captured for this runtime");
    auth = { kind: "codex", state: resolveChatGptCodexAuthState(env) };
  } else if (provider !== "azure" && !detected.apiKey) {
    throw new PiRouteError(`No API key resolved for provider "${provider}"`);
  }
  const requested = config.model ?? env["ZERO_MODEL"];
  const model = provider === "azure"
    ? requested ?? env.AZURE_OPENAI_MODEL ?? parseCodexAzureConfig(env).model ?? ""
    : normalizeModelForProvider(provider, requested ?? detected.defaultModel);
  const effort = env["ZERO_REASONING_EFFORT"] ?? detected.reasoningEffort;
  return buildPiRoute(provider, { apiKey: detected.apiKey, baseUrl: detected.baseUrl, wireApi: detected.wireApi, ...(auth ? { auth } : {}), ...(effort ? { reasoningEffort: effort } : {}) }, model, env);
}

export interface PiConnection { apiKey: string; baseUrl: string; wireApi: string; auth?: PiRouteAuth; reasoningEffort?: string }

/** Map a resolved provider connection to a pi route. Throws PiRouteError for providers pi-ai Phase 2 does not serve. */
export function buildPiRoute(provider: ApiProvider | "google", conn: PiConnection, model: string, env: Readonly<NodeJS.ProcessEnv> = {}): PiRoute {
  const route: PiRoute = {
    ...buildRouteInner(provider, conn, model), rawBaseUrl: conn.baseUrl, connWireApi: conn.wireApi,
    ...(conn.auth ? { auth: conn.auth } : {}), ...(conn.reasoningEffort ? { configuredEffort: conn.reasoningEffort } : {}),
  };
  if (provider === "azure" && (azureEntraEnabled(env) || conn.apiKey === AZURE_ENTRA_PLACEHOLDER)) {
    try {
      assertAzureEntraEndpoint(route.rawBaseUrl);
    } catch (error) {
      const fatalError = error instanceof Error ? error.message : String(error);
      throw new PiRouteError(fatalError, { valid: false, provider, providerLabel: route.label, reason: "invalid_config", fatalError });
    }
  }
  return route;
}

function buildRouteInner(provider: ApiProvider | "google", conn: PiConnection, model: string): Omit<PiRoute, "rawBaseUrl" | "connWireApi"> {
  if (provider === "google") {
    // Gemini API-key surface only.
    if (!conn.apiKey) throw new PiRouteError("Google (pi-ai) requires an API key");
    return { zeroProvider: "google", piProvider: "google", api: "google-generative-ai", baseUrl: conn.baseUrl, apiKey: conn.apiKey, model, label: "Google" };
  }
  if (provider === "bedrock") {
    // Credentials come from the AWS SDK chain (or a bearer token in apiKey); the SDK dials the regional endpoint itself.
    return { zeroProvider: provider, piProvider: "amazon-bedrock", api: "bedrock-converse-stream", baseUrl: conn.baseUrl, apiKey: conn.apiKey, model, label: providerLabel(provider) };
  }
  if (provider === "kimi" || provider === "z-ai") {
    // Anthropic-compatible; the base may or may not carry /v1 (the Kimi default does). The JSON adapter sends to the legacy URL.
    return { zeroProvider: provider, piProvider: "anthropic", api: "anthropic-messages", baseUrl: stripV1(conn.baseUrl), apiKey: conn.apiKey, model, label: providerLabel(provider) };
  }
  if (provider === "qwen") {
    return { zeroProvider: provider, piProvider: "openai-compat", api: "openai-completions", baseUrl: conn.baseUrl, apiKey: conn.apiKey, model, label: providerLabel(provider) };
  }
  if (provider === "opencode") {
    // The wire follows the model family (as legacy recomputes it on every model change), not the detected connection.
    const wire = opencodeWireApiForModel(model);
    const label = providerLabel(provider);
    if (wire === "anthropic_messages") return { zeroProvider: provider, piProvider: "anthropic", api: "anthropic-messages", baseUrl: stripV1(conn.baseUrl), apiKey: conn.apiKey, model, label };
    if (wire === "google_generate_content") return { zeroProvider: provider, piProvider: "google", api: "google-generative-ai", baseUrl: conn.baseUrl, apiKey: conn.apiKey, model, label };
    return { zeroProvider: provider, piProvider: "openai-compat", api: wire === "responses" ? "openai-responses" : "openai-completions", baseUrl: conn.baseUrl, apiKey: conn.apiKey, model, label };
  }
  if (provider === "chatgpt-codex") {
    // Fixed backend endpoint; the SDK base only has to be well-formed because the wire adapter sends to CODEX_API_ENDPOINT.
    if (!conn.auth || conn.auth.kind !== "codex") throw new PiRouteError("ChatGPT Codex requires a captured OAuth credential");
    return { zeroProvider: provider, piProvider: "openai-compat", api: "openai-responses", baseUrl: CODEX_API_ENDPOINT.replace(/\/responses$/, ""), apiKey: "", model, label: providerLabel(provider) };
  }
  if (provider === "chatgpt-plan") {
    if (!conn.auth || conn.auth.kind !== "plan") throw new PiRouteError("ChatGPT plan requires a verified connection");
    return { zeroProvider: provider, piProvider: "openai-compat", api: "openai-responses", baseUrl: conn.baseUrl, apiKey: "", model, label: providerLabel(provider) };
  }
  if (provider === "azure") {
    const diagnostics = getProviderConfigurationDiagnostics({
      apiKey: conn.apiKey, provider, providerLabel: providerLabel(provider), baseUrl: conn.baseUrl, model,
    });
    if (diagnostics.fatalError) throw new PiRouteError(diagnostics.fatalError, diagnostics);
    const api: PiApi = modelWire(provider, conn.wireApi, model) === "responses" ? "openai-responses" : "openai-completions";
    return { zeroProvider: provider, piProvider: "openai-compat", api, baseUrl: conn.baseUrl, apiKey: conn.apiKey, model, label: providerLabel(provider) };
  }
  if (provider === "anthropic") {
    return { zeroProvider: provider, piProvider: "anthropic", api: "anthropic-messages", baseUrl: stripV1(conn.baseUrl), apiKey: conn.apiKey, model, label: providerLabel(provider) };
  }
  if (provider === "openrouter" && conn.wireApi === "responses") {
    // OPENROUTER_WIRE_API=responses: OpenRouter's Responses endpoint, spoken by the generic OpenAI-compatible provider.
    return { zeroProvider: provider, piProvider: "openai-compat", api: "openai-responses", baseUrl: conn.baseUrl, apiKey: conn.apiKey, model, label: providerLabel(provider) };
  }
  if (provider === "openrouter") {
    return { zeroProvider: provider, piProvider: "openrouter", api: "openai-completions", baseUrl: conn.baseUrl, apiKey: conn.apiKey, model, label: providerLabel(provider) };
  }
  const api: PiApi = modelWire(provider, conn.wireApi, model) === "responses" ? "openai-responses" : "openai-completions";
  if (provider === "openai") {
    const canonicalBase = /^https:\/\/api\.openai\.com\/v1\/?$/.test(conn.baseUrl);
    const canonical = api === "openai-responses" && canonicalBase;
    // A non-canonical base URL (proxy, Ollama, vLLM, LM Studio) is an
    // OpenAI-compatible endpoint, not OpenAI: use the generic provider.
    return canonical
      ? { zeroProvider: provider, piProvider: "openai", api, baseUrl: conn.baseUrl, apiKey: conn.apiKey, model, label: providerLabel(provider) }
      : { zeroProvider: provider, piProvider: "openai-compat", api, baseUrl: conn.baseUrl, apiKey: conn.apiKey, model,
        label: canonicalBase ? providerLabel(provider) : OPENAI_COMPAT_LABEL };
  }
  // deepseek / together / gmi / others with a key speak chat-completions; xai honours an operator-selected Responses wire.
  return { zeroProvider: provider, piProvider: "openai-compat", api: provider === "xai" ? api : "openai-completions", baseUrl: conn.baseUrl, apiKey: conn.apiKey, model, label: OPENAI_COMPAT_LABEL };
}

/** Responses is required for function tools plus reasoning on these models. */
function modelWire<Wire extends string>(provider: ApiProvider, wire: Wire, model: string): Wire | "responses" {
  const name = model.toLowerCase();
  const upgrade = wire === "chat_completions" && ((provider === "azure" && name === "gpt-5.6-sol")
    || (provider === "openai" && (name === "gpt-5.6-luna" || /^gpt-(?:[6-9]|\d{2,})(?:[-.]|$)/.test(name))));
  return upgrade ? "responses" : wire;
}

/** pi's Anthropic client appends `/v1/...` itself; detectProvider's base is the bare host. */
function stripV1(url: string): string {
  return url.replace(/\/v1\/?$/, "").replace(/\/$/, "");
}

/** Recompute a route for a different model on the same connection (fork, reconfigure). */
export function routeForModel(route: PiRoute, model: string): PiRoute {
  if (route.auth?.kind === "grant") return grantedRouteForModel(route, model);
  if (route.zeroProvider === "google") return { ...route, model };
  // A different model drops the connection's configured effort, as the legacy client does on every model change.
  const effort = model === route.model ? route.configuredEffort : undefined;
  return buildPiRoute(route.zeroProvider as ApiProvider, {
    apiKey: route.apiKey, baseUrl: route.rawBaseUrl, wireApi: route.connWireApi,
    ...(route.auth ? { auth: route.auth } : {}), ...(effort ? { reasoningEffort: effort } : {}),
  }, model);
}
