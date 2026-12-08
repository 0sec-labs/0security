/**
 * `ApiRuntime`: THE API-key/OAuth runtime every call site holds. It is a thin
 * facade over `PiAiRuntime` (the pi-ai provider layer), which serves every route:
 * API keys, Azure (key and Entra), ChatGPT Codex and plan, Bedrock, granted
 * transports, the workbench provider proxy and cyber access programs.
 *
 * The facade keeps ONE stable object identity for a live console session while
 * the implementation underneath can be replaced (a worker checkpoint that
 * replaces the selection), so WeakMaps and instanceof-style checks keyed on the
 * runtime keep working.
 *
 * `ZERO_RUNTIME` is a deprecated no-op: pi-ai is always used. `legacy` warns once.
 *
 * No call site constructs a runtime directly; see runtime/native-api.ts and
 * `scripts/check-architecture.mjs`.
 */
import type { SiwcConnection } from "./siwc-connection.js";
import type {
  CyberAccessProgram, NativeMessage, NativeRuntime, NativeRuntimeResult, NativeStreamCallbacks, NativeToolDef,
  Runtime, RuntimeConfig, RuntimeContext, RuntimeResult, SubagentModelSelection,
} from "./types.js";
import type { CodexCatalogModel } from "./codex-models.js";
import type { ApiRuntimeDiagnostics } from "./providers/provider-detect.js";
import type { ApiProvider } from "./providers/provider-config.js";
// Imported through the runtime/llm-api.js barrel on purpose: it is the module tests mock to stub the legacy client.
import { LlmApiRuntime } from "./llm-api.js";
import type { PrivateWorkerRuntimeBinding } from "./providers/worker-binding.js";
import { PiAiRuntime } from "./pi/runtime.js";

let warnedLegacyRuntime = false;
/** `ZERO_RUNTIME=legacy` no longer selects anything; say so once per process (config.env wins over process env). */
export function warnIfLegacyRuntimeRequested(config: RuntimeConfig, processEnv: Readonly<Record<string, string | undefined>> = process.env): void {
  if (warnedLegacyRuntime) return;
  const value = (config.env?.["ZERO_RUNTIME"] ?? processEnv["ZERO_RUNTIME"])?.trim().toLowerCase();
  if (value !== "legacy") return;
  warnedLegacyRuntime = true;
  process.stderr.write("[runtime] ZERO_RUNTIME=legacy is ignored: the legacy runtime was removed and pi-ai is always used.\n");
}
export function __resetLegacyRuntimeWarningForTests(): void { warnedLegacyRuntime = false; }

export class ApiRuntime implements Runtime, NativeRuntime {
  readonly type = "api" as const;
  #impl: PiAiRuntime;
  #config: RuntimeConfig;

  constructor(config: RuntimeConfig);
  constructor(config: RuntimeConfig, wrapped: { impl: PiAiRuntime });
  constructor(config: RuntimeConfig, wrapped?: { impl: PiAiRuntime }) {
    if (!wrapped) warnIfLegacyRuntimeRequested(config);
    this.#impl = wrapped?.impl ?? new PiAiRuntime(config);
    this.#config = config;
    // Opt-in trace (no secrets).
    if (process.env["ZERO_RUNTIME_TRACE"] === "1") process.stderr.write(`[runtime] implementation=pi-ai provider=${this.#impl.resolvedProvider?.() ?? "?"} model=${this.#impl.resolvedModel?.() ?? "?"}\n`);
  }

  static fromPrivateWorkerBinding(binding: PrivateWorkerRuntimeBinding): ApiRuntime {
    // Bindings stored by the removed legacy runtime (no runtimeKind, or "legacy") carry the same fields and are served by pi-ai.
    return new ApiRuntime(binding.config, { impl: PiAiRuntime.fromPrivateWorkerBinding(binding) });
  }

