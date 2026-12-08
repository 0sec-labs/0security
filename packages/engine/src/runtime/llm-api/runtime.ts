import { isOpenCodeGoEndpoint, publishedOpenCodeGoContext } from "../opencode-go.js";
import { captureSiwcConnection, listSiwcModels, siwcHeaders, type SiwcConnection } from "../siwc-connection.js";
import { type Runtime, type NativeRuntime, type NativeStreamCallbacks, type RuntimeConfig, type AccessProgramMetadata, type SubagentModelSelection, type RuntimeContext, type RuntimeResult, type NativeMessage, type NativeToolDef, type NativeRuntimeResult } from "../types.js";
import { type RequestAdmission } from "../request-admission.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { VERSION } from "../../shared/index.js";
import { type CodexCatalogModel } from "../codex-models.js";
import { resolveWorkbenchProviderProxy } from "../workbench-provider-proxy.js";
import { WORKBENCH_CREDENTIAL_PLACEHOLDER } from "../workbench-provider-broker.js";
import { completionTokenLimit } from "./usage-parsing.js";
import { logProviderStartup } from "./startup-log.js";
import { withRetryListener, type CallAbort } from "./retry.js";
import { CODEX_API_ENDPOINT, FREE_OPENROUTER_MODEL, PROCESS_SESSION_ID, defaultReasoningEffort, normalizeModelForProvider, openAICompatibleWireApi, opencodeWireApiForModel, type ApiProvider, type WireApi } from "./provider-config.js";
import { getFallbackChain, resolveFailoverProvider, type ApiProviderConnection, type FallbackEntry } from "./fallback.js";
import { readChatGptCodexAuthFile, readChatGptCodexEnv, refreshChatGptCodexAuthState, resolveChatGptCodexAuthState, type ChatGptCodexAuthState } from "./codex-auth.js";
import { parseCodexAzureConfig } from "./provider-config.js";
import { AZURE_ENTRA_PLACEHOLDER, assertAzureEntraEndpoint, azureEntraEnabled, createAzureEntraTokenProvider, type AzureEntraTokenProvider } from "./azure-entra.js";
import { AUTO_MODEL_SENTINEL, DEFAULT_PROVIDER_MODELS, detectProvider, providerForModel, type ApiRuntimeDiagnostics } from "./provider-detect.js";
import { buildHeaders, buildUrl, anthropicThinkingField, googleContents, isAnthropicWire, isGoogleWire, isOpenAICompat, maxTokensParamKey, wireView, type WireView } from "./wire-shape.js";
import { getConfigurationDiagnostics, logCacheUsage, noKeyError, providerLabel, type DiagnosticsView } from "./diagnostics.js";
import { assertAccessProgramRoute, type AccessProgramRouteView } from "./access-program.js";
import { _tryFailover, gatewayRequestAdmission, postWithRetry, type RequestHost } from "./request-admission-gateway.js";
import { consumeResponsesStream, type StreamView } from "./responses-stream.js";

import { type NativeExecutionHost, cancelledResult, executeNativeWithRecovery, executeWithProgram } from "./native-retry.js";

/**
 * Runtime that calls LLM APIs directly.
 *
 * Supports multiple providers with automatic detection:
 * - ChatGPT Codex (ZERO_CHATGPT_OAUTH_REFRESH_TOKEN) — subscription-backed Codex access
 * - OpenRouter (OPENROUTER_API_KEY) — access many models through one API
 * - Anthropic (ANTHROPIC_API_KEY) — direct Claude API access
 * - OpenAI (OPENAI_API_KEY) — direct OpenAI API access
 *
 * Model can be overridden with ZERO_MODEL env var or --model flag.
 *
 * Supports two modes:
 * - Legacy: single-prompt execute() for backward compat with existing agent loop
 * - Native: structured multi-turn messages with tool_use for the new agent loop
 */
/** Secret-bearing host IPC state. Never expose through public snapshots or logs. */
export interface PrivateWorkerRuntimeBinding {
  config: RuntimeConfig;
  env: Record<string, string>;
  provider: ApiProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
  wireApi: WireApi;
  reasoningEffort?: string;
  azureConfig: ReturnType<typeof parseCodexAzureConfig>;
  serverCompactionTokens?: number;
  codexAuthState?: Omit<ChatGptCodexAuthState, "inflightRefresh">;
  fallbackChain: Array<FallbackEntry & { credentials?: ApiProviderConnection }>;
  fallbackIndex: number;
  identity: string;
  opencodeConversationId: string;
  accessProgramReceipt?: AccessProgramMetadata;
  /** Set by the pi-ai runtime so a worker rehydrates the same implementation. Absent = legacy. */
  runtimeKind?: "pi-ai";
}

export class LlmApiRuntime implements Runtime, NativeRuntime {
  readonly type = "api" as const;
  // These are set by the constructor via applyConfiguration() (root) or the
  // inherited fork branch; the `!` records that a fork sets them directly while
  // the root path assigns them through the shared applyConfiguration() helper.
  // One runtime is one conversation. Forked agents have independent transcripts
  // and get their own opaque routing bucket rather than sharing a parent cache.
  private readonly opencodeConversationId = `ses_${randomUUID()}`;

  private config!: RuntimeConfig;
  // Not readonly: a live provider switch re-freezes env from the new account.
  private env!: Readonly<NodeJS.ProcessEnv>;
  private requestAdmission?: Promise<RequestAdmission>;
  private requestAdmissionIdentity?: string;
  private codexAuthState?: ChatGptCodexAuthState;
  private grantedProviderTransport?: RuntimeConfig["providerTransport"];
  private workbenchProviderProxy?: { url: string; model: string; provider: ApiProvider };
  private siwcConnection?: SiwcConnection;
  private siwcModels?: Promise<ReadonlySet<string>>;
  private provider!: ApiProvider;
  private apiKey!: string;
  private entraTokens?: AzureEntraTokenProvider;
  private baseUrl!: string;
  private model!: string;
  private pricingModelSource = "";
  private pricingProviderSource?: ApiProvider;
  private pricingModelKey = "";
  private wireApi!: WireApi;
  private reasoningEffort?: string;
  private azureConfig!: ReturnType<typeof parseCodexAzureConfig>;
  private serverCompactionTokens?: number;
  /** Ordered fallback chain (ZERO_LLM_FALLBACK). Empty = no failover. */
  private fallbackChain!: Array<FallbackEntry & { credentials?: ApiProviderConnection }>;
  /** Index into fallbackChain — which entry to try next. */
  private fallbackIndex!: number;

