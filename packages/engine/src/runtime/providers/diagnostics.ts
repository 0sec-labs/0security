import { diag } from "../../diagnostics/channel.js";
import { type NativeRuntimeResult, type RuntimeConfig } from "../types.js";
import { type ApiProvider, type parseCodexAzureConfig } from "./provider-config.js";
import { type ApiRuntimeDiagnostics } from "./provider-detect.js";

/** Plain-data input for the diagnostics helpers: the fields they read, never the runtime. */
export interface DiagnosticsView {
  apiKey: string;
  provider: ApiProvider;
  providerLabel: string;
  noKeyError: () => string;
  env: Readonly<NodeJS.ProcessEnv>;
  azureConfig: ReturnType<typeof parseCodexAzureConfig>;
  config: RuntimeConfig;
}

/** Friendly provider name for error messages. */
export function providerLabel(this: { provider: ApiProvider }): string {
  switch (this.provider) {
    case "openrouter": return "OpenRouter";
    case "anthropic": return "Anthropic";
    case "openai": return "OpenAI";
    case "azure": return "Azure OpenAI";
    case "deepseek": return "DeepSeek";
    case "chatgpt-plan": return "ChatGPT plan";
    case "chatgpt-codex": return "ChatGPT (Codex backend)";
    case "z-ai": return "Z.ai (GLM)";
    case "kimi": return "Kimi (Moonshot)";
    case "qwen": return "Qwen (Alibaba Model Studio)";
    case "xai": return "xAI (Grok)";
    case "opencode": return "OpenCode Zen";
    case "together": return "Together AI";
    case "gmi": return "GMI Cloud";
    case "bedrock": return "Amazon Bedrock";
  }
}

export function noKeyError(): string {
  return (
    "No provider credential found. Run `0security models connect` to see providers, or set one of:\n" +
    "  env ZERO_CHATGPT_OAUTH_REFRESH_TOKEN=... 0security <command> (ChatGPT Codex subscription auth)\n" +
    "  export OPENROUTER_API_KEY=sk-or-...   (OpenRouter — many models, one key)\n" +
    "  export DEEPSEEK_API_KEY=...           (DeepSeek — direct Flash 0731 inference)\n" +
    "  export ANTHROPIC_API_KEY=sk-ant-...    (Anthropic — direct Claude access)\n" +
    "  export AZURE_OPENAI_API_KEY=...        (Azure OpenAI — reuse your Codex Azure provider)\n" +
    "  export AZURE_OPENAI_AUTH=entra         (Azure OpenAI with a managed or workload identity, no key)\n" +
    "  export OPENAI_API_KEY=sk-...           (OpenAI — direct GPT access)\n" +
    "  export Z_AI_API_KEY=...                (Z.ai GLM — flat-rate Coding Plan, Anthropic-compatible)\n" +
    "  export KIMI_API_KEY=...                (Moonshot Kimi K3 — flat-rate coding, Anthropic-compatible)\n" +
    "  export QWEN_API_KEY=...                (Alibaba Qwen — Token Plan sub, OpenAI-compatible)\n" +
    "  export XAI_API_KEY=...                 (xAI Grok — OpenAI-compatible)\n" +
    "  export TOGETHER_API_KEY=...            (Together AI — open models; pin with ZERO_SELECTED_PROVIDER=together)\n" +
    "  export GMI_API_KEY=...                 (GMI Cloud — open models; pin with ZERO_SELECTED_PROVIDER=gmi)\n" +
    "  export OPENCODE_API_KEY=...            (OpenCode Zen — multi-wire gateway)"
  );
}

/**
 * Per-turn prompt-cache accounting line, so a run can be shown to actually
 * be hitting cache rather than assumed to be. Off unless
 * `ZERO_DEBUG_PROMPT_CACHE` is set — this fires once per agent turn, and an
 * unconditional line would interleave with the TUI on every scan.
 *
 * The same numbers reach the cloud without this flag: `cachedInputTokens`
 * flows into `ScanCostLedger` and the `scan_completed` cost breakdown, which
 * is the durable, queryable proof. This is the local fast path.
 */
export function logCacheUsage(this: DiagnosticsView, usage: NativeRuntimeResult["usage"]): void {
  if (!usage || !process.env["ZERO_DEBUG_PROMPT_CACHE"]) return;
  const read = usage.cachedInputTokens ?? 0;
  const write = usage.cacheWriteTokens ?? 0;
  const hitRate = usage.inputTokens > 0
    ? Math.round((read / usage.inputTokens) * 100)
    : 0;
  diag.info("prompt_cache_usage", `prompt-cache ${this.providerLabel}`, {
    provider: this.providerLabel,
    read,
    write,
    uncached: usage.inputTokens - read - write,
    total_in: usage.inputTokens,
    hit_pct: hitRate,
  });
}

export function getConfigurationDiagnostics(this: DiagnosticsView): ApiRuntimeDiagnostics {
  // chatgpt-codex's "key" is an OAuth refresh token in env, not
  // a Platform API key field — skip the missing-key guard for it
  // and let the refresh attempt surface real errors at request time.
  if (!this.apiKey && this.provider !== "chatgpt-codex" && this.provider !== "chatgpt-plan") {
    return {
      valid: false,
      provider: this.provider,
      providerLabel: this.providerLabel,
      reason: "missing_key",
      fatalError: this.noKeyError(),
    };
  }

  if (this.provider !== "azure") {
    return {
      valid: true,
      provider: this.provider,
      providerLabel: this.providerLabel,
    };
  }

  const hasConfiguredBaseUrl = !!(
    this.env.AZURE_OPENAI_BASE_URL ||
    this.env.OPENAI_BASE_URL ||
    this.azureConfig.baseUrl
  );
  const hasConfiguredModel = !!(
    this.config.model ||
    this.env["ZERO_MODEL"] ||
    this.env.AZURE_OPENAI_MODEL ||
    this.azureConfig.model
  );

  const missing: string[] = [];
  if (!hasConfiguredBaseUrl) {
    missing.push("AZURE_OPENAI_BASE_URL (or [model_providers.azure].base_url in ~/.codex/config.toml)");
  }
  if (!hasConfiguredModel) {
    missing.push("AZURE_OPENAI_MODEL or an Azure-backed `model = \"...\"` in ~/.codex/config.toml");
  }

  if (missing.length > 0) {
    return {
      valid: false,
      provider: this.provider,
      providerLabel: this.providerLabel,
      reason: "invalid_config",
      fatalError:
        "Azure OpenAI runtime is selected, but the configuration is incomplete.\n" +
        `Missing: ${missing.join("; ")}\n` +
        "0security will not guess Azure defaults because that can silently route to the wrong endpoint or deployment.",
    };
  }

  return {
    valid: true,
    provider: this.provider,
    providerLabel: this.providerLabel,
  };
}
