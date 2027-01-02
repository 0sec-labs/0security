/**
 * PiAiRuntime: a `NativeRuntime` (and legacy `Runtime`) implemented on top of
 * `@earendil-works/pi-ai`. It serves every route (the only runtime behind `ApiRuntime`).
 *
 * Scope: API-key providers (Anthropic, OpenAI, OpenAI-compatible base URLs
 * incl. OpenRouter/Ollama, Google Gemini API, Bedrock), kimi / z-ai / qwen /
 * OpenCode Zen+Go through the JSON-wire adapters in json-wire.ts, and Azure
 * OpenAI (key or Entra), ChatGPT Codex and the ChatGPT plan through
 * provider-routes.ts. Host-relayed inference (granted transports, the guest
 * side of the workbench provider proxy) is served by transport.ts, and cyber
 * access programs on the Responses routes by access-program.ts.
 *
 * Contract kept from `NativeRuntime.executeNative`:
 *  - an already-aborted signal makes NO request;
 *  - operator cancellation is terminal: never retried, reported as
 *    `cancelled: true` (stopReason stays "error");
 *  - the runtime's own timeout is reported as `timedOut: true`, never `cancelled`;
 *  - usage.inputTokens is the TOTAL prompt (uncached + cache reads + writes).
 */
import { createHash, randomUUID } from "node:crypto";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Model,
  Models,
  ModelsRequestTransforms,
  SimpleStreamOptions,
  ThinkingLevel,
} from "@earendil-works/pi-ai";
import type {
  NativeMessage,
  NativeRuntime,
  NativeRuntimeResult,
  NativeStreamCallbacks,
  NativeToolDef,
  CyberAccessProgram,
  Runtime,
  RuntimeConfig,
  RuntimeContext,
  RuntimeResult,
  SubagentModelSelection,
} from "../types.js";
import type { SiwcConnection } from "../siwc-connection.js";
import type { CodexCatalogModel } from "../codex-models.js";
import type { PrivateWorkerRuntimeBinding } from "../providers/worker-binding.js";
import { completionTokenLimit } from "../providers/usage-parsing.js";
import { QuotaExhaustedError, composeCallAbort, llmStreamMaxAttempts, providerRefusalOf, withRetryListener } from "../providers/retry.js";
import { providerRefusalMessage } from "../../shared/provider-refusal.js";
import { ensurePricingCatalogue } from "../../shared/pricing-catalogue.js";
import { getFallbackChain, resolveFailoverProvider, type ApiProviderConnection, type FallbackEntry } from "../providers/fallback.js";
import { isLocalAdmissionFailure, type RequestAdmission } from "../request-admission.js";
import { diag } from "../../diagnostics/channel.js";
import { publishedOpenCodeGoContext } from "../opencode-go.js";
import { modelFetch } from "../providers/transport.js";
import { checkRequestAdmission, createPolicyFetch, type FailoverReason, type PolicyState } from "./policy.js";
import { noKeyError } from "../providers/diagnostics.js";
import { planKeyRoute, sessionHeaders, withoutOpenAiAccountHeaders } from "./key-routes.js";
import { boundedAnthropicMessagesPayload, boundedChatPayload, boundedGoogleFetch, boundedOpenAiChatPayload, boundedResponsesPayload, planGrantRoute } from "./transport.js";
import { features } from "../../config/features.js";
import { createUsageObserver, normalizeCodexSse, priceTerminalUsage, USAGE_RECEIPT_APIS } from "./usage-receipt.js";
import { AccessProgramState, assertAccessProgramConfig, assertAccessProgramRouteOf, observeAccessProgramFetch, withAccessProgramPayload } from "./access-program.js";
import { providerAuthHeaders, planAuthRoute, usesAzureEntra, withAdaptiveThinkingPayload, withServerCompactionPayload } from "./provider-routes.js";
import { refreshChatGptCodexAuthState, resolveChatGptCodexAuthState, type ChatGptCodexAuthState } from "../providers/codex-auth.js";
import { WORKBENCH_CREDENTIAL_PLACEHOLDER, WORKBENCH_REQUEST_ID_HEADER, parseWorkbenchRequestId } from "../workbench-provider-broker.js";
import { assertAzureEntraEndpoint, azureEntraEnabled, createAzureEntraTokenProvider, type AzureEntraTokenProvider } from "../providers/azure-entra.js";
import { applyBedrockEgress } from "./bedrock-egress.js";
import { listSiwcModels } from "../siwc-connection.js";
import { BEDROCK_CREDENTIAL_CHAIN_MARKER, CODEX_API_ENDPOINT, bedrockRegion, defaultReasoningEffort, normalizeModelForProvider, parseCodexAzureConfig, type ApiProvider } from "../providers/provider-config.js";
import { AUTO_MODEL_SENTINEL, DEFAULT_PROVIDER_MODELS, providerForModel, type ApiRuntimeDiagnostics } from "../providers/provider-detect.js";
import { fromPiAssistant, mapPiStopReason, mapPiUsage, retainResponsesCompaction, toPiContext, type PiTargetIdentity } from "./convert.js";
import { PiRouteError, buildPiRoute, isJsonWireProvider, resolvePiRoute, routeForModel, type PiRoute } from "./route.js";

export interface PiAiRuntimeOptions {
  /** Test seam / advanced: a prepared pi `Models` collection. Default: built lazily from built-in providers. */
  models?: Models;
  /** Test seam: skip route resolution and use this exact model (e.g. a faux model). */
  model?: Model<Api>;
  /** Pre-resolved route (used by forks so they never rediscover credentials). */
  route?: PiRoute;
  /** Use `config.env` exactly (worker rehydration): never merge ambient process env. */
  sealedEnv?: boolean;
  /**
   * Extra pi request options merged into every call: `headers`, `onPayload`,
   * pi's `transformHeaders` hook, or a base `fetch` (the policy fetch wraps it).
   */
  requestOptions?: Partial<SimpleStreamOptions> & ModelsRequestTransforms;
}

/** A live selection change (the facade passes the same shape to either implementation). */
export interface PiSelection {
  cyberAccessProgram?: CyberAccessProgram | null;
  siwcConnection?: SiwcConnection;
  model?: string;
  provider?: string;
  agentModels?: Record<string, string>;
  singleModel?: boolean;
  autoRoute?: boolean;
  env?: NodeJS.ProcessEnv;
}

const PI_LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

function thinkingLevel(value: string | undefined): ThinkingLevel | undefined {
  const v = value?.trim().toLowerCase();
  return PI_LEVELS.find((l) => l === v);
}