  constructor(config: RuntimeConfig, inherited?: LlmApiRuntime) {
    if (config.cyberAccessProgram !== undefined && ((config.provider !== "openai" && config.provider !== "chatgpt-codex") || config.providerTransport || config.siwcConnection || (config.provider === "chatgpt-codex" && config.apiKey !== undefined))) throw new Error("Cyber access program requires explicit OpenAI API or ChatGPT Codex OAuth provider and its supported Responses endpoint.");
    // Fork construction must never rediscover an account or endpoint.
    // The inherited runtime is host-internal; no credential snapshot is exported.
    if (inherited) {
      const timeout = config.timeout ?? inherited.config.timeout ?? 120_000;
      if (!Number.isFinite(timeout) || timeout <= 0) {
        throw new Error("Subagent timeout must be a positive finite number");
      }
      const requestedModel = config.model ?? inherited.model;
      const modelChanged = requestedModel !== inherited.model;
      // A child model may pin a different provider than the parent's resolved
      // route (e.g. an `openrouter/<vendor>/<model>` role pin under an OpenAI
      // or Codex parent). The fork guard approves such pins through
      // `providerForModel`, so the child must dispatch with the model's
      // natural provider — resolved strictly from credentials already
      // snapshotted in the inherited environment (the same auth-presence check
      // the failover chain uses; model selection never grants a child new
      // account authority). Without this, the prefixed routing id goes
      // verbatim to the parent's endpoint and the upstream rejects it
      // ("not a valid model ID").
      let provider = inherited.provider;
      let apiKey = inherited.apiKey;
      let baseUrl = inherited.baseUrl;
      let wireApi = inherited.wireApi;
      let workbenchProviderProxy = inherited.workbenchProviderProxy;
      if (modelChanged) {
        const m = requestedModel.toLowerCase();
        const routedProvider =
          m.startsWith("opencode/") ? "opencode" as const :
          m.startsWith("openrouter/") ? "openrouter" as const : undefined;
        if (routedProvider && routedProvider !== inherited.provider) {
          const connection = resolveFailoverProvider(routedProvider, requestedModel, inherited.env);
          if (connection) {
            provider = routedProvider;
            apiKey = connection.apiKey;
            baseUrl = connection.baseUrl;
            wireApi = connection.wireApi;
            // The workbench proxy is bound to the parent's provider+model; a
            // rerouted child dispatches directly under its own route.
            workbenchProviderProxy = undefined;
          }
        }
      }
      // Inherited IDs are already native provider IDs, not routing selections.
      const model = modelChanged ? normalizeModelForProvider(provider, requestedModel) : inherited.model;
      this.config = {
        type: "api",
        model,
        provider: inherited.config.provider,
        cyberAccessProgram: inherited.config.cyberAccessProgram,
        onAccessProgram: inherited.config.onAccessProgram,
        siwcConnection: inherited.siwcConnection,
        agentModels: inherited.config.agentModels,
        singleModel: inherited.config.singleModel,
        timeout: Math.min(timeout, inherited.config.timeout || 120_000),
      };
      this.env = inherited.env;
      this.workbenchProviderProxy = workbenchProviderProxy;
      this.grantedProviderTransport = inherited.grantedProviderTransport;
      this.siwcConnection = inherited.siwcConnection;
      this.siwcModels = inherited.siwcModels;
      this.provider = provider;
      this.apiKey = apiKey;
      this.baseUrl = baseUrl;
      this.model = model;
      this.wireApi = wireApi;
      if (modelChanged) {
        if (this.provider === "opencode") this.wireApi = opencodeWireApiForModel(model);
        if (this.provider === "openai") this.wireApi = openAICompatibleWireApi(this.env, "OPENAI_WIRE_API");
        if (this.provider === "azure") this.wireApi = openAICompatibleWireApi(this.env, "AZURE_OPENAI_WIRE_API", inherited.azureConfig.wireApi);
        this.applyModelWireApi();
      }
      this.reasoningEffort = modelChanged ? undefined : inherited.reasoningEffort;
      this.azureConfig = { ...inherited.azureConfig };
      this.serverCompactionTokens = inherited.serverCompactionTokens;
      if (inherited.codexAuthState) this.codexAuthState = inherited.codexAuthState;
      // Model selection never grants a child cross-account fallback authority.
      this.fallbackChain = [];
      this.fallbackIndex = 0;
      this.assertAccessProgramRoute();
      return;
    }
    this.applyConfiguration(config);
    this.assertAccessProgramRoute();
  }

