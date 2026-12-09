/**
 * Experimental opt-in `RoderRuntime` (`ZERO_RUNTIME=roder`) on `runtime/providers/`.
 *
 * Zero shipped native binary or `.wasm` blob:
 *  - WebAssembly mode: injected `wasmCore` or `ZERO_RODER_WASM_PATH` runs pure
 *    wire mapping + stream parsing in WASM paired with 0security's `modelFetch`.
 *  - External binary mode: injected `client` or `ZERO_RODER_PATH` talks to an
 *    operator-supplied `roder-0sec serve` binary over multiplexed NDJSON stdio.
 *  - Fails fast naming both env vars when neither backend is configured.
 */
import { createHash, randomUUID } from "node:crypto";
import { VERSION } from "../../shared/index.js";
import { diag } from "../../diagnostics/channel.js";
import { LLM_429_MAX_RETRIES, LLM_MAX_RETRIES, resolveLimit } from "../../shared/limits.js";
import type { SiwcConnection } from "../siwc-connection.js";
import type { CodexCatalogModel } from "../codex-models.js";
import type { PrivateWorkerRuntimeBinding } from "../providers/worker-binding.js";
import { completionTokenLimit } from "../providers/usage-parsing.js";
import { QuotaExhaustedError, composeCallAbort, delayWithAbort, llmStreamIdleTimeoutMs, withRetryListener } from "../providers/retry.js";
import { getFallbackChain, resolveFailoverProvider, type ApiProviderConnection, type FallbackEntry } from "../providers/fallback.js";
import { isLocalAdmissionFailure } from "../request-admission.js";
import {
  BEDROCK_CREDENTIAL_CHAIN_MARKER, CODEX_CLIENT_VERSION, CODEX_PROTOCOL_HEADERS, PROCESS_SESSION_ID,
  defaultReasoningEffort, normalizeModelForProvider, parseCodexAzureConfig, type ApiProvider, type WireApi,
} from "../providers/provider-config.js";
import { AUTO_MODEL_SENTINEL, DEFAULT_PROVIDER_MODELS, providerForModel, type ApiRuntimeDiagnostics } from "../providers/provider-detect.js";
import {
  chatGptCodexAuthStates, codexAuthStateKey, readChatGptCodexAuthFile, readChatGptCodexEnv,
  refreshChatGptCodexAuthState, resolveChatGptCodexAuthState, type ChatGptCodexAuthState,
} from "../providers/codex-auth.js";
import type {
  CyberAccessProgram, NativeContentBlock, NativeMessage, NativeRuntime, NativeRuntimeResult,
  NativeStreamCallbacks, NativeToolDef, Runtime, RuntimeConfig, RuntimeContext, RuntimeResult, SubagentModelSelection,
} from "../types.js";
import { findRoderBinary, resolveRoderBinary } from "./binary.js";
import {
  RoderClient, RoderProcessExitError, getSharedRoderClient, resetRoderRateLimitCooldowns, roderRateLimitKey,
  type RoderCodexAuthConfig, type RoderErrorEvent, type RoderFauxResponseSpec, type RoderInferRequest,
  type RoderServeEvent, type RoderTerminalEvent,
} from "./client.js";
import { fromRoderResult, mapRoderStopReason, mapRoderUsage, toRoderMessages, toRoderTools, type RoderTargetIdentity } from "./convert.js";
import { buildRoderRoute, resolveRoderRoute, routeForModel, wireApiForRoderRoute, type RoderRoute } from "./route.js";
import { executeRoderWasmTurn, findRoderWasmPath, loadRoderWasmCore, type RoderWasmCore, type RoderWasmHttpClient } from "./wasm.js";

export const RODER_RUNTIME_ENV_KEY = "ZERO_RUNTIME";
export const RODER_RUNTIME_ENV_VALUE = "roder";
export { resetRoderRateLimitCooldowns };

/** True only when the operator explicitly opted into `ZERO_RUNTIME=roder`. */
export function isRoderRuntimeSelected(
  env: Readonly<Record<string, string | undefined>> = process.env,
  override?: Readonly<Record<string, string | undefined>>,
): boolean {
  return (override?.[RODER_RUNTIME_ENV_KEY] ?? env[RODER_RUNTIME_ENV_KEY])?.trim().toLowerCase() === RODER_RUNTIME_ENV_VALUE;
}

export interface RoderRuntimeOptions {
  route?: RoderRoute;
  sealedEnv?: boolean;
  codexAuthState?: ChatGptCodexAuthState;
  reasoningEffort?: string;
  /** Injected WebAssembly Roder core (precedence over `ZERO_RODER_WASM_PATH` and binary). */
  wasmCore?: RoderWasmCore;
  /** Optional HTTP transport override for WASM backend tests (defaults to `modelFetch`). */
  httpClient?: RoderWasmHttpClient;
  /** Test seam: explicit `RoderClient` instance for external NDJSON stdio mode. */
  client?: RoderClient;
  /** Explicit override path to an external `roder-0sec` executable. */
  binaryPath?: string;
  /** Test seam: deterministic offline responses with zero binary or network I/O. */
  fauxResponses?: Array<RoderFauxResponseSpec | (() => RoderFauxResponseSpec)>;
  headers?: Record<string, string>;
  maxTokens?: number;
}