const WORKER_REQUEST_REQUIREMENTS = ["ZERO_REQUIRE_REQUEST_ADMISSION", "ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] as const;

const ENTRA_WORKER_ENV = new Set(["AZURE_AUTHORITY_HOST", "AZURE_CLIENT_ID", "AZURE_FEDERATED_TOKEN_FILE", "AZURE_TENANT_ID", "IDENTITY_ENDPOINT", "IDENTITY_HEADER"]);

export class PiAiRuntime implements Runtime, NativeRuntime {
  readonly type = "api" as const;

  private config: RuntimeConfig;
  private env: Readonly<NodeJS.ProcessEnv>;
  private readonly sealedEnv: boolean;
  private route?: PiRoute;
  private routeError?: Error;
  private fixedModel?: Model<Api>;
  private models?: Models;
  private modelsPromise?: Promise<Models>;
  private materialized?: { key: string; model: Model<Api> };
  private readonly requestOptions: Partial<SimpleStreamOptions> & ModelsRequestTransforms;
  private readonly admissionCache = new Map<string, Promise<RequestAdmission>>();
  /** Ordered ZERO_LLM_FALLBACK chain (root runtimes only; forks never get cross-account authority). */
  private fallbackChain: Array<FallbackEntry & { credentials?: ApiProviderConnection }> = [];
  private fallbackIndex = 0;
  #conversationId: string = randomUUID();
  private reasoningEffort?: string;
  private siwcModelSlugs?: { connection: SiwcConnection; models: Promise<ReadonlySet<string>> };
  private entra?: { env: Readonly<NodeJS.ProcessEnv>; tokens: AzureEntraTokenProvider };
  private lastCostUsd = 0;
  private totalCostUsd = 0;
  private readonly accessProgram = new AccessProgramState();

  constructor(config: RuntimeConfig, options: PiAiRuntimeOptions = {}) {
    assertAccessProgramConfig(config);
    this.config = { ...config, ...(config.agentModels ? { agentModels: Object.freeze({ ...config.agentModels }) } : {}) };
    this.sealedEnv = options.sealedEnv === true;
    this.env = piEnv(config, this.sealedEnv);
    this.models = options.models;
    this.fixedModel = options.model;
    this.requestOptions = options.requestOptions ?? {};
    if (options.route) this.route = options.route;
    else if (!options.model) this.resolveRoute();
    // A relay route is validated against its grant at construction (fail closed), as the legacy client does.
    if (!this.route && this.routeError && (config.providerTransport || this.env["ZERO_WORKBENCH_PROVIDER_PROXY"])) throw this.routeError;
    if (config.cyberAccessProgram !== undefined && this.route) this.assertAccessProgramRoute();
  }

  private assertAccessProgramRoute(): void { assertAccessProgramRouteOf(this.config, this.route); }

  /** A relay route (granted transport or guest proxy): no credential, no fallback chain, no ambient environment. */
  private get relay(): Extract<NonNullable<PiRoute["auth"]>, { kind: "grant" }> | undefined {
    return this.route?.auth?.kind === "grant" ? this.route.auth : undefined;
  }

  private fallbackFor(route: PiRoute, env: Readonly<NodeJS.ProcessEnv>): Array<FallbackEntry & { credentials?: ApiProviderConnection }> {
    return route.auth?.kind === "grant" ? [] : getFallbackChain(env).map((entry) => ({ ...entry, credentials: resolveFailoverProvider(entry.provider, entry.model, env) }));
  }

  private resolveRoute(): void {
    try {
      this.route = resolvePiRoute(this.config, this.env);
      this.routeError = undefined;
      this.fallbackChain = this.fallbackFor(this.route, this.env);
      this.fallbackIndex = 0;
    } catch (error) {
      this.route = undefined;
      this.routeError = error instanceof Error ? error : new Error(String(error));
    }
  }

  // ── identity ──────────────────────────────────────────────────────────

  get outputTokenLimit(): number | undefined {
    // The Codex backend rejects max_output_tokens, so those routes cannot honour a hard cap.
    const provider = this.route?.zeroProvider;
    return provider === "chatgpt-codex" || provider === "chatgpt-plan" ? undefined : completionTokenLimit(this.env);
  }

  /** Entra token source for the current environment; recreated when the environment changes. */
  private entraTokens(): AzureEntraTokenProvider {
    if (this.entra?.env !== this.env) this.entra = { env: this.env, tokens: createAzureEntraTokenProvider({ env: this.env }) };
    return this.entra.tokens;
  }

  /** The plan account's model slugs, looked up once per connection (legacy caches the same way). */
  private siwcCatalog(signal?: AbortSignal): Promise<ReadonlySet<string>> {
    const connection = this.route?.auth?.kind === "plan" ? this.route.auth.connection : undefined;
    if (!connection) return Promise.reject(new Error("ChatGPT plan connection is unavailable"));
    if (this.siwcModelSlugs?.connection !== connection) {
      this.siwcModelSlugs = { connection, models: listSiwcModels(connection, fetch, signal).then((models) => new Set(models.map((model) => model.slug))) };
    }
    return this.siwcModelSlugs.models;
  }

  /** Effort the Responses wire sends: the session choice, else the connection's, else the model default. */
  private responsesEffort(model: string): string | undefined {
    return this.reasoningEffort ?? this.route?.configuredEffort ?? defaultReasoningEffort(model);
  }

  resolvedModel(): string {
    return this.fixedModel?.id ?? this.route?.model ?? this.config.model ?? "";
  }

  resolvedProvider(): string {
    return this.route?.zeroProvider ?? this.fixedModel?.provider ?? this.config.provider ?? "pi-ai";
  }

  resolvedPricingModel(): string {
    const provider = this.resolvedProvider();
    const model = this.resolvedModel();
    return provider === "google" || provider === "chatgpt-codex" ? model : `${provider}/${model}`;
  }

  modelSelection(): { agentModels: Record<string, string>; singleModel: boolean; autoRoute: boolean } {
    return {
      agentModels: { ...this.config.agentModels },
      singleModel: this.config.singleModel === true,
      autoRoute: this.config.autoRoute === true,
    };
  }

  accessibleModels(): string[] {
    if (this.relay) return [...this.relay.transport.models];
    const models = new Set<string>();
    const model = this.resolvedModel();
    if (model) models.add(model);
    for (const provider of this.accessibleProviders()) {
      const def = DEFAULT_PROVIDER_MODELS[provider];
      if (def) models.add(def);
    }
    return [...models];
  }

  /** Whether `model` routes to a provider whose credentials are already present in this runtime's environment. */
  private isModelAccessible(model: string): boolean {
    if (this.relay) return this.relay.transport.models.includes(model);
    const provider = providerForModel(model, this.env);
    if (provider === "azure") return this.route?.zeroProvider === "azure" || this.canRouteAzureModel(model);
    return provider !== undefined || this.accessibleModels().includes(model);
  }

  /** pi's own cost estimate for the most recent request (USD). Diagnostic; billing stays on our ledger. */
  lastRequestCostUsd(): number { return this.lastCostUsd; }
  /** Sum of pi cost estimates over this runtime's lifetime (USD). */
  totalRequestCostUsd(): number { return this.totalCostUsd; }

  /** Provider configuration status for preflight checks. */
  getConfigurationDiagnostics(): ApiRuntimeDiagnostics {
    // Route construction validates the connection. OAuth and relays carry authority in auth.
    if (this.fixedModel || (this.route && (this.route.apiKey.length > 0 || this.route.auth))) {
      return { valid: true, provider: (this.resolvedProvider() as ApiProvider), providerLabel: this.route?.label ?? "pi-ai" };
    }
    if (this.routeError instanceof PiRouteError && this.routeError.diagnostics) return { ...this.routeError.diagnostics };
    const message = this.routeError?.message ?? "pi-ai runtime has no usable provider route";
    return {
      valid: false,
      provider: (this.config.provider ?? "anthropic") as ApiProvider,
      providerLabel: "pi-ai",
      reason: /api key|credential/i.test(message) ? "missing_key" : "invalid_config",
      fatalError: message,
    };
  }

  // ── console surface (API-key routes) ──────────────────────────────────
  // The web console manages connections through these; semantics mirror PiAiRuntime
  // so saved preferences keyed by connection identity keep working across runtimes.

  /** Non-secret identity hash for the captured provider connection. */
  connectionIdentity(): string | undefined {
    const auth = this.route?.auth;
    // A guest proxy runtime derives its identity from the placeholder at the proxy address (the legacy rule), none for Codex.
    if (auth?.kind === "grant") return auth.proxy && this.route?.zeroProvider === "chatgpt-codex" ? undefined : auth.transport.identity;
    if (auth?.kind === "plan") return createHash("sha256").update(JSON.stringify(["chatgpt-plan", auth.connection.accountId, auth.connection.clientId, auth.connection.hostId])).digest("hex");
    if (auth?.kind === "codex") {
      const state = auth.state;
      const credential = state.refreshToken || state.accessToken;
      const identity = state.accountId ? ["chatgpt-codex", "account", state.accountId] : credential ? ["chatgpt-codex", "credential", credential] : undefined;
      return identity ? createHash("sha256").update(JSON.stringify(identity)).digest("hex") : undefined;
    }
    if (!this.route || !this.route.apiKey) return undefined;
    return createHash("sha256").update(JSON.stringify([this.route.zeroProvider, this.route.rawBaseUrl, this.route.apiKey])).digest("hex");
  }

  reasoningConfiguration(): { effort: string; options: string[] } | null {
    if (!this.route || this.route.api !== "openai-responses" || !["openai", "azure", "chatgpt-codex", "chatgpt-plan"].includes(this.route.zeroProvider)) return null;
    const model = this.route.model.replace(/^openai\//, "");
    let options: string[];
    if (/^gpt-(?:6-astra|6\.1-sol)(?:-20\d\d-\d\d-\d\d)?$/.test(model)) options = ["low", "medium", "high", "xhigh", "max"];
    else if (/^gpt-(?:6-sol|6-luna|5\.6(?:-sol|-terra|-luna)?)(?:-20\d\d-\d\d-\d\d)?$/.test(model)) options = ["none", "low", "medium", "high", "xhigh", "max"];
    else return null;
    const effort = this.responsesEffort(this.route.model) ?? "medium";
    return options.includes(effort) ? { effort, options } : null;
  }

  setReasoningEffort(effort: string): void {
    const configuration = this.reasoningConfiguration();
    if (!configuration || !configuration.options.includes(effort)) throw new Error("This reasoning effort is not supported by the selected model and connection.");
    this.reasoningEffort = effort;
  }

  async codexModelCatalog(signal?: AbortSignal): Promise<CodexCatalogModel[]> {
    const auth = this.route?.auth;
    if (auth?.kind === "grant" && auth.proxy) { signal?.throwIfAborted(); return [{ id: auth.proxy.model }]; }
    if (this.route?.zeroProvider !== "chatgpt-codex" || auth?.kind !== "codex") throw new Error("No active Codex subscription");
    const { loadCodexModelCatalog } = await import("../codex-models.js");
    return loadCodexModelCatalog({ signal, resolveCredentials: () => refreshChatGptCodexAuthState(auth.state) });
  }

  async availableModelCatalog(signal?: AbortSignal): Promise<Array<{ id: string; contextTokens?: number; source?: "catalog" }>> {
    if (!this.route) throw new Error(this.routeError?.message ?? "pi-ai runtime has no usable provider route");
    const route = this.route;
    // A relay discovers nothing over the network: the grant names the models.
    if (route.auth?.kind === "grant") return route.zeroProvider === "chatgpt-codex" ? this.codexModelCatalog(signal) : route.auth.transport.models.map((id) => ({ id }));
    if (route.auth?.kind === "plan") return (await listSiwcModels(route.auth.connection, fetch, signal)).map((model) => ({ id: model.slug, source: "catalog" as const }));
    if (route.auth?.kind === "codex") return this.codexModelCatalog(signal);
    const { discoverProviderModels } = await import("../provider-model-discovery.js");
    // Azure discovers with the same key or Entra bearer that inference uses.
    const headers: Record<string, string> = route.zeroProvider === "azure" ? await providerAuthHeaders(route, this.env, () => this.entraTokens(), signal) : route.piProvider === "anthropic"
      ? { "x-api-key": route.apiKey, "anthropic-version": "2023-06-01" }
      : route.piProvider === "google" ? { "x-goog-api-key": route.apiKey } : { Authorization: `Bearer ${route.apiKey}` };
    return discoverProviderModels({ provider: route.zeroProvider as ApiProvider, baseUrl: route.rawBaseUrl, headers, signal,
      ...(route.zeroProvider === "together" && this.env["TOGETHER_MODEL_LIST"]?.trim().toLowerCase() === "all" ? { listAll: true } : {}) });
  }

  publishedContextWindowTokens(): number | undefined {
    if (this.route?.zeroProvider !== "openai" && this.route?.zeroProvider !== "opencode") return undefined;
    try { return publishedOpenCodeGoContext(new URL(this.route.rawBaseUrl), this.route.model); }
    catch { return undefined; }
  }

  accessibleProviders(): ApiProvider[] {
    if (this.route?.auth?.kind === "plan") return ["chatgpt-plan"];
    if (this.relay) return [this.relay.transport.provider];
    const out: ApiProvider[] = [];
    for (const provider of Object.keys(DEFAULT_PROVIDER_MODELS) as ApiProvider[]) {
      if (provider === "azure") {
        if (this.route?.zeroProvider === "azure") {
          out.push(provider);
          continue;
        }
        const model = this.env.AZURE_OPENAI_MODEL ?? parseCodexAzureConfig(this.env).model;
        if (model && this.canRouteAzureModel(model)) out.push(provider);
      } else if (resolveFailoverProvider(provider, DEFAULT_PROVIDER_MODELS[provider] || "probe", this.env)) {
        out.push(provider);
      }
    }
    return out;
  }

  private canRouteAzureModel(model: string): boolean {
    const connection = resolveFailoverProvider("azure", model, this.env);
    if (!connection) return false;
    try {
      buildPiRoute("azure", connection, model, this.env);
      return true;
    } catch {
      return false;
    }
  }

  refreshConnection(env: NodeJS.ProcessEnv): void {
    if (this.relay) return; // a relay has no connection to refresh
    const effort = this.reasoningEffort;
    const merged: RuntimeConfig = {
      ...this.config, apiKey: undefined, provider: (this.route?.zeroProvider ?? this.config.provider) as RuntimeConfig["provider"],
      model: this.resolvedModel(), env: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined)),
    };
    const nextEnv = piEnv(merged, this.sealedEnv);
    const route = resolvePiRoute(merged, nextEnv);
    this.config = merged; this.env = nextEnv; this.route = route; this.routeError = undefined;
    this.fallbackChain = this.fallbackFor(route, nextEnv);
    this.fallbackIndex = 0;
    this.admissionCache.clear();
    this.reasoningEffort = effort;
  }

  /** In-place move to a granted transport: the selection is validated against the grant before any state changes. */
  useGrantedProviderTransport(transport: NonNullable<RuntimeConfig["providerTransport"]>, selection: { model?: string; agentModels?: Record<string, string>; singleModel?: boolean; autoRoute?: boolean } = {}): void {
    const next: RuntimeConfig = { ...this.config, apiKey: undefined, env: {}, providerTransport: transport, provider: transport.provider, model: selection.model ?? this.resolvedModel(), ...selection };
    const env = piEnv(next, this.sealedEnv);
    const route = resolvePiRoute(next, env);
    this.config = { ...next, ...(next.agentModels ? { agentModels: Object.freeze({ ...next.agentModels }) } : {}) };
    this.env = env; this.route = route; this.routeError = undefined; this.fixedModel = undefined;
    this.fallbackChain = []; this.fallbackIndex = 0; this.reasoningEffort = undefined;
    this.admissionCache.clear();
  }

  workbenchCredentialResolver(): (signal?: AbortSignal) => Promise<{ accessToken: string; accountId?: string }> {
    const route = this.route;
    if (!route && this.routeError instanceof PiRouteError && this.routeError.diagnostics?.provider === "azure") throw this.routeError;
    const auth = route?.auth;
    // A relay owns no credential to broker onward.
    if (auth?.kind === "grant") throw new Error(auth.proxy ? "Host workbench credential broker requires a captured provider credential" : route!.zeroProvider === "chatgpt-codex"
      ? "Host workbench credential broker requires a captured chatgpt-codex account" : `Host workbench credential broker requires a captured ${route!.zeroProvider} credential`);
    if (auth?.kind === "codex") return () => refreshChatGptCodexAuthState(auth.state);
    if (auth?.kind === "plan") throw new Error("Host workbench credential broker does not support chatgpt-plan SIWC credentials");
    if (route && usesAzureEntra(route, this.env)) {
      assertAzureEntraEndpoint(route.rawBaseUrl);
      const tokens = this.entraTokens();
      return async signal => ({ accessToken: await tokens.getToken(signal), accountId: "entra" });
    }
    if (route?.zeroProvider === "bedrock") throw new Error("Host workbench credential broker does not support bedrock; AWS credentials stay on the host SDK path");
    const apiKey = route?.apiKey;
    if (!apiKey || apiKey === WORKBENCH_CREDENTIAL_PLACEHOLDER) throw new Error(`Host workbench credential broker requires a captured ${route?.zeroProvider ?? "provider"} credential`);
    return async () => ({ accessToken: apiKey });
  }
  resolvedWireApi() { return this.route ? wireOfRoute(this.route) : undefined; }

  /** A bounded host grant keeps provider credentials outside this runtime. */
  hasBoundedProviderTransport(): boolean {
    const transport = this.config.providerTransport;
    return this.route?.auth?.kind === "grant" && this.route.auth.transport === transport
      && transport?.boundedOutputTokens !== undefined && transport.boundedOutputTokens === this.outputTokenLimit;
  }

  workbenchBrokerRoute(): { baseUrl: string; wireApi: "responses" | "chat_completions" | "anthropic_messages" | "google_generate_content" } {
    const route = this.route;
    if (route?.auth?.kind === "grant" && route.auth.proxy) throw new Error("Host workbench credential broker requires a captured provider credential");
    if (route?.zeroProvider === "chatgpt-codex") return { baseUrl: CODEX_API_ENDPOINT, wireApi: "responses" };
    if (!route?.rawBaseUrl || route.rawBaseUrl.includes("provider-relay.invalid") || route.rawBaseUrl.startsWith("http://127.0.0.1")) {
      throw new Error("Host workbench credential broker requires a captured upstream base URL");
    }
    return { baseUrl: route.rawBaseUrl, wireApi: wireOfRoute(route) };
  }

  /** Idle-boundary selection change; never rediscovers a provider or account. */
  setCyberAccessProgram(value: CyberAccessProgram | null): void {
    const previous = this.config;
    this.config = { ...previous, ...(value === null ? {} : { provider: this.resolvedProvider() as RuntimeConfig["provider"] }), cyberAccessProgram: value ?? undefined };
    try { this.assertAccessProgramRoute(); }
    catch (error) { this.config = previous; throw error; }
    this.accessProgram.reset();
  }
  getCyberAccessProgram(): CyberAccessProgram | undefined { return this.config.cyberAccessProgram; }
  cyberAccessProgramConfiguration(): { confirmed?: CyberAccessProgram; requested?: CyberAccessProgram; options: CyberAccessProgram[]; unavailableReason?: string } {
    const previous = this.config;
    try {
      this.config = { ...previous, provider: this.resolvedProvider() as RuntimeConfig["provider"], cyberAccessProgram: previous.cyberAccessProgram ?? "standard" };
      this.assertAccessProgramRoute();
      return this.accessProgram.configuration(previous.cyberAccessProgram);
    } catch (error) {
      return { options: [], unavailableReason: error instanceof Error ? error.message : "Unsupported runtime route" };
    } finally { this.config = previous; }
  }

  /** Contains credentials. Send only over a private host-worker pipe. */
  exportPrivateWorkerBinding(): PrivateWorkerRuntimeBinding {
    const route = this.route;
    if (this.config.onAccessProgram) throw new Error("Access program callback requires in-process execution; cannot serialize to a host worker.");
    if (route?.auth?.kind === "plan" || route?.auth?.kind === "grant") throw new Error("This connection requires an in-process transport and cannot be moved to a host worker.");
    if (route?.auth?.kind === "codex" && route.auth.state.inflightRefresh) throw new Error("Wait for connection refresh to finish before starting the host worker.");
    const identity = this.connectionIdentity();
    if (!route || !identity) throw new Error("The selected runtime has no captured connection identity.");
    const entraSource = usesAzureEntra(route, this.env)
      ? ENTRA_WORKER_ENV : undefined;
    const env = Object.fromEntries(Object.entries(this.env).filter((entry): entry is [string, string] =>
      entry[1] !== undefined && (entraSource?.has(entry[0]) || /^(?:(?:OPENAI|OPENROUTER|ANTHROPIC|AZURE_OPENAI|DEEPSEEK|Z_AI|KIMI|QWEN|XAI|OPENCODE|TOGETHER|GMI|AIAPI_NETWORK|VOIGHT|GOOGLE|GEMINI|AWS|BEDROCK)_|ZERO_(?:CHATGPT_|LLM_|REASONING_|REGION_OVERRIDE$|ZAI_THINKING_BUDGET$|MODEL$|BEDROCK_MODEL$|SELECTED_PROVIDER$|FORCE_PROVIDER$|PROVIDER$|REQUIRE_|MAX_COMPLETION_TOKENS$|CODEX_AUTH_JSON_PATH$))/.test(entry[0]))));
    if (azureEntraEnabled(this.env)) delete env.AZURE_OPENAI_API_KEY;
    const config: RuntimeConfig = { type: "api", timeout: this.config.timeout, provider: route.zeroProvider as RuntimeConfig["provider"], model: route.model, ...(this.config.cyberAccessProgram !== undefined ? { cyberAccessProgram: this.config.cyberAccessProgram } : {}), ...this.modelSelection() };
    const { inflightRefresh: _refresh, ...codexAuthState } = route.auth?.kind === "codex" ? route.auth.state : ({} as Partial<ChatGptCodexAuthState>);
    return structuredClone({
      config, env, provider: route.zeroProvider as ApiProvider, apiKey: route.apiKey, baseUrl: route.rawBaseUrl, model: route.model,
      wireApi: wireOfRoute(route), connectionWireApi: route.connWireApi,
      reasoningEffort: this.reasoningEffort ?? route.configuredEffort,
      ...(this.config.serverCompactionTokens !== undefined ? { serverCompactionTokens: Math.max(1000, this.config.serverCompactionTokens) } : {}),
      ...(route.auth?.kind === "codex" ? { codexAuthState: codexAuthState as PrivateWorkerRuntimeBinding["codexAuthState"] } : {}),
      fallbackChain: this.fallbackChain, fallbackIndex: this.fallbackIndex, identity,
      opencodeConversationId: `ses_${this.#conversationId}`, runtimeKind: "pi-ai" as const,
      ...(this.accessProgram.lastReceipt ? { accessProgramReceipt: this.accessProgram.lastReceipt } : {}),
    });
  }

  /** Rehydrate a trusted private-pipe binding without auth discovery or ambient defaults. */
  static fromPrivateWorkerBinding(binding: PrivateWorkerRuntimeBinding, options: PiAiRuntimeOptions = {}): PiAiRuntime {
    const sealed = structuredClone(binding);
    if ((sealed.runtimeKind !== undefined && sealed.runtimeKind !== "pi-ai" && sealed.runtimeKind !== "legacy") || !/^ses_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(sealed.opencodeConversationId) || !sealed.identity
      || (sealed.connectionWireApi !== undefined && typeof sealed.connectionWireApi !== "string")
      || sealed.config.type !== "api" || sealed.config.model !== sealed.model || sealed.config.provider !== sealed.provider || !Number.isFinite(sealed.config.timeout) || sealed.config.timeout <= 0) {
      throw new Error("Invalid host worker runtime binding.");
    }
    const route = buildPiRoute(sealed.provider, {
      apiKey: sealed.apiKey, baseUrl: sealed.baseUrl, wireApi: sealed.connectionWireApi ?? sealed.wireApi,
      // The captured OAuth state is carried as-is (no discovery); a worker refreshes it itself.
      ...(sealed.codexAuthState ? { auth: { kind: "codex" as const, state: { ...sealed.codexAuthState } } } : {}),
      ...(sealed.reasoningEffort ? { reasoningEffort: sealed.reasoningEffort } : {}),
    }, sealed.model, sealed.env);
    const runtime = new PiAiRuntime({ ...sealed.config, ...(sealed.serverCompactionTokens !== undefined ? { serverCompactionTokens: sealed.serverCompactionTokens } : {}), env: sealed.env }, { ...options, route, sealedEnv: true });
    runtime.#conversationId = sealed.opencodeConversationId.slice(4);
    runtime.fallbackChain = sealed.fallbackChain;
    runtime.fallbackIndex = sealed.fallbackIndex;
    runtime.reasoningEffort = sealed.reasoningEffort;
    if (sealed.accessProgramReceipt) {
      if (!AccessProgramState.validReceipt(sealed.accessProgramReceipt, runtime.config.cyberAccessProgram)) throw new Error("Invalid worker access program receipt.");
      runtime.accessProgram.adopt(sealed.accessProgramReceipt, false);
    }
    if (runtime.connectionIdentity() !== sealed.identity) throw new Error("Host worker connection identity does not match the captured session.");
    return runtime;
  }

  /** Apply a checkpoint only to the same live account/selection (host verifies its epoch first). */
  applyPrivateWorkerBinding(binding: PrivateWorkerRuntimeBinding, options?: { replaceSelection: true }): void {
    if (this.route?.auth?.kind === "plan" || this.route?.auth?.kind === "grant") throw new Error("This connection cannot accept a host worker checkpoint.");
    // Fill fields absent from older checkpoints using the current host settings.
    let checkpoint = binding;
    if (!options?.replaceSelection) {
      const env = { ...binding.env };
      for (const key of ["ZERO_MAX_COMPLETION_TOKENS", ...WORKER_REQUEST_REQUIREMENTS]) {
        const configured = this.env[key];
        if (env[key] === undefined && configured !== undefined) env[key] = configured;
      }
      checkpoint = { ...binding, connectionWireApi: binding.connectionWireApi ?? this.route?.connWireApi, env };
    }
    const candidate = PiAiRuntime.fromPrivateWorkerBinding(checkpoint);
    const requestRequirementsChanged = WORKER_REQUEST_REQUIREMENTS.some(key => (candidate.env[key] === "1") !== (this.env[key] === "1"));
    const currentEntra = !!this.route && usesAzureEntra(this.route, this.env);
    const candidateEntra = !!candidate.route && usesAzureEntra(candidate.route, candidate.env);
    const entraChanged = currentEntra !== candidateEntra
      || (currentEntra && [...ENTRA_WORKER_ENV].some(key => this.env[key] !== candidate.env[key]));
    if (!options?.replaceSelection && (entraChanged || requestRequirementsChanged || candidate.connectionIdentity() !== this.connectionIdentity() || candidate.resolvedProvider() !== this.resolvedProvider()
      || candidate.resolvedModel() !== this.resolvedModel() || candidate.route?.connWireApi !== this.route?.connWireApi
      || candidate.outputTokenLimit !== this.outputTokenLimit
      || candidate.config.cyberAccessProgram !== this.config.cyberAccessProgram || candidate.#conversationId !== this.#conversationId)) {
      throw new Error("Worker checkpoint does not match the current session connection and model.");
    }
    this.accessProgram.adopt(candidate.accessProgram.lastReceipt, options?.replaceSelection === true);
    if (options?.replaceSelection) {
      this.#conversationId = candidate.#conversationId;
      this.config = candidate.config;
      this.reasoningEffort = candidate.reasoningEffort;
    }
    this.env = candidate.env; this.route = candidate.route; this.routeError = undefined;
    this.fallbackChain = candidate.fallbackChain; this.fallbackIndex = candidate.fallbackIndex;
    this.admissionCache.clear();
  }

  async isAvailable(): Promise<boolean> {
    // Credential presence only; OAuth routes hold their credential in `auth`, not an API key.
    return this.fixedModel !== undefined || (this.route !== undefined && (this.route.apiKey.length > 0 || this.route.auth !== undefined));
  }

  // ── selection / forks ─────────────────────────────────────────────────

  reconfigure(sel: PiSelection): void {
    // All-or-nothing, like the legacy client: a failed route check leaves the live selection untouched.
    const snapshot = { config: this.config, env: this.env, route: this.route, routeError: this.routeError, fixedModel: this.fixedModel,
      reasoningEffort: this.reasoningEffort, fallbackChain: this.fallbackChain, fallbackIndex: this.fallbackIndex };
    try {
      if (sel.cyberAccessProgram !== undefined) this.config = { ...this.config, cyberAccessProgram: sel.cyberAccessProgram ?? undefined };
      this.reconfigureSelection(sel);
      this.assertAccessProgramRoute();
      this.accessProgram.reset();
    } catch (error) {
      Object.assign(this, snapshot);
      throw error;
    }
  }

  private reconfigureSelection(sel: PiSelection): void {
    const grant = this.relay?.transport;
    if (grant && ((sel.provider && sel.provider !== grant.provider) || (sel.model && !grant.models.includes(sel.model))
      || Object.values(sel.agentModels ?? {}).some((model) => model !== AUTO_MODEL_SENTINEL && !grant.models.includes(model)))) {
      throw new Error("Selection is outside the explicit provider transport grant");
    }
    const plan = this.route?.auth?.kind === "plan" ? this.route.auth.connection : undefined;
    if (plan && sel.siwcConnection && (sel.siwcConnection.accountId !== plan.accountId || sel.siwcConnection.clientId !== plan.clientId || sel.siwcConnection.hostId !== plan.hostId)) {
      throw new Error("Changing the ChatGPT plan account requires a new chat runtime");
    }
    const next: RuntimeConfig = {
      ...this.config,
      ...(sel.agentModels !== undefined ? { agentModels: Object.freeze({ ...sel.agentModels }) } : {}),
      ...(sel.singleModel !== undefined ? { singleModel: sel.singleModel } : {}),
      ...(sel.autoRoute !== undefined ? { autoRoute: sel.autoRoute } : {}),
    };
    const providerChanged = sel.provider !== undefined && sel.provider !== this.config.provider && sel.provider !== this.route?.zeroProvider;
    if (providerChanged || sel.env !== undefined) {
      const merged: RuntimeConfig = {
        ...next,
        // The connection travels only with the plan provider; any other provider ignores it.
        siwcConnection: (sel.provider ?? next.provider) === "chatgpt-plan" ? sel.siwcConnection ?? next.siwcConnection : undefined,
        // Never carry a previous connection's explicit key to a new provider.
        ...(providerChanged ? { apiKey: undefined } : {}),
        // Role pins name the previous provider's models; only a selection supplied with the switch survives it.
        ...(providerChanged ? { agentModels: Object.freeze({ ...sel.agentModels }) } : {}),
        provider: (sel.provider ?? next.provider) as RuntimeConfig["provider"],
        model: sel.model ?? (providerChanged ? undefined : next.model),
        ...(sel.env !== undefined ? { env: sel.env as Record<string, string> } : {}),
      };
      const env = piEnv(merged, this.sealedEnv);
      const route = resolvePiRoute(merged, env); // throws before any state changes
      this.config = merged; this.env = env; this.route = route; this.routeError = undefined; this.fixedModel = undefined;
      // A new connection starts from its own configured effort; a session override belongs to the old one.
      if (providerChanged) this.reasoningEffort = undefined;
      this.fallbackChain = this.fallbackFor(route, env);
      this.fallbackIndex = 0;
      this.admissionCache.clear();
      return;
    }
    if (sel.model !== undefined && this.route) {
      const model = normalizeModelForProvider(this.route.zeroProvider as ApiProvider, sel.model);
      // A model change drops the effort chosen for the previous model, as the legacy client does.
      if (model !== this.route.model) this.reasoningEffort = undefined;
      this.route = routeForModel(this.route, model);
      next.model = model;
    }
    this.config = next;
  }

  private reroutedProvider(selectedModel: string, current: ApiProvider, autoPick: boolean): ApiProvider | undefined {
    const lower = selectedModel.toLowerCase();
    const prefixed: ApiProvider | undefined = lower.startsWith("openrouter/") ? "openrouter" : lower.startsWith("opencode/") ? "opencode" : undefined;
    const target = prefixed ?? (autoPick ? providerForModel(selectedModel, this.env) : undefined);
    return target && target !== current && resolveFailoverProvider(target, selectedModel, this.env) ? target : undefined;
  }

  async forkForSubagent(timeoutMs: number, selection?: SubagentModelSelection): Promise<PiAiRuntime> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Subagent timeout must be a positive finite number");
    const parentModel = this.resolvedModel();
    const roleModel = selection?.role !== undefined && this.config.agentModels && Object.hasOwn(this.config.agentModels, selection.role)
      ? this.config.agentModels[selection.role]
      : undefined;
    const autoInEffect = roleModel === AUTO_MODEL_SENTINEL || (this.config.autoRoute === true && roleModel === undefined);
    const configuredModel = roleModel === AUTO_MODEL_SENTINEL ? undefined : roleModel;
    const selectedModel = this.config.singleModel ? parentModel : selection?.model ?? configuredModel ?? parentModel;
    if (typeof selectedModel !== "string" || !selectedModel.trim()) throw new Error("Subagent model must be a non-empty model ID");
    const provider = this.route?.zeroProvider as ApiProvider | undefined;
    const model = selectedModel === parentModel || !provider ? selectedModel : normalizeModelForProvider(provider, selectedModel);
    const approved = model === parentModel || Object.values(this.config.agentModels ?? {}).some(
      (id) => id !== AUTO_MODEL_SENTINEL && (provider ? normalizeModelForProvider(provider, id) : id) === model,
    );
    // Auto WIDENS the guard to models whose provider already has credentials here; it never admits an unreachable one.
    const approvedByAuto = !approved && autoInEffect && this.isModelAccessible(selectedModel);
    if (!approved && !approvedByAuto) {
      throw new Error(autoInEffect
        ? `Subagent model "${selectedModel}" is not reachable with the configured provider connection.`
        : `Subagent model "${selectedModel}" is not operator-approved. Configure agentModels before selecting it.`);
    }
    // A child may pin a model another provider serves (an `openrouter/` or `opencode/` routing prefix, or an auto
    // pick). It dispatches on that provider, resolved only from credentials already in this environment: model
    // selection never grants a child new account authority, and never the parent's own key or fallback chain.
    const rerouted = this.relay || !provider || selectedModel === parentModel ? undefined : this.reroutedProvider(selectedModel, provider, approvedByAuto);
    const env = Object.fromEntries(Object.entries(this.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    if (rerouted) {
      const { apiKey: _parentKey, ...inherited } = this.config;
      return new PiAiRuntime(
        { ...inherited, provider: rerouted, model: selectedModel, timeout: Math.min(timeoutMs, this.config.timeout || 120_000), env: { ...env, ZERO_LLM_FALLBACK: "" } },
        { sealedEnv: true, ...(this.models ? { models: this.models } : {}), requestOptions: this.requestOptions },
      );
    }
    const child = new PiAiRuntime(
      { ...this.config, timeout: Math.min(timeoutMs, this.config.timeout || 120_000), model, env },
      {
        sealedEnv: true,
        ...(this.models ? { models: this.models } : {}),
        requestOptions: this.requestOptions,
        ...(this.fixedModel ? { model: this.fixedModel.id === model ? this.fixedModel : { ...this.fixedModel, id: model, name: model } } : {}),
        ...(this.route ? { route: routeForModel(this.route, model) } : {}),
      },
    );
    // A same-model fork keeps the session's effort override; a different model starts from its own default.
    if (model === parentModel) child.reasoningEffort = this.reasoningEffort;
    return child;
  }

  // ── model materialization ─────────────────────────────────────────────

  private async getModels(): Promise<Models> {
    if (this.models) return this.models;
    this.modelsPromise ??= (async () => {
      // The runtime prices usage from tokens (see the zero-cost fallback model below), so the price catalogue must be loaded before the first request.
      await ensurePricingCatalogue();
      const { createModels } = await import("@earendil-works/pi-ai");
      const models = createModels();
      const [{ anthropicProvider }, { openaiProvider }, { googleProvider }, { openrouterProvider }] = await Promise.all([
        import("@earendil-works/pi-ai/providers/anthropic"),
        import("@earendil-works/pi-ai/providers/openai"),
        import("@earendil-works/pi-ai/providers/google"),
        import("@earendil-works/pi-ai/providers/openrouter"),
      ]);
      models.setProvider(anthropicProvider());
      models.setProvider(openaiProvider());
      models.setProvider(googleProvider());
      models.setProvider(openrouterProvider());
      this.models = models;
      return models;
    })();
    return this.modelsPromise;
  }

  private async materialize(route: PiRoute): Promise<{ models: Models; model: Model<Api> }> {
    const models = await this.getModels();
    if (route.piProvider === "amazon-bedrock" && !models.getProvider("amazon-bedrock")) {
      // pi-ai loads the Bedrock implementation through a variable specifier that no bundler can follow, so the
      // esbuild dist bundle and the `bun --compile` binary would both ship without it. This module's literal
      // import() puts it in the bundle (a lazy chunk, loaded on the first Bedrock request).
      const [{ amazonBedrockProvider }, { registerLazyBedrockProvider }] = await Promise.all([
        import("@earendil-works/pi-ai/providers/amazon-bedrock"),
        import("@earendil-works/pi-ai/lazy-bedrock-provider"),
      ]);
      registerLazyBedrockProvider();
      (models as unknown as { setProvider(p: unknown): void }).setProvider(amazonBedrockProvider());
    }
    const key = `${route.piProvider}|${route.api}|${route.baseUrl}|${route.model}`;
    if (this.materialized?.key === key) return { models, model: this.materialized.model };
    let model: Model<Api>;
    const catalog = route.piProvider === "openai-compat" ? undefined : models.getModel(route.piProvider, route.model);
    if (catalog && catalog.api === route.api) {
      model = catalog.baseUrl === route.baseUrl ? catalog : { ...catalog, baseUrl: route.baseUrl };
    } else {
      model = {
        id: route.model, name: route.model, api: route.api, provider: route.piProvider, baseUrl: route.baseUrl,
        // Unknown ids: no price table (our ledger prices from tokens anyway) and a conservative context window.
        // An explicit ZERO_REASONING_EFFORT is also honoured on chat-completions endpoints whose model has no built-in default
        // (direct DeepSeek and other OpenAI-compatible hosts), as the legacy client did; without it the request carries none.
        reasoning: defaultReasoningEffort(route.model) !== undefined || (route.api === "openai-completions" && thinkingLevel(this.env["ZERO_REASONING_EFFORT"]) !== undefined), input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: completionTokenLimit(this.env),
      } as Model<Api>;
    }
    if (route.piProvider === "openai-compat" && !models.getProvider("openai-compat")?.getModels().some((m) => m.id === model.id && m.baseUrl === model.baseUrl && m.api === model.api)) {
      const [{ createProvider }, { openAICompletionsApi }, { openAIResponsesApi }] = await Promise.all([
        import("@earendil-works/pi-ai"),
        import("@earendil-works/pi-ai/api/openai-completions.lazy"),
        import("@earendil-works/pi-ai/api/openai-responses.lazy"),
      ]);
      const provider = createProvider({
        id: "openai-compat", name: "OpenAI-compatible", baseUrl: route.baseUrl,
        auth: { apiKey: { name: "OpenAI-compatible", resolve: async () => ({ auth: {} }) } },
        models: [model],
        api: { "openai-completions": openAICompletionsApi(), "openai-responses": openAIResponsesApi() },
      });
      (models as unknown as { setProvider(p: unknown): void }).setProvider(provider);
    }
    if ((isJsonWireProvider(route.zeroProvider) || route.zeroProvider === "azure" || route.auth?.kind === "grant") && route.api === "openai-completions") {
      // These endpoints take the plain `system` role and no `store`; the JSON adapter sets the token-cap field.
      model = { ...model, compat: { ...model.compat, supportsDeveloperRole: false, supportsStore: false, maxTokensField: "max_tokens" } } as Model<Api>;
    }
    this.materialized = { key, model };
    return { models, model };
  }

  // ── NativeRuntime ─────────────────────────────────────────────────────

  private cancelledResult(start: number, label: string, usage?: NativeRuntimeResult["usage"]): NativeRuntimeResult {
    return {
      content: [{ type: "text", text: "" }], stopReason: "error", cancelled: true,
      durationMs: Date.now() - start, error: `${label} request cancelled by operator`, ...(usage ? { usage } : {}),
    };
  }

  /** Public entry point: one attempt loop (with cross-provider failover) plus the retry-safe receipt contract. */
  async executeNative(
    system: string,
    messages: NativeMessage[],
    tools: NativeToolDef[],
    callbacks?: NativeStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<NativeRuntimeResult> {
    const result = await withRetryListener(callbacks?.onRetry, () => this.accessProgram.run(
      { config: () => this.config, assertRoute: () => this.assertAccessProgramRoute() },
      () => this.executeWithFailover(system, messages, tools, callbacks, signal),
    ));
    if (isLocalAdmissionFailure(result.error)) return result;
    // A provider refusal is terminal (it never retries or fails over: a weaker model would run the scan unannounced).
    // The error names who refused so the scan layer reports the work as not reviewed.
    const refusal = signal?.aborted ? undefined : providerRefusalOf(result);
    if (refusal) {
      const model = this.resolvedModel();
      const provider = this.route?.label ?? "pi-ai";
      diag.warn("provider_refusal", `${provider} (${model}) refused the request: ${refusal.signal}`, { provider, model, signal: refusal.id });
      return { ...result, error: providerRefusalMessage({ provider, model }, refusal, result.error ?? ""), refusal: { provider, model, signal: refusal.id, source: refusal.source } };
    }
    const acknowledgedRelayWithoutTerminal = this.route?.auth?.kind === "grant"
      && /stream ended before a terminal response event/i.test(result.error ?? "");
    if ((acknowledgedRelayWithoutTerminal || this.env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1") && (result.stopReason === "error" || result.error)) {
      return { ...result, error: `${result.error ?? "Incomplete gateway response"}. Request outcome may be unknown. Automatic replay is disabled` };
    }
    return result;
  }

  /** Advance ZERO_LLM_FALLBACK to the next usable pi-served entry. Operator cancellation never reaches here. */
  private tryFailover(reason: FailoverReason): boolean {
    if (this.config.cyberAccessProgram !== undefined) return false;
    while (this.fallbackIndex < this.fallbackChain.length) {
      const entry = this.fallbackChain[this.fallbackIndex++]!;
      if (!entry.credentials) {
        diag.warn("failover_provider_skipped", `ZERO_LLM_FALLBACK: skipping ${entry.provider} (auth env missing)`, { provider: entry.provider, model: entry.model, cause: "auth-env-missing" });
        continue;
      }
      let route: PiRoute;
      try {
        // A ChatGPT Codex entry holds no key; its OAuth state is resolved from this runtime's environment.
        const credentials = entry.provider === "chatgpt-codex" ? { ...entry.credentials, auth: { kind: "codex" as const, state: resolveChatGptCodexAuthState(this.env) } } : entry.credentials;
        route = buildPiRoute(entry.provider, credentials, normalizeModelForProvider(entry.provider, entry.model), this.env);
      } catch (error) {
        const cause = error instanceof PiRouteError ? error.diagnostics?.reason ?? "invalid_config" : "connection-setup-failed";
        const message = cause === "missing_key" ? "credentials missing"
          : cause === "invalid_config" ? "invalid provider configuration" : "connection setup failed";
        diag.warn("failover_provider_skipped", `ZERO_LLM_FALLBACK: skipping ${entry.provider} (${message})`, {
          provider: entry.provider, model: entry.model, cause,
        });
        continue;
      }
      // The legacy client keeps the primary's effort across a failover; only the credentials and model change.
      this.route = this.route?.configuredEffort ? { ...route, configuredEffort: this.route.configuredEffort } : route;
      this.admissionCache.clear();
      diag.warn("failover_engaged", `${reason} — failover to ${entry.provider} (${route.model})`, { reason, provider: entry.provider, model: route.model });
      return true;
    }
    return false;
  }

  private async executeWithFailover(
    system: string,
    messages: NativeMessage[],
    tools: NativeToolDef[],
    callbacks?: NativeStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<NativeRuntimeResult> {
    for (;;) {
      const outcome = await this.executeAttempt(system, messages, tools, callbacks, signal);
      if (outcome !== "failover") return outcome;
    }
  }

  private async executeAttempt(
    system: string,
    messages: NativeMessage[],
    tools: NativeToolDef[],
    callbacks?: NativeStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<NativeRuntimeResult | "failover"> {
    const start = Date.now();
    const label = this.route?.label ?? "pi-ai";
    if (!this.fixedModel && !this.route) {
      return { content: [{ type: "text", text: "" }], stopReason: "error", durationMs: 0, error: this.routeError?.message ?? "pi-ai runtime has no usable provider route" };
    }
    // Already cancelled: no request, no timer, no model materialization.
    if (signal?.aborted) return this.cancelledResult(start, label);

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.config.timeout || 120_000);
    const call = composeCallAbort(timeout.signal, signal);
    // OAuth routes hold no key: pi only needs a non-empty value, the wire fetch sends the real bearer.
    const apiKey = this.route?.auth ? "oauth-managed" : this.route?.apiKey ?? this.config.apiKey ?? "test-key";
    // Bedrock: the AWS SDK resolves its own credential chain. Only a real bearer token is passed as apiKey.
    const bedrockChain = this.route?.zeroProvider === "bedrock";
    const bedrockToken = bedrockChain && apiKey !== BEDROCK_CREDENTIAL_CHAIN_MARKER ? apiKey : undefined;
    const redact = (text: string): string => (apiKey.length >= 8 ? text.split(apiKey).join("[redacted]") : text);
    const state: PolicyState = {};
    let keyReasoning = true, releaseBedrock: (() => void) | undefined;
    try {
      const { models, model } = this.fixedModel
        ? { models: await this.getModels(), model: this.fixedModel }
        : await this.materialize(this.route!);
      const legacyWire = model.api === "openai-responses" ? "responses" : model.api === "anthropic-messages" ? "anthropic_messages" : undefined;
      const target: PiTargetIdentity = { provider: model.provider, api: model.api, model: model.id, ...(this.route && legacyWire ? { legacy: { provider: this.route.zeroProvider, wireApi: legacyWire } } : {}) };
      if (this.route?.auth?.kind === "codex" && this.route.auth.state.accountId) target.compactionScope = this.connectionIdentity();
      // ZERO_FEATURE_RETAINED_REASONING=0 (A/B runs): never replay retained reasoning; rebuild every turn from its visible blocks.
      const context = toPiContext(system, features.retainedReasoning ? messages : messages.map(({ providerRaw: _dropped, ...rest }) => rest), tools, target);
      const effort = thinkingLevel(this.reasoningEffort) ?? thinkingLevel(this.env["ZERO_REASONING_EFFORT"]) ?? thinkingLevel(defaultReasoningEffort(model.id));
      const maxTokens = Math.min(model.maxTokens, completionTokenLimit(this.env, model.maxTokens), this.requestOptions.maxTokens ?? Number.POSITIVE_INFINITY);
      const rawFetch = this.requestOptions.fetch;
      const rawBase = this.route?.rawBaseUrl ?? model.baseUrl;
      const routeContext = this.route && !this.fixedModel ? {
        env: this.env, system, maxTokens, conversationId: this.#conversationId, baseFetch: rawFetch ?? modelFetch,
        admit: async (url: URL, init: RequestInit) => {
          if (this.env["ZERO_REQUIRE_REQUEST_ADMISSION"] === "1") {
            await checkRequestAdmission({ baseUrl: rawBase, admissionCache: this.admissionCache, signal: call.signal, ...(rawFetch ? { baseFetch: rawFetch } : {}) }, url, init, this.route!.model);
          }
        },
        ...(this.requestOptions.onPayload ? { innerOnPayload: this.requestOptions.onPayload } : {}),
      } : undefined;
      const authContext = routeContext ? {
        ...routeContext, tools, responsesEffort: this.responsesEffort(this.route!.model),
        explicitEffort: this.reasoningEffort ?? this.route!.configuredEffort,
        compactionTokens: this.config.serverCompactionTokens === undefined ? undefined : Math.max(1000, this.config.serverCompactionTokens),
        entraTokens: () => this.entraTokens(), onFailure: (error: Error) => { state.failure ??= error; },
        siwcModels: (signal?: AbortSignal) => this.siwcCatalog(signal),
        resetSiwcModels: () => { this.siwcModelSlugs = undefined; },
      } : undefined;
      // A relay is planned first: its provider label (azure, openai, ...) must never select a direct-credential plan.
      const keyPlan = this.route && routeContext && authContext
        ? planGrantRoute(this.route, authContext) ?? planKeyRoute(this.route, routeContext) ?? planAuthRoute(this.route, authContext)
        : undefined;
      const cyber = this.config.cyberAccessProgram;
      const upstreamFetch = keyPlan?.baseFetch ?? rawFetch;
      const planFetch: typeof fetch | undefined = this.route?.zeroProvider === "chatgpt-codex"
        ? async (input, init) => normalizeCodexSse(await (upstreamFetch ?? modelFetch)(input, init))
        : upstreamFetch;
      // A program's confirmation is read off the reply stream as it passes; the program itself rides the request body.
      const programFetch = cyber !== undefined ? observeAccessProgramFetch(planFetch ?? modelFetch, (response) => this.accessProgram.observe(response)) : planFetch;
      let workbenchRequestId: string | undefined;
      const baseFetch: typeof fetch | undefined = this.relay?.proxy && programFetch
        ? async (input, init) => {
          const response = await programFetch(input, init);
          workbenchRequestId = parseWorkbenchRequestId(response.headers.get(WORKBENCH_REQUEST_ID_HEADER));
          return response;
        }
        : programFetch;
      // pi coerces a missing or malformed usage into numbers; the receipt is validated off the raw stream instead.
      const boundedMessages = model.api === "anthropic-messages" && this.env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1";
      const boundedGemini = model.api === "google-generative-ai" && this.env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1";
      const boundedWire = boundedMessages ? "messages" : boundedGemini ? "gemini" : undefined;
      const receiptObserver = USAGE_RECEIPT_APIS.has(model.api) || boundedWire
        ? createUsageObserver(Boolean(target.compactionScope) && features.retainedReasoning, boundedWire, keyPlan?.requireChatDone) : undefined;
      const wireFetch = receiptObserver ? receiptObserver.wrap(baseFetch ?? modelFetch) : baseFetch;
      keyReasoning = keyPlan?.retainsReasoning ?? true;
      const provider = this.route?.zeroProvider;
      const directKeyRoute = !this.route?.auth && !this.fixedModel && !rawFetch && !keyPlan && !this.relay && cyber === undefined;
      const directAuthenticationProvider = directKeyRoute && (
        (provider === "deepseek" && model.api === "openai-completions") ||
        (provider === "openai" && (model.api === "openai-responses" || model.api === "openai-completions")) ||
        (provider === "anthropic" && model.api === "anthropic-messages")
      ) ? provider : undefined;
      const options: SimpleStreamOptions & ModelsRequestTransforms = {
        ...this.requestOptions,
        ...(bedrockChain ? (bedrockToken ? { apiKey: bedrockToken } : {}) : { apiKey }),
        ...(bedrockChain ? { env: awsProviderEnv(this.env, this.route?.baseUrl), ...(bedrockRegion(this.env) ? { region: bedrockRegion(this.env) } : {}) } : {}),
        signal: call.signal,
        sessionId: this.#conversationId,
        maxTokens,
        // Retry/backoff/failover live in the policy fetch (one budget, our semantics); pi's SDK-level retry is off.
        maxRetries: 0,
        fetch: createPolicyFetch({
          env: this.env, label, baseUrl: keyPlan ? rawBase : this.route?.baseUrl ?? model.baseUrl, state, signal: call.signal, operatorAborted: () => call.operatorAborted(),
          tryFailover: (reason) => this.tryFailover(reason), admissionCache: this.admissionCache,
          ...(wireFetch ? { baseFetch: wireFetch } : {}),
          ...(keyPlan?.transformsBody ? { admissionAfterTransform: true } : {}),
          ...(this.relay && !this.relay.proxy ? { remoteTransport: true } : {}),
          directAuthenticationProvider,
        }),
        // pi owns Anthropic cache_control breakpoint placement; "short" is its 5-minute tier (our 1.25x write rate).
        ...(model.provider === "anthropic" ? { cacheRetention: features.promptCache ? "short" as const : "none" as const } : {}),
        // Attribution headers the default runtime sends to OpenRouter; Go session headers keyed on the destination.
        ...(this.route ? { headers: {
          ...this.requestOptions.headers,
          ...(this.route.zeroProvider === "openrouter" ? { "HTTP-Referer": "https://0.security", "X-Title": "0 Security Scanner" } : {}),
          ...sessionHeaders(this.route, this.#conversationId), ...withoutOpenAiAccountHeaders(this.route),
        } } : {}),
        ...(model.reasoning && effort ? { reasoning: effort } : {}),
        ...keyPlan?.options,
      };
      if (cyber !== undefined) options.onPayload = withAccessProgramPayload(options.onPayload, cyber);
      if (model.provider === "anthropic" && model.api === "anthropic-messages" && model.reasoning && (model.compat as { forceAdaptiveThinking?: boolean } | undefined)?.forceAdaptiveThinking === true && features.retainedReasoning) {
        options.onPayload = withAdaptiveThinkingPayload(options.onPayload);
      }
      // Opt-in server-side compaction on any Responses wire; routes that rebuild the body (Azure, Codex, plan) already carry it.
      if (this.config.serverCompactionTokens !== undefined && model.api === "openai-responses") {
        options.onPayload = withServerCompactionPayload(options.onPayload, Math.max(1000, this.config.serverCompactionTokens));
      }

      const routeProvider = this.route?.zeroProvider;
      if (this.env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1" && model.api === "openai-responses"
        && routeProvider !== "chatgpt-codex" && routeProvider !== "chatgpt-plan" && routeProvider !== "xai") {
        if (maxTokens < 16) throw new Error("Bounded Responses requires at least 16 output tokens; no inference request sent.");
        const adapt = options.onPayload;
        options.onPayload = async (body, selected) => boundedResponsesPayload((await adapt?.(body, selected)) ?? body, maxTokens);
      }

      if (boundedMessages) {
        const adapt = options.onPayload;
        options.onPayload = async (body, selected) => boundedAnthropicMessagesPayload((await adapt?.(body, selected)) ?? body, maxTokens);
      }

      if (this.env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1" && model.api === "openai-completions") {
        const adapt = options.onPayload;
        const canonical = routeProvider === "openai" && /^https:\/\/api\.openai\.com\/v1\/?$/.test(rawBase);
        // The direct OpenAI relay already applies its required streamed Chat wire in the transport plan.
        const openAiGrant = routeProvider === "openai" && this.route?.auth?.kind === "grant";
        if (canonical) {
          options.onPayload = async (body, selected) => boundedOpenAiChatPayload((await adapt?.(body, selected)) ?? body, maxTokens);
        } else if (!openAiGrant) {
          options.onPayload = async (body, selected) => {
            const field = (body as { max_tokens?: unknown } | undefined)?.max_tokens === undefined ? "max_completion_tokens" : "max_tokens";
            return boundedChatPayload((await adapt?.(body, selected)) ?? body, maxTokens, field);
          };
        }
      }
      if (boundedGemini && !keyPlan?.transformsBody) options.fetch = boundedGoogleFetch(options.fetch ?? modelFetch, maxTokens);
      else if (model.api === "bedrock-converse-stream") releaseBedrock = await applyBedrockEgress(options, this.env, this.route?.baseUrl ?? model.baseUrl, model.id, state); // No fetch hook: the egress guard rides the SDK's proxy setting.

      const maxAttempts = this.route?.auth?.kind === "grant" || this.env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1" ? 1 : llmStreamMaxAttempts();
      let final: AssistantMessage | undefined;
      let retriedTimes = 0;
      for (let attempt = 1; ; attempt++) {
        let emitted = false;
        const stream = models.streamSimple(model, context, options);
        for await (const event of stream as AsyncIterable<AssistantMessageEvent>) {
          switch (event.type) {
            case "text_delta":
              emitted = true;
              if (event.delta) callbacks?.onDelta?.("assistant_response", event.delta);
              break;
            case "thinking_delta":
              emitted = true;
              if (event.delta) callbacks?.onDelta?.("reasoning", event.delta);
              break;
            case "thinking_end": {
              const text = event.content.trim();
              if (text) callbacks?.onThinking?.(text);
              break;
            }
            case "toolcall_start":
              emitted = true;
              break;
            case "done": final = event.message; break;
            case "error": final = event.error; break;
            default: break;
          }
        }
        final ??= await stream.result();
        // A fallback entry was engaged inside the fetch layer: re-issue the whole request on the new route.
        if (state.failover && !call.operatorAborted() && !signal?.aborted) return "failover";
        const unknownOutcome = /automatic replay (?:is )?disabled|outcome.{0,30}unknown/i.test(state.failure?.message ?? final.errorMessage ?? "");
        const terminal = receiptObserver?.observed()?.terminal;
        const retryable = !terminal && final.stopReason === "error" && !state.failure && state.httpStatus === undefined && !unknownOutcome && !call.operatorAborted() && !signal?.aborted
          && !timeout.signal.aborted && !emitted && (await isRetryable(final));
        if (!retryable) break;
        // Budget spent on a still-transient outcome: keep failing the turn, but say it retried (a persistent empty stream is not a blip).
        if (attempt >= maxAttempts) { if (maxAttempts > 1) retriedTimes = maxAttempts; break; }
        const backoff = attempt === 1 ? 500 : 1000;
        diag.warn("stream_retry", `${label} stream ended without a final response — retrying (attempt ${attempt + 1}/${maxAttempts}) after ${backoff}ms`,
          { provider: label, attempt: attempt + 1, max_attempts: maxAttempts, backoff_ms: backoff });
        final = undefined;
        await sleep(backoff, call.signal);
        if (call.signal.aborted) break;
      }
      // A local admission failure proves no inference POST even when cancellation arrived during the catalog read: keep that accounting authority.
      if (state.failure && isLocalAdmissionFailure(state.failure.message) && call.operatorAborted()) {
        return { content: [{ type: "text", text: "" }], stopReason: "error", durationMs: Date.now() - start, error: redact(state.failure.message), cancelled: true };
      }
      if (!final) return call.operatorAborted() ? this.cancelledResult(start, label) : this.errorResult(start, label, "request aborted", timeout.signal.aborted);

      const receipt = receiptObserver?.observed();
      // A receipt seen on the stream is authoritative (invalid means unknown); otherwise fall back to pi's own count.
      const measuredUsage = receipt ? receipt.usage : mapPiUsage(final.usage);
      const usage = measuredUsage && workbenchRequestId ? { ...measuredUsage, workbenchRequestId } : measuredUsage;
      let cost = final.usage.cost?.total ?? 0;
      if (receipt && !receipt.usage) cost = 0;
      else if (receipt?.usage && (boundedWire || final.stopReason === "error" || final.stopReason === "aborted") && !final.usage.cost?.totalFromProvider) {
        cost = priceTerminalUsage(model, receipt.usage);
      }
      this.lastCostUsd = cost;
      this.totalCostUsd += cost;
      if (receipt ? receipt.usage !== undefined : usage!.inputTokens > 0 || usage!.outputTokens > 0) callbacks?.onUsage?.(usage!);

      if (final.stopReason === "aborted" || final.stopReason === "error") {
        if (call.operatorAborted()) return this.cancelledResult(start, label, receipt?.usage ? usage : undefined);
        if (state.failure) return { ...this.failureResult(start, label, state.failure, redact, timeout.signal.aborted), ...(state.unbilledRejection === 0 && !timeout.signal.aborted && !receipt?.usage ? { unbilledRejection: 0 } : {}) };
        // Some pi api modules (the Google SDK) drop the HTTP status from their message; keep it, as the default client did.
        const text = redact(final.errorMessage ?? "unknown error");
        const status = state.httpStatus !== undefined && !text.includes(String(state.httpStatus)) ? `${state.httpStatus} ` : "";
        const result = this.errorResult(start, label, `${status}${text}${retriedTimes ? ` (retried ${retriedTimes} times)` : ""}`, timeout.signal.aborted, usage);
        const live = !timeout.signal.aborted && !signal?.aborted, unbilled = live && !receipt?.usage ? state.unbilledRejection : undefined;
        return unbilled !== undefined ? { ...result, unbilledRejection: unbilled } : state.authenticationRejected && live ? { ...result, authenticationRejected: true } : result;
      }
      // Operator pressed Esc after the provider finished but before we returned: honour it.
      if (call.operatorAborted()) return this.cancelledResult(start, label, receipt?.usage ? usage : undefined);

      const completedOutput = receipt?.completedOutput;
      const retained = target.compactionScope && completedOutput
        ? retainResponsesCompaction(final, completedOutput, target.compactionScope) : final;
      const converted = fromPiAssistant(retained, target);
      // kimi / z-ai / OpenCode-Claude never had their thinking replayed; keep it out of the sidecar.
      if (!keyReasoning) delete converted.providerRaw;
      // A provider-confirmed Responses output cap is a checkpoint, not a failure: only the observed text survives (a
      // finished call may be incomplete in intent, an unfinished one is partial), and consumers continue with a NEW request.
      const outputCap = model.api === "openai-responses" && final.stopReason === "length" && final.rawStopReason === "incomplete.max_output_tokens";
      if (outputCap) {
        const discardedToolCalls = converted.content.filter((b) => b.type === "tool_use").length;
        const text = converted.content.filter((b) => b.type === "text");
        return {
          content: text.length ? text : [{ type: "text", text: "" }],
          stopReason: "max_tokens",
          checkpoint: { reason: "max_output_tokens", ...(final.responseId ? { responseId: final.responseId } : {}), discardedToolCalls },
          ...(usage ? { usage } : {}),
          durationMs: Date.now() - start,
        };
      }
      const result: NativeRuntimeResult = {
        content: converted.content,
        stopReason: mapPiStopReason(final.stopReason, converted.content.some((b) => b.type === "tool_use")),
        ...(usage ? { usage } : {}),
        durationMs: Date.now() - start,
        ...(converted.providerRaw ? { providerRaw: converted.providerRaw } : {}),
      };
      return result;
    } catch (error) {
      if (call.operatorAborted()) return this.cancelledResult(start, label);
      if (state.failover && !signal?.aborted) return "failover";
      if (state.failure) return this.failureResult(start, label, state.failure, redact, timeout.signal.aborted);
      const message = redact(error instanceof Error ? error.message : String(error));
      return this.errorResult(start, label, message, timeout.signal.aborted);
    } finally {
      clearTimeout(timer);
      releaseBedrock?.();
      call.dispose();
    }
  }

  /** Typed policy failures keep the default runtime's exact error text conventions. */
  private failureResult(start: number, label: string, failure: Error, redact: (t: string) => string, timedOut: boolean): NativeRuntimeResult {
    const message = redact(failure.message);
    // Quota and local-admission errors are reported verbatim (callers key on their prefixes); the rest as API errors.
    if (failure instanceof QuotaExhaustedError || isLocalAdmissionFailure(failure.message)) {
      return { content: [{ type: "text", text: "" }], stopReason: "error", durationMs: Date.now() - start, error: message };
    }
    const unknownOutcome = /automatic replay (?:is )?disabled|outcome.{0,30}unknown/i.test(message);
    return {
      content: [{ type: "text", text: "" }], stopReason: "error", durationMs: Date.now() - start,
      ...(timedOut ? { timedOut: true } : {}),
      error: timedOut ? `${label} API request timed out${unknownOutcome ? "; request outcome may be unknown. Automatic replay is disabled" : ""}` : `${label} API error: ${message}`,
    };
  }

  private errorResult(start: number, label: string, message: string, timedOut: boolean, usage?: NativeRuntimeResult["usage"]): NativeRuntimeResult {
    return {
      content: [{ type: "text", text: "" }],
      stopReason: "error",
      durationMs: Date.now() - start,
      ...(usage ? { usage } : {}),
      ...(timedOut ? { timedOut: true } : {}),
      error: timedOut ? `${label} API request timed out` : `${label} API error: ${message}`,
    };
  }

  // ── legacy single-shot Runtime ────────────────────────────────────────

  async execute(prompt: string, context?: RuntimeContext): Promise<RuntimeResult> {
    const start = Date.now();
    const result = await this.executeNative(
      context?.systemPrompt ?? "",
      [{ role: "user", content: [{ type: "text", text: prompt }] }],
      [],
      undefined,
      context?.signal,
    );
    const output = result.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const failed = result.stopReason === "error";
    return {
      output,
      exitCode: result.cancelled ? null : failed ? 1 : 0,
      timedOut: result.timedOut === true,
      durationMs: Date.now() - start,
      ...(result.usage ? { usage: result.usage } : {}),
      ...(failed && result.error ? { error: result.error } : {}),
    };
  }
}

/** The wire a route speaks, in the legacy vocabulary used by worker bindings and the broker. */
function wireOfRoute(route: PiRoute): "responses" | "chat_completions" | "anthropic_messages" | "google_generate_content" {
  return route.api === "openai-responses" ? "responses" : route.api === "anthropic-messages" ? "anthropic_messages"
    : route.api === "google-generative-ai" ? "google_generate_content" : "chat_completions";
}

/**
 * The environment a runtime reads. The ChatGPT plan is host-injected and sealed: ambient process env (keys,
 * admission, fallback chains) never reaches it, exactly as in the legacy client.
 */
function piEnv(config: RuntimeConfig, sealed: boolean): Readonly<NodeJS.ProcessEnv> {
  // A transport grant is sealed the same way: it holds no credential and reads no ambient policy.
  if (config.providerTransport) {
    const cap = config.providerTransport.boundedOutputTokens;
    return Object.freeze({
      ...(cap !== undefined ? { ZERO_MAX_COMPLETION_TOKENS: String(cap), ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1" } : {}),
    });
  }
  if (config.provider === "chatgpt-plan") return Object.freeze({});
  // A sealed runtime may use an explicitly supplied Codex path, but never discover one in the worker's home.
  return Object.freeze(sealed
    ? { ZERO_CODEX_AUTH_JSON_PATH: "", ...config.env }
    : { ...process.env, ...config.env });
}

/** AWS_* settings forwarded to pi's provider-scoped env so config.env wins over the process env. */
function awsProviderEnv(env: Readonly<NodeJS.ProcessEnv>, baseUrl?: string): Record<string, string> {
  const aws = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && /^AWS_/.test(e[0])));
  // The SDK speaks HTTP/2 by default, which needs TLS. A plain-http endpoint (a local stub or an internal proxy) can only work over HTTP/1.1.
  if (baseUrl && /^http:\/\//i.test(baseUrl) && aws["AWS_BEDROCK_FORCE_HTTP1"] === undefined) aws["AWS_BEDROCK_FORCE_HTTP1"] = "1";
  return aws;
}

async function isRetryable(message: AssistantMessage): Promise<boolean> {
  const { isRetryableAssistantError } = await import("@earendil-works/pi-ai");
  return isRetryableAssistantError(message);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = (): void => { clearTimeout(timer); resolve(); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