  /**
   * Root provider/model detection. Shared by the constructor and
   * {@link reconfigure} so a live provider switch re-resolves the account,
   * endpoint, wire protocol and default model with the SAME logic the
   * constructor uses — never a second, drifting code path.
   */
  private applyConfiguration(config: RuntimeConfig): void {
    this.config = {
      ...config,
      ...(config.agentModels ? { agentModels: Object.freeze({ ...config.agentModels }) } : {}),
    };
    this.siwcConnection = undefined;
    this.siwcModels = undefined;
    if (config.provider === "chatgpt-plan") {
      if (!config.siwcConnection || !config.model) throw new Error("ChatGPT plan requires a verified connection and a model selected from its catalog");
      if (config.providerTransport || config.apiKey) throw new Error("ChatGPT plan cannot use API keys or Codex transport");
      this.siwcConnection = captureSiwcConnection(config.siwcConnection);
      this.config = { ...this.config, siwcConnection: this.siwcConnection };
      this.env = Object.freeze({ ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1" });
      this.grantedProviderTransport = undefined; this.workbenchProviderProxy = undefined;
      this.azureConfig = parseCodexAzureConfig({}); this.fallbackChain = []; this.fallbackIndex = 0;
      this.provider = "chatgpt-plan"; this.apiKey = ""; this.baseUrl = "https://api.openai.com/v1";
      this.wireApi = "responses"; this.model = config.model; this.codexAuthState = undefined;
      this.reasoningEffort = config.env?.["ZERO_REASONING_EFFORT"]; this.serverCompactionTokens = undefined;
      return;
    }
    this.grantedProviderTransport = config.providerTransport;
    if (config.providerTransport) {
      const grant = config.providerTransport;
      if ((config.provider && config.provider !== grant.provider) || !config.model || !grant.models.includes(config.model)) throw new Error("Model is outside the explicit provider transport grant");
      for (const model of Object.values(config.agentModels ?? {})) if (model !== "auto" && !grant.models.includes(model)) throw new Error("Worker model is outside the explicit provider transport grant");
      this.env = Object.freeze({ ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1" });
      this.workbenchProviderProxy = undefined; this.azureConfig = parseCodexAzureConfig({});
      this.fallbackChain = []; this.fallbackIndex = 0; this.provider = grant.provider; this.apiKey = "";
      this.baseUrl = "https://provider-relay.invalid";
      this.wireApi = grant.provider === "chatgpt-codex" || grant.provider === "deepseek" ? "responses"
        : grant.provider === "anthropic" || grant.provider === "z-ai" || grant.provider === "kimi" ? "anthropic_messages"
        : "chat_completions";
      this.model = config.model;
      this.codexAuthState = undefined; this.reasoningEffort = undefined;
      this.serverCompactionTokens = config.serverCompactionTokens === undefined ? undefined : Math.max(1000, config.serverCompactionTokens); return;
    }
    this.env = Object.freeze({ ...process.env, ...config.env });
    this.requestAdmission = undefined;
    this.requestAdmissionIdentity = undefined;
    this.workbenchProviderProxy = resolveWorkbenchProviderProxy(this.env);
    this.azureConfig = parseCodexAzureConfig(this.env);
    this.fallbackChain = (this.workbenchProviderProxy ? [] : getFallbackChain(this.env)).map(entry => ({
      ...entry, credentials: resolveFailoverProvider(entry.provider, entry.model, this.env),
    }));
    this.fallbackIndex = 0;
    // Thread the requested model into detection so provider follows the model
    // per-call (per-call multi-provider routing) when its auth is available.
    const detected = detectProvider(config.apiKey, config.model ?? this.env["ZERO_MODEL"], this.env, config.provider as ApiProvider | undefined);
    this.provider = detected.provider;
    this.apiKey = detected.apiKey;
    this.baseUrl = detected.baseUrl;
    this.wireApi = detected.wireApi;
    // Clear any prior codex auth so a switch away from ChatGPT Codex cannot
    // carry a stale OAuth state; re-resolve only when the new route needs it.
    this.codexAuthState = undefined;
    if (!this.workbenchProviderProxy && (this.provider === "chatgpt-codex" || this.fallbackChain.some(entry => entry.provider === "chatgpt-codex"))) {
      if (readChatGptCodexEnv(this.env) || readChatGptCodexAuthFile(this.env)) {
        this.codexAuthState = resolveChatGptCodexAuthState(this.env);
      }
    }
    this.reasoningEffort = this.env["ZERO_REASONING_EFFORT"] ?? detected.reasoningEffort;
    // `compact_threshold` has an API minimum of 1000; clamp rather than send a
    // value the server will reject on the hot path of every request.
    this.serverCompactionTokens = config.serverCompactionTokens !== undefined
      ? Math.max(1000, config.serverCompactionTokens)
      : undefined;
    const requestedModel = config.model ?? this.env["ZERO_MODEL"];
    // "free" is a special alias for the free OpenRouter model
    if (requestedModel === "free" && this.provider === "openrouter") {
      this.model = FREE_OPENROUTER_MODEL;
    } else {
      this.model = requestedModel ?? detected.defaultModel;
    }
    // Strip each provider's own routing prefix (`opencode/<id>`,
    // `openrouter/<vendor>/<model>`) once the
    // provider is selected so the endpoint receives the canonical catalog id;
    // sending a prefixed id verbatim 400s with "not a valid model ID".
    this.model = normalizeModelForProvider(this.provider, this.model);

    // These deployments reject function tools plus reasoning_effort on
    // /chat/completions. The Responses endpoint supports the agent loop, so
    // upgrade only the exact provider/model pairs rather than changing every
    // OpenAI-compatible deployment's requested wire API.
    this.applyModelWireApi();

    // Fire-and-forget startup banner. For Azure, this probes `/models`
    // once for the x-ms-region header so operators can see where their
    // traffic physically lands (data-residency transparency). The probe
    // is cached and tolerant of failures — never blocks the main path.
    // Skip entirely when no key is configured (the diagnostics path will
    // surface the missing-key error to the user instead).
    if (this.apiKey && !this.env["ZERO_SUPPRESS_PROVIDER_STARTUP_LOG"]) {
      void logProviderStartup(
        this.provider,
        this.providerLabel,
        this.baseUrl,
        this.model,
        this.wireApi,
        this.apiKey,
      ).catch(() => {
        // Swallow — startup logging must never abort runtime init.
      });
    }
  }

  private readonly accessProgramObservation = new AsyncLocalStorage<{ confirmed?: AccessProgramMetadata["confirmed"] }>();
  private get observedAccessProgram(): AccessProgramMetadata["confirmed"] { return this.accessProgramObservation.getStore()?.confirmed; }
  private set observedAccessProgram(value: AccessProgramMetadata["confirmed"]) { const observation = this.accessProgramObservation.getStore(); if (observation) observation.confirmed = value; }

  private assertAccessProgramRoute(): void { assertAccessProgramRoute.call(this.accessProgramRouteView()); }

  /** Snapshot of the fields the extracted wire-shaping helpers read; they never receive the runtime itself. */
  private wireView(): WireView {
    return wireView({ provider: this.provider, model: this.model, apiKey: this.apiKey, baseUrl: this.baseUrl, wireApi: this.wireApi, reasoningEffort: this.reasoningEffort });
  }

  private diagnosticsView(): DiagnosticsView {
    return { apiKey: this.apiKey, provider: this.provider, providerLabel: this.providerLabel, noKeyError, env: this.env, azureConfig: this.azureConfig, config: this.config };
  }

  private accessProgramRouteView(): AccessProgramRouteView {
    return { config: this.config, provider: this.provider, baseUrl: this.baseUrl, wireApi: this.wireApi, codexAuthState: this.codexAuthState, siwcConnection: this.siwcConnection, grantedProviderTransport: this.grantedProviderTransport, workbenchProviderProxy: this.workbenchProviderProxy };
  }

  private accessProgramSelectionEpoch = 0;
  private lastAccessProgramReceipt?: AccessProgramMetadata;

  private retainAccessProgramReceipt(epoch: number): void {
    if (epoch !== this.accessProgramSelectionEpoch || this.config.cyberAccessProgram === undefined) return;
    const metadata: AccessProgramMetadata = { requested: this.config.cyberAccessProgram, ...(this.observedAccessProgram ? { confirmed: this.observedAccessProgram } : {}) };
    this.lastAccessProgramReceipt = metadata;
    this.config.onAccessProgram?.(metadata);
  }

  /** Idle-boundary selection change; never rediscover a provider or account. */
  setCyberAccessProgram(value: RuntimeConfig["cyberAccessProgram"] | null): void {
    const previous = this.config;
    this.config = { ...previous, ...(value === null ? {} : { provider: this.provider }), cyberAccessProgram: value ?? undefined };
    try { this.assertAccessProgramRoute(); }
    catch (error) { this.config = previous; throw error; }
    this.accessProgramSelectionEpoch++;
    this.lastAccessProgramReceipt = undefined;
  }

  getCyberAccessProgram(): RuntimeConfig["cyberAccessProgram"] { return this.config.cyberAccessProgram; }

  cyberAccessProgramConfiguration(): { confirmed?: NonNullable<RuntimeConfig["cyberAccessProgram"]>; requested?: NonNullable<RuntimeConfig["cyberAccessProgram"]>; options: NonNullable<RuntimeConfig["cyberAccessProgram"]>[]; unavailableReason?: string } {
    const previous = this.config;
    try {
      this.config = { ...previous, provider: this.provider, cyberAccessProgram: previous.cyberAccessProgram ?? "standard" };
      this.assertAccessProgramRoute();
      return { ...(previous.cyberAccessProgram ? { requested: previous.cyberAccessProgram } : {}), ...(this.lastAccessProgramReceipt?.requested === previous.cyberAccessProgram && this.lastAccessProgramReceipt?.confirmed ? { confirmed: this.lastAccessProgramReceipt.confirmed } : {}), options: ["standard", "daybreak_blue", "daybreak_red"] };
    } catch (error) {
      return { options: [], unavailableReason: error instanceof Error ? error.message : "Unsupported runtime route" };
    } finally { this.config = previous; }
  }

  private observeAccessProgram(response: unknown): void {
    const value = (response as { access_programs?: { cyber?: unknown } } | undefined)?.access_programs?.cyber;
    if (value === "standard" || value === "daybreak_blue" || value === "daybreak_red") this.observedAccessProgram = value;
  }

  /**
   * Host-only secret export for a private worker pipe; never a public runtime snapshot.
   * After OAuth rotation, replacement workers need the child's updated binding
   * (or explicit reconnect), never the parent's stale pre-worker token snapshot.
   */
  exportPrivateWorkerBinding(): PrivateWorkerRuntimeBinding {
    if (this.config.onAccessProgram) throw new Error("Access program callback requires in-process execution; cannot serialize to a host worker.");
    if (this.siwcConnection || this.grantedProviderTransport || this.workbenchProviderProxy) {
      throw new Error("This connection requires an in-process transport and cannot be moved to a host worker.");
    }
    if (this.codexAuthState?.inflightRefresh) {
      throw new Error("Wait for connection refresh to finish before starting the host worker.");
    }
    const identity = this.connectionIdentity();
    if (!identity) throw new Error("The selected runtime has no captured connection identity.");
    // Retain provider/routing settings for approved child models. Host execution
    // variables (PATH, HOME, NODE_OPTIONS, shell hooks) never cross this boundary.
    const env = Object.fromEntries(Object.entries(this.env).filter((entry): entry is [string, string] =>
      entry[1] !== undefined && /^(?:(?:OPENAI|OPENROUTER|ANTHROPIC|AZURE_OPENAI|DEEPSEEK|Z_AI|KIMI|QWEN|XAI|OPENCODE|TOGETHER|GMI)_|ZERO_(?:CHATGPT_|LLM_|REASONING_|REGION_OVERRIDE$|ZAI_THINKING_BUDGET$|MODEL$|SELECTED_PROVIDER$|FORCE_PROVIDER$|PROVIDER$|REQUIRE_|SUPPRESS_PROVIDER_STARTUP_LOG$|CODEX_AUTH_JSON_PATH$))/.test(entry[0])));
    const config: RuntimeConfig = { type: "api", timeout: this.config.timeout,
      provider: this.provider, model: this.model, cyberAccessProgram: this.config.cyberAccessProgram, ...this.modelSelection() };
    const { inflightRefresh: _codexRefresh, ...codexAuthState } = this.codexAuthState ?? {};
    return structuredClone({ config, env, provider: this.provider, apiKey: this.apiKey,
      baseUrl: this.baseUrl, model: this.model, wireApi: this.wireApi,
      reasoningEffort: this.reasoningEffort, azureConfig: this.azureConfig,
      serverCompactionTokens: this.serverCompactionTokens,
      ...(this.codexAuthState ? { codexAuthState: codexAuthState as PrivateWorkerRuntimeBinding["codexAuthState"] } : {}),
      fallbackChain: this.fallbackChain, fallbackIndex: this.fallbackIndex, identity, opencodeConversationId: this.opencodeConversationId,
      ...(this.lastAccessProgramReceipt ? { accessProgramReceipt: this.lastAccessProgramReceipt } : {}) });
  }

  /** Rehydrate a trusted private-pipe binding without auth discovery or ambient defaults. */
  static fromPrivateWorkerBinding(binding: PrivateWorkerRuntimeBinding): LlmApiRuntime {
    const sealed = structuredClone(binding);
    if (!/^ses_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(sealed.opencodeConversationId) || !sealed.identity || sealed.config.type !== "api" || sealed.config.model !== sealed.model || sealed.config.provider !== sealed.provider || !Number.isFinite(sealed.config.timeout) || sealed.config.timeout <= 0) {
      throw new Error("Invalid host worker runtime binding.");
    }
    // The inherited constructor copies an existing connection; unlike root
    // construction it never reads auth files, current environment or defaults.
    const donor = Object.assign(Object.create(LlmApiRuntime.prototype) as LlmApiRuntime, sealed);
    const runtime = new LlmApiRuntime(sealed.config, donor);
    Object.defineProperty(runtime, "opencodeConversationId", { value: sealed.opencodeConversationId });
    runtime.config = { ...sealed.config, agentModels: Object.freeze({ ...sealed.config.agentModels }) };
    runtime.env = Object.freeze({ ...sealed.env });
    runtime.fallbackChain = sealed.fallbackChain;
    runtime.fallbackIndex = sealed.fallbackIndex;
    runtime.assertAccessProgramRoute();
    if (sealed.accessProgramReceipt) {
      const receipt = sealed.accessProgramReceipt;
      if (receipt.requested !== runtime.config.cyberAccessProgram || (receipt.confirmed !== undefined && !["standard", "daybreak_blue", "daybreak_red"].includes(receipt.confirmed))) throw new Error("Invalid worker access program receipt.");
      runtime.lastAccessProgramReceipt = receipt;
    }
    if (runtime.connectionIdentity() !== sealed.identity) throw new Error("Host worker connection identity does not match the captured session.");
    return runtime;
  }

  /** Apply a private worker checkpoint only to the same live account/selection.
   * The host must additionally verify its session/worker epoch before calling. */
  applyPrivateWorkerBinding(binding: PrivateWorkerRuntimeBinding, options?: { replaceSelection: true }): void {
    const candidate = LlmApiRuntime.fromPrivateWorkerBinding(binding);
    if (!options?.replaceSelection && (candidate.connectionIdentity() !== this.connectionIdentity() || candidate.provider !== this.provider || candidate.model !== this.model || candidate.config.cyberAccessProgram !== this.config.cyberAccessProgram || candidate.opencodeConversationId !== this.opencodeConversationId)) {
      throw new Error("Worker checkpoint does not match the current session connection and model.");
    }
    if (this.siwcConnection || this.grantedProviderTransport || this.workbenchProviderProxy) throw new Error("This connection cannot accept a host worker checkpoint.");
    if (options?.replaceSelection) {
      Object.defineProperty(this, "opencodeConversationId", { value: candidate.opencodeConversationId });
      this.config = candidate.config;
      this.provider = candidate.provider;
      this.model = candidate.model;
      this.reasoningEffort = candidate.reasoningEffort;
      this.serverCompactionTokens = candidate.serverCompactionTokens;
      this.accessProgramSelectionEpoch++;
      this.requestAdmission = undefined;
      this.requestAdmissionIdentity = undefined;
    }
    this.lastAccessProgramReceipt = candidate.lastAccessProgramReceipt;
    this.env = candidate.env;
    this.apiKey = candidate.apiKey;
    this.baseUrl = candidate.baseUrl;
    this.wireApi = candidate.wireApi;
    this.codexAuthState = candidate.codexAuthState;
    this.azureConfig = candidate.azureConfig;
    this.fallbackChain = candidate.fallbackChain;
    this.fallbackIndex = candidate.fallbackIndex;
  }

  /** Non-secret identity for preferences scoped to the captured connection. */
  connectionIdentity(): string | undefined {
    if (this.siwcConnection) return createHash("sha256").update(JSON.stringify(["chatgpt-plan", this.siwcConnection.accountId, this.siwcConnection.clientId, this.siwcConnection.hostId])).digest("hex");
    if (this.grantedProviderTransport) return this.grantedProviderTransport.identity;
    let identity: readonly string[];
    if (this.provider === "chatgpt-codex") {
      const state = this.codexAuthState;
      if (!state) return undefined;
      if (state.accountId) {
        identity = [this.provider, "account", state.accountId];
      } else {
        const credential = state.refreshToken || state.accessToken;
        if (!credential) return undefined;
        identity = [this.provider, "credential", credential];
      }
    } else {
      if (!this.apiKey) return undefined;
      identity = [this.provider, this.baseUrl, this.apiKey];
    }
    return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  }

  /** Documented effort controls only on routes which send Responses reasoning. */
  reasoningConfiguration(): { effort: string; options: string[] } | null {
    if (this.wireApi !== "responses" || !["openai", "azure", "chatgpt-codex", "chatgpt-plan"].includes(this.provider)) return null;
    // https://developers.openai.com/api/docs/guides/latest-model
    const model = this.model.replace(/^openai\//, "");
    let options: string[];
    if (/^gpt-(?:6-astra|6\.1-sol)(?:-20\d\d-\d\d-\d\d)?$/.test(model)) options = ["low", "medium", "high", "xhigh", "max"];
    else if (/^gpt-(?:6-sol|6-luna|5\.6(?:-sol|-terra|-luna)?)(?:-20\d\d-\d\d-\d\d)?$/.test(model)) options = ["none", "low", "medium", "high", "xhigh", "max"];
    else return null;
    const effort = this.reasoningEffort ?? defaultReasoningEffort(this.model) ?? "medium";
    // Do not disguise an existing unsupported custom configuration as a choice.
    return options.includes(effort) ? { effort, options } : null;
  }

  /** Apply an effort for subsequent requests and same-model worker forks. */
  setReasoningEffort(effort: string): void {
    const configuration = this.reasoningConfiguration();
    if (!configuration || !configuration.options.includes(effort)) throw new Error("This reasoning effort is not supported by the selected model and connection.");
    this.reasoningEffort = effort;
  }

  /** Discover models using this runtime's captured account, including after a separate login changes. */
  async codexModelCatalog(signal?: AbortSignal): Promise<CodexCatalogModel[]> {
    if (this.workbenchProviderProxy) {
      signal?.throwIfAborted();
      return [{ id: this.workbenchProviderProxy.model }];
    }
    const state = this.codexAuthState;
    if (this.provider !== "chatgpt-codex" || !state) throw new Error("No active Codex subscription");
    const { loadCodexModelCatalog } = await import("../codex-models.js");
    return loadCodexModelCatalog({ signal, resolveCredentials: () => refreshChatGptCodexAuthState(state) });
  }

  /** Discover endpoint inventory. */
  async availableModelCatalog(signal?: AbortSignal): Promise<Array<{ id: string; contextTokens?: number; source?: "catalog" }>> {
    if (this.provider === "chatgpt-plan") {
      if (!this.siwcConnection) throw new Error("ChatGPT plan connection is unavailable");
      return (await listSiwcModels(this.siwcConnection, fetch, signal)).map(model => ({ id: model.slug, source: "catalog" as const }));
    }
    if (this.provider === "chatgpt-codex") return this.codexModelCatalog(signal);
    const { discoverProviderModels } = await import("../provider-model-discovery.js");
    // Discovery uses the same resolved endpoint and credential snapshot as inference.
    return discoverProviderModels({ provider: this.provider, baseUrl: this.baseUrl,
      headers: await this.ensureFreshHeaders(), signal,
      ...(this.provider === "together" && this.env["TOGETHER_MODEL_LIST"]?.trim().toLowerCase() === "all" ? { listAll: true } : {}) });
  }

  /** Host-only inference grant bound to this captured account, including after
   * later logins or runtime reconfiguration. Never serialize the closure or
   * its result into guest admission, workspace files or environment. */
  workbenchCredentialResolver(): () => Promise<{ accessToken: string; accountId?: string }> {
    if (this.workbenchProviderProxy) {
      throw new Error("Host workbench credential broker requires a captured provider credential");
    }
    if (this.provider === "chatgpt-codex") {
      const state = this.codexAuthState;
      if (!state) throw new Error("Host workbench credential broker requires a captured chatgpt-codex account");
      return () => refreshChatGptCodexAuthState(state);
    }
    if (this.provider === "chatgpt-plan") {
      throw new Error("Host workbench credential broker does not support chatgpt-plan SIWC credentials");
    }
    if (this.provider === "bedrock") {
      throw new Error("Host workbench credential broker does not support bedrock; AWS credentials stay on the host SDK path");
    }
    if (this.provider === "azure" && this.apiKey === AZURE_ENTRA_PLACEHOLDER) {
      const tokens = this.entraTokens;
      if (!tokens) throw new Error("Host workbench credential broker requires a captured Azure Entra token source");
      return async () => ({ accessToken: await tokens.getToken(), accountId: "entra" });
    }
    const apiKey = this.apiKey;
    if (!apiKey || apiKey === WORKBENCH_CREDENTIAL_PLACEHOLDER) {
      throw new Error(`Host workbench credential broker requires a captured ${this.provider} credential`);
    }
    return async () => ({ accessToken: apiKey });
  }

  /** Host-resolved upstream route for the provider broker. Never serialize into guest admission. */
  workbenchBrokerRoute(): { baseUrl: string; wireApi: WireApi } {
    if (this.workbenchProviderProxy) throw new Error("Host workbench credential broker requires a captured provider credential");
    if (this.provider === "chatgpt-codex") return { baseUrl: CODEX_API_ENDPOINT, wireApi: "responses" };
    if (!this.baseUrl || this.baseUrl.includes("provider-relay.invalid") || this.baseUrl.startsWith("http://127.0.0.1")) {
      throw new Error("Host workbench credential broker requires a captured upstream base URL");
    }
    return { baseUrl: this.baseUrl, wireApi: this.wireApi };
  }


  /**
   * Mutate the live selection in place so the NEXT turn (the engine reads
   * `config.runtime` per turn) and the NEXT `forkForSubagent` pick up the new
   * model / provider / role map with zero session teardown. Undefined fields
   * preserve the current state, except a provider change resets an omitted model.
   */
  useGrantedProviderTransport(transport: NonNullable<RuntimeConfig["providerTransport"]>, selection: { model?: string; agentModels?: Record<string, string>; singleModel?: boolean; autoRoute?: boolean } = {}): void {
    this.applyConfiguration({ ...this.config, apiKey: undefined, env: {}, providerTransport: transport, provider: transport.provider, model: selection.model ?? this.model, ...selection });
  }

  reconfigure(sel: {
    cyberAccessProgram?: RuntimeConfig["cyberAccessProgram"] | null;
    siwcConnection?: SiwcConnection;
    model?: string;
    provider?: string;
    agentModels?: Record<string, string>;
    singleModel?: boolean;
    autoRoute?: boolean;
    env?: NodeJS.ProcessEnv;
  }): void {
    const snapshot = Object.getOwnPropertyDescriptors(this);
    try {
      if (sel.cyberAccessProgram !== undefined) this.config = { ...this.config, cyberAccessProgram: sel.cyberAccessProgram ?? undefined };
      this.reconfigureSelection(sel);
      this.assertAccessProgramRoute();
      this.accessProgramSelectionEpoch++;
      this.lastAccessProgramReceipt = undefined;
    } catch (error) {
      for (const key of Object.keys(this)) if (!(key in snapshot)) delete (this as unknown as Record<string, unknown>)[key];
      Object.defineProperties(this, snapshot);
      throw error;
    }
  }

  private reconfigureSelection(sel: {
    cyberAccessProgram?: RuntimeConfig["cyberAccessProgram"] | null;
    siwcConnection?: SiwcConnection;
    model?: string;
    provider?: string;
    agentModels?: Record<string, string>;
    singleModel?: boolean;
    autoRoute?: boolean;
    env?: NodeJS.ProcessEnv;
  }): void {
    if (this.grantedProviderTransport && ((sel.provider && sel.provider !== this.grantedProviderTransport.provider) || (sel.model && !this.grantedProviderTransport.models.includes(sel.model)) || Object.values(sel.agentModels ?? {}).some(model => model !== "auto" && !this.grantedProviderTransport!.models.includes(model)))) throw new Error("Selection is outside the explicit provider transport grant");
    if (this.siwcConnection && sel.siwcConnection &&
        (sel.siwcConnection.accountId !== this.siwcConnection.accountId || sel.siwcConnection.clientId !== this.siwcConnection.clientId || sel.siwcConnection.hostId !== this.siwcConnection.hostId)) {
      throw new Error("Changing the ChatGPT plan account requires a new chat runtime");
    }
    const providerChanged = sel.provider !== undefined && sel.provider !== this.provider;

    if (providerChanged) {
      // Full re-detection against the (optionally new) account, reusing the
      // exact constructor path. Preserve singleModel/autoRoute, but never
      // carry the previous provider's model or explicit apiKey to a new connection.
      // Credentials come from the (possibly refreshed) environment.
      const merged: RuntimeConfig = {
        ...this.config,
        apiKey: undefined,
        siwcConnection: sel.provider === "chatgpt-plan" ? sel.siwcConnection : undefined,
        provider: (sel.provider ?? this.provider) as RuntimeConfig["provider"],
        model: sel.model,
        // Role pins name models of the previous provider; a new connection never inherits them.
        agentModels: sel.agentModels ?? {},
        ...(sel.singleModel !== undefined ? { singleModel: sel.singleModel } : {}),
        ...(sel.autoRoute !== undefined ? { autoRoute: sel.autoRoute } : {}),
        ...(sel.env !== undefined ? { env: sel.env as Record<string, string> } : {}),
      };
      this.applyConfiguration(merged);
      return;
    }

    // No provider change beyond here.
    // agentModels / singleModel affect only future forkForSubagent — no
    // provider work. Re-freeze a replacement map to keep this.config immutable.
    if (sel.agentModels !== undefined) {
      this.config = { ...this.config, agentModels: Object.freeze({ ...sel.agentModels }) };
    }
    if (sel.singleModel !== undefined) {
      this.config = { ...this.config, singleModel: sel.singleModel };
    }
    if (sel.autoRoute !== undefined) {
      this.config = { ...this.config, autoRoute: sel.autoRoute };
    }

    // Same-provider model change: re-run model/wire-api resolution exactly like
    // the fork `modelChanged` branch.
    if (sel.model !== undefined) {
      const model = normalizeModelForProvider(this.provider, sel.model);
      if (model !== this.model) {
        this.model = model;
        this.config = { ...this.config, model };
        if (this.provider === "opencode") this.wireApi = opencodeWireApiForModel(model);
        if (this.provider === "openai") this.wireApi = openAICompatibleWireApi(this.env, "OPENAI_WIRE_API");
        if (this.provider === "azure") this.wireApi = openAICompatibleWireApi(this.env, "AZURE_OPENAI_WIRE_API", this.azureConfig.wireApi);
        this.applyModelWireApi();
        this.reasoningEffort = undefined;
      }
    }
  }

  /** Explicit idle-boundary reconnect; ordinary model picks retain captured credentials. */
  refreshConnection(env: NodeJS.ProcessEnv): void {
    const effort = this.reasoningEffort;
    this.applyConfiguration({ ...this.config, apiKey: undefined,
      provider: this.provider as RuntimeConfig["provider"], model: this.model,
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    });
    this.reasoningEffort = effort;
  }

  /** Modern OpenAI tool calls use Responses, shared by roots and forks. */
  private applyModelWireApi(): void {
    const normalizedModel = this.model.toLowerCase();
    if (this.wireApi === "chat_completions" &&
      ((this.provider === "azure" && normalizedModel === "gpt-5.6-sol") ||
       (this.provider === "openai" &&
         (normalizedModel === "gpt-5.6-luna" || /^gpt-(?:[6-9]|\d{2,})(?:[-.]|$)/.test(normalizedModel))))) {
      this.wireApi = "responses";
    }
  }

  /** Isolated child inference, bound to this runtime's resolved account and route. */
  /**
   * Providers whose credentials are present in THIS runtime's environment
   * (`this.env`, never process-global). A provider counts as accessible iff
   * `resolveFailoverProvider` — the same auth-presence check the cross-provider
   * failover chain uses — including auth-only providers (chatgpt-codex OAuth).
   */
  accessibleProviders(): ApiProvider[] {
    if (this.siwcConnection) return ["chatgpt-plan"];
    if (this.grantedProviderTransport) return [this.grantedProviderTransport.provider];
    if (this.workbenchProviderProxy) return [this.workbenchProviderProxy.provider];
    const out: ApiProvider[] = [];
    for (const provider of Object.keys(DEFAULT_PROVIDER_MODELS) as ApiProvider[]) {
      const probeModel = DEFAULT_PROVIDER_MODELS[provider] || "probe";
      if (resolveFailoverProvider(provider, probeModel, this.env)) out.push(provider);
    }
    return out;
  }

  /**
   * A concrete, reachable model id per accessible provider (its catalog default)
   * plus the currently-resolved model. This is the read-only roster the
   * orchestrator can be shown so it names a model under an "auto" role that is
   * actually reachable; the fork guard independently accepts any model whose
   * provider has creds, so this is a helpful starting set, not the whole bound.
   */
  accessibleModels(): string[] {
    if (this.grantedProviderTransport) return [...this.grantedProviderTransport.models];
    if (this.workbenchProviderProxy) return [this.workbenchProviderProxy.model];
    const models = new Set<string>();
    if (this.model) models.add(this.model);
    for (const provider of this.accessibleProviders()) {
      const def = DEFAULT_PROVIDER_MODELS[provider];
      if (def) models.add(def);
    }
    return [...models];
  }

  /**
   * Whether `model` routes to a provider whose credentials are present. Uses the
   * same per-call `providerForModel` routing the runtime uses everywhere (which
   * returns a provider only when its key is present), with the concrete
   * accessible defaults as a fallback for ids the router does not pattern-match.
   */
  private isModelAccessible(model: string): boolean {
    if (this.grantedProviderTransport) return this.grantedProviderTransport.models.includes(model);
    if (this.workbenchProviderProxy) return this.accessibleModels().includes(model);
    if (providerForModel(model, this.env) !== undefined) return true;
    return this.accessibleModels().includes(model);
  }

  async forkForSubagent(timeoutMs: number, selection?: SubagentModelSelection): Promise<LlmApiRuntime> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error("Subagent timeout must be a positive finite number");
    }
    const roleModel = selection?.role !== undefined && this.config.agentModels &&
      Object.hasOwn(this.config.agentModels, selection.role)
      ? this.config.agentModels[selection.role]
      : undefined;
    // AUTO-ROUTING: a role pinned to the "auto" sentinel — or ANY role left
    // unmapped when RuntimeConfig.autoRoute is on — lets the orchestrator pick
    // the model, bounded to what is reachable. "auto" is a sentinel, never a
    // real model id, so it must not flow into the selected model.
    const autoInEffect = roleModel === AUTO_MODEL_SENTINEL ||
      (this.config.autoRoute === true && roleModel === undefined);
    const configuredModel = roleModel === AUTO_MODEL_SENTINEL ? undefined : roleModel;
    const selectedModel = this.config.singleModel
      ? this.model
      : selection?.model ?? configuredModel ?? this.model;
    if (typeof selectedModel !== "string" || !selectedModel.trim()) {
      throw new Error("Subagent model must be a non-empty model ID");
    }
    const model = selectedModel === this.model ? this.model : normalizeModelForProvider(this.provider, selectedModel);
    // Operator-approved allowlist: the parent's own model, or any FIXED pin in
    // agentModels (the "auto" sentinel is not a real pin, so it is excluded).
    const approvedByAllowlist = model === this.model || Object.values(this.config.agentModels ?? {}).some(
      id => id !== AUTO_MODEL_SENTINEL && normalizeModelForProvider(this.provider, id) === model,
    );
    // Auto WIDENS the guard to also accept any model whose provider has creds;
    // it never lets an unreachable model through. singleModel still forces the
    // parent model above, so it is always approved via the allowlist branch.
    const approved = approvedByAllowlist || (autoInEffect && this.isModelAccessible(selectedModel));
    if (!approved) {
      throw new Error(
        autoInEffect
          ? `Subagent model "${selectedModel}" is not reachable: its provider has no configured credentials.`
          : `Subagent model "${selectedModel}" is not operator-approved. Configure agentModels before selecting it.`,
      );
    }
    // Pass the selection, not its normalized comparison key: the inherited
    // constructor normalizes changed selections once. Unchanged native IDs stay intact.
    const child = new LlmApiRuntime({ type: "api", timeout: timeoutMs, model: selectedModel }, this);
    return child;
  }


  /**
   * A hard dollar ceiling needs a provider-enforced bound on the next response.
   * ChatGPT Codex OAuth rejects `max_output_tokens`, so it cannot support that
   * contract; callers must fail closed before making a metered comparison call.
   */
  private completionLimit(): number {
    return completionTokenLimit(this.env);
  }

  get outputTokenLimit(): number | undefined {
    return this.provider === "chatgpt-codex" || this.provider === "chatgpt-plan" ? undefined : this.completionLimit();
  }

  private get isOpenAICompat(): boolean { return isOpenAICompat.call(this.wireView()); }

  private get isAnthropicWire(): boolean { return isAnthropicWire.call(this.wireView()); }

  private get isGoogleWire(): boolean { return isGoogleWire.call(this.wireView()); }

  /** Published Go metadata only; no discovery, credential refresh, or capacity probe. */
  publishedContextWindowTokens(): number | undefined {
    if (this.provider !== "openai" && this.provider !== "opencode") return undefined;
    try { return publishedOpenCodeGoContext(new URL(this.baseUrl), this.model); }
    catch { return undefined; }
  }

  /**
   * The resolved model id this runtime will actually call — the requested
   * model when one was picked, otherwise the provider's detected default.
   * Surfaced so the pipeline can stamp the engine-resolved model on
   * `scan_completed` (CI review scans are dispatched with no model pick, so
   * this is the only place the concrete id exists).
   */
  resolvedModel(): string {
    return this.model;
  }

  /** JSON-safe routing policy, not the runtime's private environment or configuration. */
  modelSelection(): { agentModels: Record<string, string>; singleModel: boolean; autoRoute: boolean } {
    return {
      agentModels: { ...this.config.agentModels },
      singleModel: this.config.singleModel === true,
      autoRoute: this.config.autoRoute === true,
    };
  }

  resolvedProvider(): string {
    return this.provider;
  }

  /** Price discovered IDs on their actual route without changing the wire model. */
  resolvedPricingModel(): string {
    if (this.provider === "chatgpt-codex") return this.model;
    if (this.pricingModelSource !== this.model || this.pricingProviderSource !== this.provider) {
      this.pricingModelSource = this.model;
      this.pricingProviderSource = this.provider;
      this.pricingModelKey = `${this.provider}/${this.model}`;
    }
    return this.pricingModelKey;
  }

  private buildHeaders(): Record<string, string> { return buildHeaders.call(this.wireView()); }

  /**
   * For the chatgpt-codex provider, decorate the headers with the
   * freshly-refreshed OAuth bearer + `ChatGPT-Account-Id` + a
   * stable `session_id` (opencode codex.ts:614 — used by Codex
   * backend for request correlation + rate-limit attribution +
   * prompt-cache affinity). For every other provider it's a no-op
   * that returns the stock headers unchanged. Caller MUST await
   * this before the fetch — that's where token refresh actually
   * happens.
   *
   * session_id is process-stable (PROCESS_SESSION_ID, randomised
   * once at module load). A @0/cli invocation = one scan = one
   * session, so the process-lifetime constant is the right
   * granularity. If we ever want per-scan ids inside a long-lived
   * controller process, add a setter on the runtime; for now this
   * matches how the CLI is actually invoked.
   */
  private async ensureFreshHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
    const base = this.buildHeaders();
    // Go is also configured as an OpenAI-compatible custom endpoint. Select
    // protocol headers by the actual destination, never a provider display name.
    // https://opencode.ai/docs/console/harnesses#sessions
    const destination = new URL(this.baseUrl);
    if (isOpenCodeGoEndpoint(destination)) {
      base["x-opencode-session"] = this.opencodeConversationId;
      base["User-Agent"] = `0/${VERSION}`;
    }
    if (this.provider === "chatgpt-plan") {
      if (!this.siwcConnection) throw new Error("ChatGPT plan connection is unavailable");
      return siwcHeaders(this.siwcConnection, signal);
    }
    if (this.provider === "azure" && azureEntraEnabled(this.env)) {
      assertAzureEntraEndpoint(this.baseUrl);
      this.entraTokens ??= createAzureEntraTokenProvider({ env: this.env });
      delete base["api-key"];
      base["Authorization"] = `Bearer ${await this.entraTokens.getToken(signal)}`;
      return base;
    }
    if (this.provider !== "chatgpt-codex") return base;
    if (!this.codexAuthState) throw new Error("ChatGPT Codex auth: no credential captured for this runtime");
    const { accessToken, accountId } = await refreshChatGptCodexAuthState(this.codexAuthState);
    base["Authorization"] = `Bearer ${accessToken}`;
    if (accountId) base["ChatGPT-Account-Id"] = accountId;
    base["session_id"] = PROCESS_SESSION_ID;
    // SSE accept header — 0's existing code uses fetch with raw
    // body so the AI SDK doesn't set this for us. Codex backend
    // streams via SSE; without an explicit Accept header some
    // intermediate CDN can downgrade to non-streaming + buffer the
    // whole response. Set it everywhere for chatgpt-codex.
    base["Accept"] = "text/event-stream";
    return base;
  }

  private buildUrl(): string { return buildUrl.call(this.wireView()); }

  private get maxTokensParamKey(): "max_tokens" | "max_completion_tokens" { return maxTokensParamKey.call(this.wireView()); }

  private anthropicThinkingField(): Record<string, unknown> { return anthropicThinkingField.call(this.wireView()); }

  private googleContents(messages: NativeMessage[]): Array<Record<string, unknown>> { return googleContents.call(this.wireView(), messages); }

  private logCacheUsage(usage: NativeRuntimeResult["usage"]): void { logCacheUsage.call(this.diagnosticsView(), usage); }

  private get providerLabel(): string { return providerLabel.call({ provider: this.provider }); }

  private noKeyError(): string { return noKeyError(); }

  getConfigurationDiagnostics(): ApiRuntimeDiagnostics { return getConfigurationDiagnostics.call(this.diagnosticsView()); }

  /** Live view of the state the extracted admission, failover and retry code reads and writes. */
  private requestHost(): RequestHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const rt = this;
    const host: RequestHost = {
      get config() { return rt.config; },
      get env() { return rt.env; },
      get provider() { return rt.provider; }, set provider(v) { rt.provider = v; },
      get apiKey() { return rt.apiKey; }, set apiKey(v) { rt.apiKey = v; },
      get baseUrl() { return rt.baseUrl; }, set baseUrl(v) { rt.baseUrl = v; },
      get model() { return rt.model; }, set model(v) { rt.model = v; },
      get wireApi() { return rt.wireApi; }, set wireApi(v) { rt.wireApi = v; },
      get requestAdmission() { return rt.requestAdmission; }, set requestAdmission(v) { rt.requestAdmission = v; },
      get requestAdmissionIdentity() { return rt.requestAdmissionIdentity; }, set requestAdmissionIdentity(v) { rt.requestAdmissionIdentity = v; },
      get siwcConnection() { return rt.siwcConnection; },
      get siwcModels() { return rt.siwcModels; }, set siwcModels(v) { rt.siwcModels = v; },
      get grantedProviderTransport() { return rt.grantedProviderTransport; },
      get workbenchProviderProxy() { return rt.workbenchProviderProxy; },
      get fallbackChain() { return rt.fallbackChain; },
      get fallbackIndex() { return rt.fallbackIndex; }, set fallbackIndex(v) { rt.fallbackIndex = v; },
      get providerLabel() { return rt.providerLabel; },
      assertAccessProgramRoute: () => rt.assertAccessProgramRoute(),
      buildUrl: () => rt.buildUrl(),
      ensureFreshHeaders: (signal) => rt.ensureFreshHeaders(signal),
      gatewayRequestAdmission: (signal) => gatewayRequestAdmission.call(host, signal),
      _tryFailover: (reason) => _tryFailover.call(host, reason),
    };
    return host;
  }

  private streamView(): StreamView {
    return {
      providerLabel: this.providerLabel, provider: this.provider, model: this.model, wireApi: this.wireApi,
      observeAccessProgram: (response) => this.observeAccessProgram(response),
      cancelledResult: (start) => this.cancelledResult(start),
    };
  }

  private executionHost(): NativeExecutionHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const rt = this;
    return {
      get config() { return rt.config; },
      get env() { return rt.env; },
      get provider() { return rt.provider; },
      get apiKey() { return rt.apiKey; },
      get model() { return rt.model; },
      get wireApi() { return rt.wireApi; },
      get reasoningEffort() { return rt.reasoningEffort; },
      get serverCompactionTokens() { return rt.serverCompactionTokens; },
      get siwcConnection() { return rt.siwcConnection; },
      get grantedProviderTransport() { return rt.grantedProviderTransport; },
      get workbenchProviderProxy() { return rt.workbenchProviderProxy; },
      get providerLabel() { return rt.providerLabel; },
      get isOpenAICompat() { return rt.isOpenAICompat; },
      get isGoogleWire() { return rt.isGoogleWire; },
      get isAnthropicWire() { return rt.isAnthropicWire; },
      get maxTokensParamKey() { return rt.maxTokensParamKey; },
      completionLimit: () => rt.completionLimit(),
      anthropicThinkingField: () => rt.anthropicThinkingField(),
      googleContents: (messages) => rt.googleContents(messages),
      noKeyError: () => rt.noKeyError(),
      observeAccessProgram: (parsedBody) => rt.observeAccessProgram(parsedBody),
      logCacheUsage: (usage) => rt.logCacheUsage(usage),
      postWithRetry: (bodyFactory, signal, abort) => rt.postWithRetry(bodyFactory, signal, abort),
      consumeResponsesStream: (res, start, callbacks, opts) => rt.consumeResponsesStream(res, start, callbacks, opts),
      executeNative: (system, messages, tools, callbacks, signal) => rt.executeNative(system, messages, tools, callbacks, signal),
    };
  }