  // ── NativeRuntime / Runtime ──
  get outputTokenLimit(): number | undefined { return this.#impl.outputTokenLimit; }
  executeNative(system: string, messages: NativeMessage[], tools: NativeToolDef[], callbacks?: NativeStreamCallbacks, signal?: AbortSignal): Promise<NativeRuntimeResult> {
    return this.#impl.executeNative(system, messages, tools, callbacks, signal);
  }
  execute(prompt: string, context?: RuntimeContext): Promise<RuntimeResult> { return this.#impl.execute(prompt, context); }
  isAvailable(): Promise<boolean> { return this.#impl.isAvailable(); }
  finishInvocation(): Promise<void> { return (this.#impl as { finishInvocation?: () => Promise<void> }).finishInvocation?.() ?? Promise.resolve(); }
  async forkForSubagent(timeoutMs: number, selection?: SubagentModelSelection): Promise<ApiRuntime> {
    // Optional on the NativeRuntime contract: an implementation without forks keeps serving as its own child.
    if (typeof (this.#impl as { forkForSubagent?: unknown }).forkForSubagent !== "function") return this;
    const child = await this.#impl.forkForSubagent(timeoutMs, selection);
    return new ApiRuntime(this.#config, { impl: child });
  }
  accessibleModels(): string[] { return (this.#impl as Partial<PiAiRuntime>).accessibleModels?.() as string[]; }
  resolvedModel(): string { return (this.#impl as Partial<PiAiRuntime>).resolvedModel?.() as string; }
  resolvedProvider(): string { return (this.#impl as Partial<PiAiRuntime>).resolvedProvider?.() as string; }
  resolvedPricingModel(): string { return (this.#impl as Partial<PiAiRuntime>).resolvedPricingModel?.() as string; }
  modelSelection(): { agentModels: Record<string, string>; singleModel: boolean; autoRoute: boolean } { return (this.#impl as Partial<PiAiRuntime>).modelSelection?.() as { agentModels: Record<string, string>; singleModel: boolean; autoRoute: boolean }; }

  /** In-place selection change; the facade object (and its identity) never changes. */
  reconfigure(sel: {
    cyberAccessProgram?: CyberAccessProgram | null;
    siwcConnection?: SiwcConnection;
    model?: string;
    provider?: string;
    agentModels?: Record<string, string>;
    singleModel?: boolean;
    autoRoute?: boolean;
    env?: NodeJS.ProcessEnv;
  }): void {
    this.#impl.reconfigure(sel);
  }

  // ── console surface ──
  connectionIdentity(): string | undefined { return this.#impl.connectionIdentity(); }
  reasoningConfiguration(): { effort: string; options: string[] } | null { return this.#impl.reasoningConfiguration(); }
  setReasoningEffort(effort: string): void { this.#impl.setReasoningEffort(effort); }
  codexModelCatalog(signal?: AbortSignal): Promise<CodexCatalogModel[]> { return this.#impl.codexModelCatalog(signal); }
  availableModelCatalog(signal?: AbortSignal): Promise<Array<{ id: string; contextTokens?: number; source?: "catalog" }>> { return this.#impl.availableModelCatalog(signal); }
  publishedContextWindowTokens(): number | undefined { return this.#impl.publishedContextWindowTokens(); }
  accessibleProviders(): ApiProvider[] { return this.#impl.accessibleProviders(); }
  refreshConnection(env: NodeJS.ProcessEnv): void { this.#impl.refreshConnection(env); }
  getConfigurationDiagnostics(): ApiRuntimeDiagnostics { return this.#impl.getConfigurationDiagnostics(); }
  workbenchCredentialResolver(): () => Promise<{ accessToken: string; accountId?: string }> { return this.#impl.workbenchCredentialResolver(); }
  workbenchBrokerRoute(): { baseUrl: string; wireApi: import("./providers/provider-config.js").WireApi } { return this.#impl.workbenchBrokerRoute(); }
  useGrantedProviderTransport(transport: NonNullable<RuntimeConfig["providerTransport"]>, selection: { model?: string; agentModels?: Record<string, string>; singleModel?: boolean; autoRoute?: boolean } = {}): void {
    // Both implementations move in place; the selection is validated against the grant before any state changes.
    this.#impl.useGrantedProviderTransport(transport, selection);
    this.#config = { ...this.#config, providerTransport: transport, provider: transport.provider, ...selection };
  }
  setCyberAccessProgram(value: CyberAccessProgram | null): void { this.#impl.setCyberAccessProgram(value); }
  getCyberAccessProgram(): CyberAccessProgram | undefined { return this.#impl.getCyberAccessProgram(); }
  cyberAccessProgramConfiguration(): { confirmed?: CyberAccessProgram; requested?: CyberAccessProgram; options: CyberAccessProgram[]; unavailableReason?: string } { return this.#impl.cyberAccessProgramConfiguration(); }
  exportPrivateWorkerBinding(): PrivateWorkerRuntimeBinding { return this.#impl.exportPrivateWorkerBinding(); }
  applyPrivateWorkerBinding(binding: PrivateWorkerRuntimeBinding, options?: { replaceSelection: true }): void {
    this.#impl.applyPrivateWorkerBinding(binding, options);
  }
}

/** Any runtime the console can manage: the facade, or a raw implementation handed in by an embedder/test. */
export type ConsoleRuntime = ApiRuntime | LlmApiRuntime | PiAiRuntime;

export function isApiRuntime(value: unknown): value is ConsoleRuntime {
  return value instanceof ApiRuntime || value instanceof LlmApiRuntime || value instanceof PiAiRuntime;
}