const WORKER_ENV_RE =
  /^(?:(?:OPENAI|OPENROUTER|ANTHROPIC|AZURE_OPENAI|DEEPSEEK|Z_AI|KIMI|QWEN|XAI|OPENCODE|CLINE|TOGETHER|GMI|COPILOT|GOOGLE|GEMINI|AWS|BEDROCK)_|ZERO_(?:CHATGPT_|GEMINI_|COPILOT_|LLM_|REASONING_|REGION_OVERRIDE$|ZAI_THINKING_BUDGET$|MODEL$|BEDROCK_MODEL$|SELECTED_PROVIDER$|FORCE_PROVIDER$|PROVIDER$|REQUIRE_|SUPPRESS_PROVIDER_STARTUP_LOG$|CODEX_AUTH_JSON_PATH$|RODER_(?:PATH|WASM_PATH)$|RUNTIME$))/;

const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  const n = raw?.trim() ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

function shareCodexAuthState(state: ChatGptCodexAuthState): ChatGptCodexAuthState {
  const key = codexAuthStateKey(state);
  const existing = chatGptCodexAuthStates.get(key);
  if (existing) return existing;
  chatGptCodexAuthStates.set(key, state);
  return state;
}

const awsEnvSubset = (env: Readonly<NodeJS.ProcessEnv>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && (/^AWS_/.test(e[0]) || e[0] === "BEDROCK_BASE_URL")));

const resolveFallbacks = (env: Readonly<NodeJS.ProcessEnv>): Array<FallbackEntry & { credentials?: ApiProviderConnection }> =>
  getFallbackChain(env).map((entry) => ({ ...entry, credentials: resolveFailoverProvider(entry.provider, entry.model, env) }));

const STALE_PREVIOUS_RESPONSE_RE =
  /previous_response_not_found|invalid[^a-z0-9]*previous_response_id|previous_response_id[^a-z0-9]*(?:invalid|not found|expired|unknown)/i;

/** True when a Responses/Codex error reports a rejected, missing, or expired `previous_response_id`. */
export function isStalePreviousResponseError(message: string): boolean {
  return STALE_PREVIOUS_RESPONSE_RE.test(message);
}

const OUTPUT_EVENT_TYPES = new Set<RoderServeEvent["type"]>([
  "text_delta",
  "reasoning_delta",
  "reasoning_end",
  "tool_call_start",
  "tool_call_delta",
  "tool_call_done",
]);

const errorResult = (start: number, error: string, extra?: Partial<NativeRuntimeResult>): NativeRuntimeResult => ({
  content: [{ type: "text", text: "" }], stopReason: "error", durationMs: Date.now() - start, error, ...extra,
});

export class RoderRuntime implements Runtime, NativeRuntime {
  readonly type = "api" as const;

  private config: RuntimeConfig;
  private env: Readonly<NodeJS.ProcessEnv>;
  private readonly sealedEnv: boolean;
  private route?: RoderRoute;
  private routeError?: Error;
  private codexAuthState?: ChatGptCodexAuthState;
  private fallbackChain: Array<FallbackEntry & { credentials?: ApiProviderConnection }> = [];
  private fallbackIndex = 0;
  private conversationId = randomUUID();
  private reasoningEffort?: string;
  private readonly wasmCoreOverride?: RoderWasmCore;
  private readonly httpClientOverride?: RoderWasmHttpClient;
  private readonly clientOverride?: RoderClient;
  private readonly binaryPathOverride?: string;
  private readonly extraHeaders?: Record<string, string>;
  private readonly maxTokensCap?: number;
  private readonly fauxQueue?: Array<RoderFauxResponseSpec | (() => RoderFauxResponseSpec)>;
  private fauxCursor = 0;
  private readonly inflightRequests = new Set<Promise<unknown>>();

  constructor(config: RuntimeConfig, options: RoderRuntimeOptions = {}) {
    this.config = { ...config, ...(config.agentModels ? { agentModels: Object.freeze({ ...config.agentModels }) } : {}) };
    this.sealedEnv = options.sealedEnv === true;
    this.env = Object.freeze(this.sealedEnv ? { ...config.env } : { ...process.env, ...config.env });
    this.wasmCoreOverride = options.wasmCore;
    this.httpClientOverride = options.httpClient;
    this.clientOverride = options.client;
    this.binaryPathOverride = options.binaryPath;
    this.extraHeaders = options.headers;
    this.maxTokensCap = options.maxTokens;
    this.fauxQueue = options.fauxResponses ? [...options.fauxResponses] : undefined;
    if (options.reasoningEffort) this.reasoningEffort = options.reasoningEffort;
    if (options.codexAuthState) this.codexAuthState = options.codexAuthState;
    if (options.route) {
      this.route = options.route;
      if (!this.codexAuthState && this.route.zeroProvider === "chatgpt-codex") this.initCodexAuth(this.env);
    } else if (!this.fauxQueue) {
      this.resolveRoute();
    }
  }

  private effectiveEnv(): Readonly<NodeJS.ProcessEnv> {
    return this.sealedEnv ? this.env : { ...process.env, ...this.config.env };
  }

  private initCodexAuth(env: Readonly<NodeJS.ProcessEnv>): void {
    const needsCodex = this.route?.zeroProvider === "chatgpt-codex" || this.fallbackChain.some((e) => e.provider === "chatgpt-codex");
    if (needsCodex && (readChatGptCodexEnv(env) || readChatGptCodexAuthFile(env))) this.codexAuthState = resolveChatGptCodexAuthState(env);
    else if (this.route?.zeroProvider !== "chatgpt-codex") this.codexAuthState = undefined;
  }

  private applyResolvedRoute(config: RuntimeConfig, env: Readonly<NodeJS.ProcessEnv>, route: RoderRoute): void {
    this.config = config; this.env = env; this.route = route; this.routeError = undefined;
    this.fallbackChain = resolveFallbacks(env); this.fallbackIndex = 0;
    this.initCodexAuth(env);
  }