  private async postWithRetry(bodyFactory: () => string, signal: AbortSignal, abort?: CallAbort): Promise<Response | null> { return postWithRetry.call(this.requestHost(), bodyFactory, signal, abort); }


  // ── Legacy Runtime interface (single-prompt) ──

  async execute(prompt: string, context?: RuntimeContext): Promise<RuntimeResult> {
    return this.accessProgramObservation.run({}, () => this.executeWithObservation(prompt, context));
  }

  private async executeWithObservation(prompt: string, context?: RuntimeContext): Promise<RuntimeResult> {
    this.assertAccessProgramRoute();
    this.observedAccessProgram = undefined;
    const selectionEpoch = this.accessProgramSelectionEpoch;
    try { return await this.executeWithProgram(prompt, context); }
    finally {
      this.retainAccessProgramReceipt(selectionEpoch);
    }
  }

  private async executeWithProgram(
    prompt: string,
    context?: RuntimeContext,
  ): Promise<RuntimeResult> {
    return executeWithProgram(this.executionHost(), prompt, context);
  }

  // ── Native Runtime interface (structured messages + tool_use) ──

  /** Terminal result for an operator cancellation — `stopReason:"error"` for compatibility, `cancelled:true` for consumers that can tell the difference. */
  private cancelledResult(start: number): NativeRuntimeResult {
    return cancelledResult(this.executionHost(), start);
  }

