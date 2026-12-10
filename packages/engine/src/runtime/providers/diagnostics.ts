import { configuredAzureBaseUrl } from "./azure-entra.js";
import { type RuntimeConfig } from "../types.js";
import { type ApiProvider, type parseCodexAzureConfig } from "./provider-config.js";
import { type ApiRuntimeDiagnostics } from "./provider-detect.js";

/** Plain-data input for the diagnostics helpers: the fields they read, never the runtime. */
interface ProviderDiagnosticsInput {
  apiKey: string;
  provider: ApiProvider;
  providerLabel: string;
  env: Readonly<NodeJS.ProcessEnv>;
  azureConfig: ReturnType<typeof parseCodexAzureConfig>;
  config: RuntimeConfig;
}

/** Friendly provider name for error messages. */
export function providerLabel(provider: ApiProvider): string {
  switch (provider) {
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

export function getProviderConfigurationDiagnostics(input: ProviderDiagnosticsInput): ApiRuntimeDiagnostics {
  // chatgpt-codex's "key" is an OAuth refresh token in env, not
  // a Platform API key field — skip the missing-key guard for it
  // and let the refresh attempt surface real errors at request time.
  if (!input.apiKey && input.provider !== "chatgpt-codex" && input.provider !== "chatgpt-plan") {
    return {
      valid: false,
      provider: input.provider,
      providerLabel: input.providerLabel,
      reason: "missing_key",
      fatalError: noKeyError(),
    };
  }

  if (input.provider !== "azure") {
    return {
      valid: true,
      provider: input.provider,
      providerLabel: input.providerLabel,
    };
  }

  const hasConfiguredBaseUrl = !!configuredAzureBaseUrl(input.env, input.apiKey, input.azureConfig.baseUrl)?.trim();
  const hasConfiguredModel = !!(
    input.config.model ||
    input.env["ZERO_MODEL"] ||
    input.env.AZURE_OPENAI_MODEL ||
    input.azureConfig.model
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
      provider: input.provider,
      providerLabel: input.providerLabel,
      reason: "invalid_config",
      fatalError:
        "Azure OpenAI runtime is selected, but the configuration is incomplete.\n" +
        `Missing: ${missing.join("; ")}\n` +
        "0security will not guess Azure defaults because that can silently route to the wrong endpoint or deployment.",
    };
  }

  return {
    valid: true,
    provider: input.provider,
    providerLabel: input.providerLabel,
  };
}