  private resolveRoute(): void {
    try { this.applyResolvedRoute(this.config, this.env, resolveRoderRoute(this.config, this.env)); }
    catch (error) { this.route = undefined; this.routeError = error instanceof Error ? error : new Error(String(error)); }
  }

  private resolveBackend(env: Readonly<NodeJS.ProcessEnv>): { kind: "wasm"; core: RoderWasmCore } | { kind: "binary"; client: RoderClient } {
    if (this.wasmCoreOverride) return { kind: "wasm", core: this.wasmCoreOverride };
    const loadedWasm = loadRoderWasmCore(env);
    if (loadedWasm) return { kind: "wasm", core: loadedWasm };
    if (this.clientOverride) return { kind: "binary", client: this.clientOverride };
    const binaryPath = this.binaryPathOverride ? resolveRoderBinary({ ...env, ZERO_RODER_PATH: this.binaryPathOverride }) : resolveRoderBinary(env);
    return { kind: "binary", client: getSharedRoderClient(binaryPath) };
  }

  // ── identity & diagnostics ────────────────────────────────────────────

  get outputTokenLimit(): number | undefined {
    const provider = this.resolvedProvider();
    return provider === "chatgpt-codex" || provider === "chatgpt-plan" ? undefined : completionTokenLimit(this.effectiveEnv());
  }
  resolvedModel(): string { return this.route?.model ?? this.config.model ?? ""; }
  resolvedProvider(): string { return this.route?.zeroProvider ?? this.config.provider ?? (this.fauxQueue ? "faux" : "roder"); }
  resolvedPricingModel(): string {
    const provider = this.resolvedProvider();
    const model = this.resolvedModel();
    return provider === "chatgpt-codex" || provider === "google" ? model : `${provider}/${model}`;
  }
  modelSelection(): { agentModels: Record<string, string>; singleModel: boolean; autoRoute: boolean } {
    return { agentModels: { ...this.config.agentModels }, singleModel: this.config.singleModel === true, autoRoute: this.config.autoRoute === true };
  }

  accessibleModels(): string[] {
    const models = new Set<string>(this.resolvedModel() ? [this.resolvedModel()] : []);
    for (const provider of this.accessibleProviders()) {
      const def = DEFAULT_PROVIDER_MODELS[provider];
      if (def) models.add(def);
    }
    return [...models];
  }

  private isModelAccessible(model: string): boolean {
    return providerForModel(model, this.env) !== undefined || this.accessibleModels().includes(model);
  }

  private hasRouteAuth(): boolean {
    return Boolean(this.route && (this.route.apiKey.length > 0 || (this.route.zeroProvider === "chatgpt-codex" && this.codexAuthState)));
  }

  getConfigurationDiagnostics(): ApiRuntimeDiagnostics {
    if (this.fauxQueue) return { valid: true, provider: this.resolvedProvider() as ApiProvider, providerLabel: "Roder (faux)" };
    if (!this.route) {
      const message = this.routeError?.message ?? "roder runtime has no usable provider route";
      return { valid: false, provider: (this.config.provider ?? "anthropic") as ApiProvider, providerLabel: "roder", reason: /api key|credential/i.test(message) ? "missing_key" : "invalid_config", fatalError: message };
    }
    if (!this.hasRouteAuth()) {
      return { valid: false, provider: this.resolvedProvider() as ApiProvider, providerLabel: this.route.label, reason: "missing_key", fatalError: `No credentials configured for ${this.route.label}` };
    }
    try { this.resolveBackend(this.effectiveEnv()); } catch (err) {
      return { valid: false, provider: this.resolvedProvider() as ApiProvider, providerLabel: this.route.label, reason: "invalid_config", fatalError: err instanceof Error ? err.message : String(err) };
    }
    return { valid: true, provider: this.resolvedProvider() as ApiProvider, providerLabel: this.route.label };
  }

  // ── console surface ───────────────────────────────────────────────────

  connectionIdentity(): string | undefined {
    if (!this.route) return undefined;
    if (this.route.zeroProvider === "chatgpt-codex") {
      const state = this.codexAuthState;
      const identity = state?.accountId ? [this.route.zeroProvider, "account", state.accountId]
        : state ? [this.route.zeroProvider, "credential", state.refreshToken || state.accessToken || ""] : undefined;
      return identity?.[2] ? createHash("sha256").update(JSON.stringify(identity)).digest("hex") : undefined;
    }
    return this.route.apiKey ? createHash("sha256").update(JSON.stringify([this.route.zeroProvider, this.route.rawBaseUrl, this.route.apiKey])).digest("hex") : undefined;
  }