  /** Public entry point. Retries a transient empty stream with bounded backoff. */
  async executeNative(system: string, messages: NativeMessage[], tools: NativeToolDef[], callbacks?: NativeStreamCallbacks, signal?: AbortSignal): Promise<NativeRuntimeResult> {
    return withRetryListener(callbacks?.onRetry, () => this.accessProgramObservation.run({}, () => this.executeNativeWithObservation(system, messages, tools, callbacks, signal)));
  }

  private async executeNativeWithObservation(system: string, messages: NativeMessage[], tools: NativeToolDef[], callbacks?: NativeStreamCallbacks, signal?: AbortSignal): Promise<NativeRuntimeResult> {
    this.assertAccessProgramRoute();
    this.observedAccessProgram = undefined;
    const selectionEpoch = this.accessProgramSelectionEpoch;
    try {
      const result = await this.executeNativeWithRecovery(system, messages, tools, callbacks, signal);
      if (this.config.cyberAccessProgram !== undefined) result.accessProgram = { requested: this.config.cyberAccessProgram, ...(this.observedAccessProgram ? { confirmed: this.observedAccessProgram } : {}) };
      return result;
    } finally {
      this.retainAccessProgramReceipt(selectionEpoch);
    }
  }

  private async executeNativeWithRecovery(
    system: string,
    messages: NativeMessage[],
    tools: NativeToolDef[],
    callbacks?: NativeStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<NativeRuntimeResult> {
    return executeNativeWithRecovery(this.executionHost(), system, messages, tools, callbacks, signal);
  }


  private async consumeResponsesStream(
    res: Response,
    start: number,
    callbacks?: NativeStreamCallbacks,
    opts?: { idleTimeoutMs?: number; eventIdleTimeoutMs?: number; abort?: CallAbort },
  ): Promise<NativeRuntimeResult> { return consumeResponsesStream.call(this.streamView(), res, start, callbacks, opts); }

  async isAvailable(): Promise<boolean> {
    if (this.provider === "chatgpt-plan") return this.siwcConnection !== undefined;
    if (this.grantedProviderTransport || this.workbenchProviderProxy) return true;
    // Credential presence only; this does not promise provider readiness or funds.
    if (this.provider === "chatgpt-codex") {
      return this.codexAuthState !== undefined;
    }
    return !!this.apiKey;
  }
}