  reasoningConfiguration(): { effort: string; options: string[] } | null {
    if (!this.route || this.route.api !== "openai-responses" || !["openai", "chatgpt-codex"].includes(this.route.zeroProvider)) return null;
    const model = this.route.model.replace(/^openai\//, "");
    const options = /^gpt-(?:6-astra|6\.1-sol)(?:-20\d\d-\d\d-\d\d)?$/.test(model)
      ? ["low", "medium", "high", "xhigh", "max"]
      : /^gpt-(?:6-sol|6-luna|5\.6(?:-sol|-terra|-luna)?)(?:-20\d\d-\d\d-\d\d)?$/.test(model)
        ? ["none", "low", "medium", "high", "xhigh", "max"] : null;
    if (!options) return null;
    const effort = this.reasoningEffort ?? (this.effectiveEnv()["ZERO_REASONING_EFFORT"]?.trim() || undefined) ?? defaultReasoningEffort(this.route.model) ?? "medium";
    return options.includes(effort) ? { effort, options } : null;
  }

  setReasoningEffort(effort: string): void {
    const cfg = this.reasoningConfiguration();
    if (!cfg || !cfg.options.includes(effort)) throw new Error("This reasoning effort is not supported by the selected model and connection.");
    this.reasoningEffort = effort;
  }

  async codexModelCatalog(signal?: AbortSignal): Promise<CodexCatalogModel[]> {
    const state = this.codexAuthState;
    if (this.resolvedProvider() !== "chatgpt-codex" || !state) throw new Error("No active Codex subscription");
    const { loadCodexModelCatalog } = await import("../codex-models.js");
    return loadCodexModelCatalog({ signal, resolveCredentials: () => refreshChatGptCodexAuthState(state) });
  }

  async availableModelCatalog(signal?: AbortSignal): Promise<Array<{ id: string; contextTokens?: number; source?: "catalog" }>> {
    if (!this.route) throw new Error(this.routeError?.message ?? "roder runtime has no usable provider route");
    if (this.route.zeroProvider === "chatgpt-codex") return this.codexModelCatalog(signal);
    const route = this.route;
    const { discoverProviderModels } = await import("../provider-model-discovery.js");
    const headers: Record<string, string> = route.zeroProvider === "anthropic"
      ? { "x-api-key": route.apiKey, "anthropic-version": "2023-06-01" }
      : route.zeroProvider === "google" ? { "x-goog-api-key": route.apiKey } : { Authorization: `Bearer ${route.apiKey}` };
    return discoverProviderModels({
      provider: route.zeroProvider as ApiProvider, baseUrl: route.rawBaseUrl, headers, signal,
      ...(route.zeroProvider === "together" && this.env["TOGETHER_MODEL_LIST"]?.trim().toLowerCase() === "all" ? { listAll: true } : {}),
    });
  }

  publishedContextWindowTokens(): number | undefined { return undefined; }

  accessibleProviders(): ApiProvider[] {
    return (Object.keys(DEFAULT_PROVIDER_MODELS) as ApiProvider[]).filter((p) => Boolean(resolveFailoverProvider(p, DEFAULT_PROVIDER_MODELS[p] || "probe", this.env)));
  }

  refreshConnection(env: NodeJS.ProcessEnv): void {
    const effort = this.reasoningEffort;
    const merged: RuntimeConfig = {
      ...this.config, apiKey: undefined, provider: (this.route?.zeroProvider ?? this.config.provider) as RuntimeConfig["provider"],
      model: this.resolvedModel(), env: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined)),
    };
    const nextEnv = Object.freeze({ ...process.env, ...merged.env });
    this.applyResolvedRoute(merged, nextEnv, resolveRoderRoute(merged, nextEnv));
    this.reasoningEffort = effort;
  }

  useGrantedProviderTransport(): void { throw new Error("roder runtime does not support granted provider transports"); }
  workbenchCredentialResolver(): () => Promise<{ accessToken: string; accountId?: string }> { throw new Error("Host workbench credential broker requires a captured provider credential"); }
  workbenchBrokerRoute(): { baseUrl: string; wireApi: WireApi } { throw new Error("Host workbench credential broker requires a captured provider credential"); }
  setCyberAccessProgram(value: CyberAccessProgram | null): void {
    if (value !== null) throw new Error("Cyber access program requires explicit OpenAI API or ChatGPT Codex OAuth provider and its supported Responses endpoint.");
  }
  getCyberAccessProgram(): CyberAccessProgram | undefined { return undefined; }
  cyberAccessProgramConfiguration(): { confirmed?: CyberAccessProgram; requested?: CyberAccessProgram; options: CyberAccessProgram[]; unavailableReason?: string } {
    return { options: [], unavailableReason: "This runtime does not support explicit cyber access programs." };
  }

  // ── host worker bindings ──────────────────────────────────────────────

  exportPrivateWorkerBinding(): PrivateWorkerRuntimeBinding {
    if (this.config.onAccessProgram) throw new Error("Access program callback requires in-process execution; cannot serialize to a host worker.");
    if (this.codexAuthState?.inflightRefresh) throw new Error("Wait for connection refresh to finish before starting the host worker.");
    const route = this.route;
    const identity = this.connectionIdentity();
    if (!route || !identity) throw new Error("The selected runtime has no captured connection identity.");
    const env = Object.fromEntries(Object.entries(this.env).filter((e): e is [string, string] => e[1] !== undefined && WORKER_ENV_RE.test(e[0])));
    const config: RuntimeConfig = { type: "api", timeout: this.config.timeout, provider: route.zeroProvider as RuntimeConfig["provider"], model: route.model, ...this.modelSelection() };
    const { inflightRefresh: _refresh, ...codexAuthState } = this.codexAuthState ?? {};
    return structuredClone({
      config, env, provider: route.zeroProvider as ApiProvider, apiKey: route.apiKey, baseUrl: route.rawBaseUrl, model: route.model,
      wireApi: wireApiForRoderRoute(route), reasoningEffort: this.reasoningEffort, azureConfig: parseCodexAzureConfig({}),
      ...(this.codexAuthState ? { codexAuthState: codexAuthState as PrivateWorkerRuntimeBinding["codexAuthState"] } : {}),
      fallbackChain: this.fallbackChain, fallbackIndex: this.fallbackIndex, identity,
      opencodeConversationId: `ses_${this.conversationId}`, runtimeKind: "roder" as const,
    });
  }

  static fromPrivateWorkerBinding(binding: PrivateWorkerRuntimeBinding, options: RoderRuntimeOptions = {}): RoderRuntime {
    const sealed = structuredClone(binding);
    if (
      sealed.runtimeKind !== "roder" || !/^ses_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(sealed.opencodeConversationId) ||
      !sealed.identity || sealed.config.type !== "api" || sealed.config.model !== sealed.model || sealed.config.provider !== sealed.provider ||
      !Number.isFinite(sealed.config.timeout) || sealed.config.timeout <= 0
    ) throw new Error("Invalid host worker runtime binding.");
    const route = buildRoderRoute(sealed.provider, { apiKey: sealed.apiKey, baseUrl: sealed.baseUrl, wireApi: sealed.wireApi }, sealed.model);
    const codexAuthState = sealed.codexAuthState ? shareCodexAuthState(sealed.codexAuthState) : undefined;
    const runtime = new RoderRuntime({ ...sealed.config, env: sealed.env }, { ...options, route, sealedEnv: true, ...(codexAuthState ? { codexAuthState } : {}) });
    Object.defineProperty(runtime, "conversationId", { value: sealed.opencodeConversationId.slice(4) });
    runtime.fallbackChain = sealed.fallbackChain; runtime.fallbackIndex = sealed.fallbackIndex; runtime.reasoningEffort = sealed.reasoningEffort;
    if (runtime.connectionIdentity() !== sealed.identity) throw new Error("Host worker connection identity does not match the captured session.");
    return runtime;
  }

  applyPrivateWorkerBinding(binding: PrivateWorkerRuntimeBinding, options?: { replaceSelection: true }): void {
    const candidate = RoderRuntime.fromPrivateWorkerBinding(binding);
    if (
      !options?.replaceSelection &&
      (candidate.connectionIdentity() !== this.connectionIdentity() || candidate.resolvedProvider() !== this.resolvedProvider() ||
        candidate.resolvedModel() !== this.resolvedModel() || candidate.conversationId !== this.conversationId)
    ) throw new Error("Worker checkpoint does not match the current session connection and model.");
    if (options?.replaceSelection) {
      Object.defineProperty(this, "conversationId", { value: candidate.conversationId });
      this.config = candidate.config; this.reasoningEffort = candidate.reasoningEffort;
    }
    this.env = candidate.env; this.route = candidate.route; this.routeError = undefined;
    this.codexAuthState = candidate.codexAuthState; this.fallbackChain = candidate.fallbackChain; this.fallbackIndex = candidate.fallbackIndex;
  }

  async isAvailable(): Promise<boolean> {
    if (this.fauxQueue) return true;
    if (!this.hasRouteAuth()) return false;
    const env = this.effectiveEnv();
    if (this.wasmCoreOverride || this.clientOverride) return true;
    if (findRoderWasmPath(env)) { try { return loadRoderWasmCore(env) !== null; } catch { return false; } }
    return findRoderBinary(this.binaryPathOverride ? { ...env, ZERO_RODER_PATH: this.binaryPathOverride } : env) !== undefined;
  }

  async finishInvocation(): Promise<void> { await Promise.allSettled([...this.inflightRequests]); }

  // ── selection / forks ─────────────────────────────────────────────────

  reconfigure(sel: {
    cyberAccessProgram?: CyberAccessProgram | null; siwcConnection?: SiwcConnection;
    model?: string; provider?: string; agentModels?: Record<string, string>;
    singleModel?: boolean; autoRoute?: boolean; env?: NodeJS.ProcessEnv;
  }): void {
    if (sel.siwcConnection) throw new Error("roder runtime does not support ChatGPT plan connections");
    if (sel.cyberAccessProgram != null) throw new Error("roder runtime does not support cyber access programs (OpenAI Responses account headers)");
    const next: RuntimeConfig = {
      ...this.config,
      ...(sel.agentModels !== undefined ? { agentModels: Object.freeze({ ...sel.agentModels }) } : {}),
      ...(sel.singleModel !== undefined ? { singleModel: sel.singleModel } : {}),
      ...(sel.autoRoute !== undefined ? { autoRoute: sel.autoRoute } : {}),
    };
    const providerChanged = sel.provider !== undefined && sel.provider !== this.config.provider && sel.provider !== this.route?.zeroProvider;
    if (providerChanged || sel.env !== undefined) {
      const merged: RuntimeConfig = {
        ...next, ...(providerChanged ? { apiKey: undefined } : {}),
        provider: (sel.provider ?? next.provider) as RuntimeConfig["provider"],
        model: sel.model ?? (providerChanged ? undefined : next.model),
        ...(sel.env !== undefined ? { env: sel.env as Record<string, string> } : {}),
      };
      const env = Object.freeze(this.sealedEnv ? { ...merged.env } : { ...process.env, ...merged.env });
      this.applyResolvedRoute(merged, env, resolveRoderRoute(merged, env));
      if (providerChanged) this.reasoningEffort = undefined;
      return;
    }
    if (sel.model !== undefined && this.route) {
      const model = normalizeModelForProvider(this.route.zeroProvider as ApiProvider, sel.model);
      if (model !== this.route.model) this.reasoningEffort = undefined;
      this.route = routeForModel(this.route, model);
      next.model = model;
    }
    this.config = next;
  }

  async forkForSubagent(timeoutMs: number, selection?: SubagentModelSelection): Promise<RoderRuntime> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Subagent timeout must be a positive finite number");
    const parentModel = this.resolvedModel();
    const roleModel = selection?.role !== undefined && this.config.agentModels && Object.hasOwn(this.config.agentModels, selection.role)
      ? this.config.agentModels[selection.role] : undefined;
    const autoInEffect = roleModel === AUTO_MODEL_SENTINEL || (this.config.autoRoute === true && roleModel === undefined);
    const configuredModel = roleModel === AUTO_MODEL_SENTINEL ? undefined : roleModel;
    const selectedModel = this.config.singleModel ? parentModel : (selection?.model ?? configuredModel ?? parentModel);
    if (typeof selectedModel !== "string" || !selectedModel.trim()) throw new Error("Subagent model must be a non-empty model ID");
    const provider = this.route?.zeroProvider as ApiProvider | undefined;
    const model = selectedModel === parentModel || !provider ? selectedModel : normalizeModelForProvider(provider, selectedModel);
    const approved = model === parentModel || Object.values(this.config.agentModels ?? {}).some(
      (id) => id !== AUTO_MODEL_SENTINEL && (provider ? normalizeModelForProvider(provider, id) : id) === model,
    );
    if (!approved && !(autoInEffect && this.isModelAccessible(selectedModel))) {
      throw new Error(autoInEffect
        ? `Subagent model "${selectedModel}" is not reachable: its provider has no configured credentials.`
        : `Subagent model "${selectedModel}" is not operator-approved. Configure agentModels before selecting it.`);
    }
    return new RoderRuntime(
      { ...this.config, timeout: Math.min(timeoutMs, this.config.timeout || 120_000), model },
      {
        sealedEnv: this.sealedEnv, headers: this.extraHeaders, maxTokens: this.maxTokensCap,
        ...(this.reasoningEffort && model === parentModel ? { reasoningEffort: this.reasoningEffort } : {}),
        ...(this.wasmCoreOverride ? { wasmCore: this.wasmCoreOverride } : {}),
        ...(this.httpClientOverride ? { httpClient: this.httpClientOverride } : {}),
        ...(this.clientOverride ? { client: this.clientOverride } : {}),
        ...(this.binaryPathOverride ? { binaryPath: this.binaryPathOverride } : {}),
        ...(this.fauxQueue ? { fauxResponses: this.fauxQueue.slice(this.fauxCursor) } : {}),
        ...(this.route ? { route: routeForModel(this.route, model) } : {}),
        ...(this.codexAuthState ? { codexAuthState: this.codexAuthState } : {}),
      },
    );
  }

  // ── NativeRuntime execution ───────────────────────────────────────────

  private hasAvailableFallback(): boolean {
    for (let i = this.fallbackIndex; i < this.fallbackChain.length; i++) {
      const entry = this.fallbackChain[i]!;
      if (!entry.credentials) continue;
      try { buildRoderRoute(entry.provider, entry.credentials, normalizeModelForProvider(entry.provider, entry.model)); return true; }
      catch { continue; }
    }
    return false;
  }

  private tryFailover(reason: string): boolean {
    while (this.fallbackIndex < this.fallbackChain.length) {
      const entry = this.fallbackChain[this.fallbackIndex++]!;
      if (!entry.credentials) continue;
      let route: RoderRoute;
      try { route = buildRoderRoute(entry.provider, entry.credentials, normalizeModelForProvider(entry.provider, entry.model)); }
      catch { continue; }
      this.route = route;
      if (route.zeroProvider === "chatgpt-codex") this.initCodexAuth(this.effectiveEnv());
      else this.codexAuthState = undefined;
      diag.warn("failover_engaged", `${reason} — failover to ${entry.provider} (${route.model})`, { reason, provider: entry.provider, model: route.model });
      return true;
    }
    return false;
  }

  async executeNative(
    system: string, messages: NativeMessage[], tools: NativeToolDef[], callbacks?: NativeStreamCallbacks, signal?: AbortSignal,
  ): Promise<NativeRuntimeResult> {
    let retriedStaleContinuation = false;
    const p = withRetryListener(callbacks?.onRetry, async () => {
      for (;;) {
        const outcome = await this.executeAttempt(system, messages, tools, callbacks, signal, !retriedStaleContinuation);
        if (outcome === "failover") continue;
        if (outcome === "retry_stale_continuation") {
          retriedStaleContinuation = true;
          this.conversationId = randomUUID();
          callbacks?.onRetry?.({ reason: "provider_error", status: 400, delayMs: 0, attempt: 1, maxAttempts: 1 });
          continue;
        }
        return outcome;
      }
    });
    this.inflightRequests.add(p);
    try {
      const result = await p;
      if (isLocalAdmissionFailure(result.error)) return result;
      if (this.effectiveEnv()["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1" && (result.stopReason === "error" || result.error) && !/automatic replay (?:is )?disabled|outcome.{0,30}unknown/i.test(result.error ?? "")) {
        return { ...result, error: `${result.error ?? "Incomplete gateway response"}. Request outcome may be unknown. Automatic replay is disabled` };
      }
      return result;
    } finally { this.inflightRequests.delete(p); }
  }

  private async executeFaux(start: number, timeoutMs: number, callbacks?: NativeStreamCallbacks, signal?: AbortSignal): Promise<NativeRuntimeResult> {
    if (signal?.aborted) return errorResult(start, "faux request cancelled by operator", { cancelled: true });
    const entry = this.fauxQueue![Math.min(this.fauxCursor++, Math.max(0, this.fauxQueue!.length - 1))];
    const spec = typeof entry === "function" ? entry() : (entry ?? {});
    if (spec.delay_ms && spec.delay_ms > 0) {
      const timerCtrl = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; timerCtrl.abort(); }, timeoutMs);
      const call = composeCallAbort(timerCtrl.signal, signal);
      try { await delayWithAbort(spec.delay_ms, call.signal); } finally { clearTimeout(timer); call.dispose(); }
      if (call.operatorAborted() || signal?.aborted) return errorResult(start, "faux request cancelled by operator", { cancelled: true });
      if (timedOut) return errorResult(start, "faux API request timed out", { timedOut: true });
    }
    if (spec.error) return errorResult(start, spec.error);
    const content: NativeContentBlock[] = [];
    if (spec.thinking) { callbacks?.onDelta?.("reasoning", spec.thinking); if (spec.thinking.trim()) callbacks?.onThinking?.(spec.thinking.trim()); }
    if (spec.text) { callbacks?.onDelta?.("assistant_response", spec.text); content.push({ type: "text", text: spec.text }); }
    for (const tc of spec.tool_calls ?? []) content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.input ?? {} });
    const usage = spec.usage ? mapRoderUsage(spec.usage) : undefined;
    if (usage && (usage.inputTokens > 0 || usage.outputTokens > 0)) callbacks?.onUsage?.(usage);
    return { content, stopReason: mapRoderStopReason(spec.stop_reason, content.some((b) => b.type === "tool_use")), ...(usage ? { usage } : {}), durationMs: Date.now() - start };
  }

  private async executeAttempt(
    system: string, messages: NativeMessage[], tools: NativeToolDef[], callbacks?: NativeStreamCallbacks, signal?: AbortSignal,
    allowStaleContinuationRetry = false,
  ): Promise<NativeRuntimeResult | "failover" | "retry_stale_continuation"> {
    const start = Date.now();
    const timeoutMs = this.config.timeout || 120_000;
    if (this.fauxQueue) return this.executeFaux(start, timeoutMs, callbacks, signal);

    const label = this.route?.label ?? "roder";
    if (!this.route) return { content: [{ type: "text", text: "" }], stopReason: "error", durationMs: 0, error: this.routeError?.message ?? "roder runtime has no usable provider route" };
    if (signal?.aborted) return errorResult(start, `${label} request cancelled by operator`, { cancelled: true });

    const env = this.effectiveEnv();
    const streamIdleMs = llmStreamIdleTimeoutMs();
    const safetyDeadlineMs = Math.max(timeoutMs, streamIdleMs) + 5_000;
    const safetyTimeout = new AbortController();
    let safetyTimedOut = false;
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    const armSafetyTimer = (ms: number): void => {
      if (safetyTimer) clearTimeout(safetyTimer);
      safetyTimer = setTimeout(() => { safetyTimedOut = true; safetyTimeout.abort(); }, ms);
    };
    const call = composeCallAbort(safetyTimeout.signal, signal);

    let secretToRedact = this.route.apiKey === BEDROCK_CREDENTIAL_CHAIN_MARKER ? "" : this.route.apiKey;
    const redact = (text: string): string => {
      let out = text;
      const secrets = [
        secretToRedact, this.codexAuthState?.refreshToken, this.codexAuthState?.accessToken,
        ...(this.route?.zeroProvider === "bedrock" ? [env["AWS_SECRET_ACCESS_KEY"], env["AWS_SESSION_TOKEN"], env["AWS_BEARER_TOKEN_BEDROCK"]] : []),
      ];
      for (const s of secrets) if (s && s.length >= 8 && s !== BEDROCK_CREDENTIAL_CHAIN_MARKER) out = out.split(s).join("[redacted]");
      return out;
    };

    try {
      const backend = this.resolveBackend(env);
      armSafetyTimer(backend.kind === "wasm" ? timeoutMs : timeoutMs + 5_000);

      const route = this.route;
      const target: RoderTargetIdentity = { provider: route.roderProvider, api: route.api, model: route.model };
      const awsEnv = route.zeroProvider === "bedrock" ? awsEnvSubset(env) : {};
      const apiKey = route.zeroProvider === "bedrock" && route.apiKey === BEDROCK_CREDENTIAL_CHAIN_MARKER ? "" : route.apiKey;
      const convId = this.conversationId || PROCESS_SESSION_ID;
      const headers: Record<string, string> = { ...this.extraHeaders };
      let codexAuth: RoderCodexAuthConfig | undefined;

      if (route.zeroProvider === "chatgpt-codex") {
        if (this.codexAuthState) {
          const { accessToken, accountId } = await refreshChatGptCodexAuthState(this.codexAuthState);
          secretToRedact = accessToken;
          codexAuth = { use_codex_auth_store: false, access_token: accessToken, ...(accountId ? { account_id: accountId } : {}), originator: CODEX_PROTOCOL_HEADERS.originator, user_agent: `0/${VERSION}` };
        } else {
          codexAuth = { use_codex_auth_store: true, originator: CODEX_PROTOCOL_HEADERS.originator, user_agent: `0/${VERSION}` };
        }
        Object.assign(headers, {
          "OpenAI-Beta": CODEX_PROTOCOL_HEADERS["OpenAI-Beta"], version: CODEX_CLIENT_VERSION,
          session_id: convId, "session-id": convId, "x-client-request-id": convId,
          "x-codex-routing-hint": `model=${route.model}`, Accept: "text/event-stream",
        });
      }

      const effort = this.reasoningEffort ?? (env["ZERO_REASONING_EFFORT"]?.trim() || undefined) ?? defaultReasoningEffort(route.model);
      const maxTokens = route.zeroProvider === "chatgpt-codex" ? undefined : Math.min(completionTokenLimit(env), this.maxTokensCap ?? Number.POSITIVE_INFINITY);
      const req: Omit<RoderInferRequest, "type"> = {
        id: randomUUID(), wire: route.api, provider: route.roderProvider, model: route.model, base_url: route.baseUrl, api_key: apiKey,
        system, messages: toRoderMessages(messages, target), tools: toRoderTools(tools),
        ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}), ...(effort ? { reasoning_effort: effort } : {}),
        prompt_cache_key: convId, session_id: convId, headers, timeout_ms: timeoutMs, stream_idle_timeout_ms: streamIdleMs,
        policy: {
          max_retries: resolveLimit(LLM_MAX_RETRIES, env), max_429_retries: resolveLimit(LLM_429_MAX_RETRIES, env),
          max_retry_wait_ms: parsePositiveInt(env["ZERO_LLM_MAX_RETRY_WAIT_MS"], 60_000),
          max_429_retry_wait_ms: parsePositiveInt(env["ZERO_LLM_429_MAX_RETRY_WAIT_MS"] ?? env["ZERO_LLM_MAX_RETRY_WAIT_MS"], 30_000),
          require_request_admission: env["ZERO_REQUIRE_REQUEST_ADMISSION"] === "1",
          require_retry_safe_receipt: env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] === "1",
          has_fallback: this.hasAvailableFallback(), rate_limit_key: roderRateLimitKey(label),
        },
        aws_env: awsEnv, ...(codexAuth ? { codex_auth: codexAuth } : {}),
      };

      let emittedOutput = false;
      const onEvent = (ev: RoderServeEvent): void => {
        armSafetyTimer(safetyDeadlineMs);
        if (OUTPUT_EVENT_TYPES.has(ev.type)) emittedOutput = true;
        if (ev.type === "text_delta" && ev.text) callbacks?.onDelta?.("assistant_response", ev.text);
        else if (ev.type === "reasoning_delta" && ev.text) callbacks?.onDelta?.("reasoning", ev.text);
        else if (ev.type === "reasoning_end" && ev.text.trim()) callbacks?.onThinking?.(ev.text.trim());
        else if (ev.type === "retry") callbacks?.onRetry?.({ reason: ev.reason === "rate_limited" ? "rate_limited" : "provider_error", status: ev.status, delayMs: ev.delay_ms, attempt: ev.attempt, maxAttempts: ev.max_attempts });
      };

      const terminal: RoderTerminalEvent = backend.kind === "wasm"
        ? await executeRoderWasmTurn({ core: backend.core, request: req, onEvent, signal: call.signal, httpClient: this.httpClientOverride })
        : await backend.client.infer(req, { signal: call.signal, onEvent });

      if (terminal.type === "failover_requested") {
        if (!call.operatorAborted() && !signal?.aborted && !safetyTimedOut && this.tryFailover(terminal.reason)) return "failover";
        return errorResult(start, `${label} ${terminal.reason}`);
      }
      if (terminal.type === "error") {
        if (
          allowStaleContinuationRetry &&
          !emittedOutput &&
          !call.operatorAborted() &&
          !signal?.aborted &&
          !safetyTimedOut &&
          !terminal.cancelled &&
          !terminal.timed_out &&
          env["ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] !== "1" &&
          isStalePreviousResponseError(terminal.message)
        ) {
          return "retry_stale_continuation";
        }
        return this.mapErrorEvent(start, label, terminal, call.operatorAborted(), safetyTimedOut, redact);
      }
      if (call.operatorAborted()) return errorResult(start, `${label} request cancelled by operator`, { cancelled: true });

      const converted = fromRoderResult(terminal, target);
      if (converted.usage && (converted.usage.inputTokens > 0 || converted.usage.outputTokens > 0)) callbacks?.onUsage?.(converted.usage);
      return {
        content: converted.content, stopReason: converted.stopReason,
        ...(converted.usage ? { usage: converted.usage } : {}), durationMs: Date.now() - start,
        ...(converted.providerRaw ? { providerRaw: converted.providerRaw } : {}),
      };
    } catch (error) {
      if (call.operatorAborted()) return errorResult(start, `${label} request cancelled by operator`, { cancelled: true });
      if (safetyTimedOut) return errorResult(start, `${label} API request timed out`, { timedOut: true });
      const message = redact(error instanceof Error ? error.message : String(error));
      if (error instanceof QuotaExhaustedError || error instanceof RoderProcessExitError || isLocalAdmissionFailure(message)) return errorResult(start, message);
      return errorResult(start, `${label} API error: ${message}`);
    } finally {
      if (safetyTimer) clearTimeout(safetyTimer);
      call.dispose();
    }
  }

  private mapErrorEvent(start: number, label: string, ev: RoderErrorEvent, operatorAborted: boolean, safetyTimedOut: boolean, redact: (t: string) => string): NativeRuntimeResult {
    if (operatorAborted) return errorResult(start, `${label} request cancelled by operator`, { cancelled: true });
    if (ev.timed_out || safetyTimedOut) return errorResult(start, `${label} API request timed out`, { timedOut: true });
    if (ev.cancelled) return errorResult(start, `${label} request cancelled by operator`, { cancelled: true });
    const message = redact(ev.message);
    if (ev.kind === "quota_exhausted" || ev.kind === "admission" || ev.kind === "transport_error") return errorResult(start, message);
    const hasPrefix = message.startsWith(`${label} `) || /API error/i.test(message) || /Automatic replay is disabled/i.test(message);
    return errorResult(start, hasPrefix ? message : `${label} API error: ${message}`);
  }

  async execute(prompt: string, context?: RuntimeContext): Promise<RuntimeResult> {
    const start = Date.now();
    const result = await this.executeNative(context?.systemPrompt ?? "", [{ role: "user", content: [{ type: "text", text: prompt }] }], [], undefined, context?.signal);
    const output = result.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const failed = result.stopReason === "error";
    return { output, exitCode: failed ? 1 : 0, timedOut: result.timedOut === true, durationMs: Date.now() - start, ...(result.usage ? { usage: result.usage } : {}), ...(failed && result.error ? { error: result.error } : {}) };
  }
}

export { mapRoderUsage };
