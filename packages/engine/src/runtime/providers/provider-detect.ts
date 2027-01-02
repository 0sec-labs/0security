import { resolveWorkbenchProviderProxy } from "../workbench-provider-proxy.js";
import { WORKBENCH_CREDENTIAL_PLACEHOLDER } from "../workbench-provider-broker.js";
import { BEDROCK_DEFAULT_MODEL, AZURE_FOUNDRY_DEPLOYMENT_IDS, TOGETHER_DEFAULT_MODEL, togetherBaseUrl, GMI_DEFAULT_MODEL, gmiBaseUrl, AIAPI_NETWORK_DEFAULT_MODEL, aiapiNetworkBaseUrl, VOIGHT_DEFAULT_MODEL, voightBaseUrl, CODEX_API_ENDPOINT, CODEX_DEFAULT_MODEL, DEEPSEEK_DEFAULT_BASE_URL, DEEPSEEK_DEFAULT_MODEL, DEFAULT_ANTHROPIC_MODEL, DEFAULT_OPENAI_MODEL, DEFAULT_OPENROUTER_MODEL, isRemovedProvider, KIMI_DEFAULT_BASE_URL, KIMI_DEFAULT_MODEL, OPENCODE_DEFAULT_BASE_URL, OPENCODE_DEFAULT_MODEL, QWEN_DEFAULT_BASE_URL, QWEN_DEFAULT_MODEL, QWEN_TOKEN_PLAN_DEEPSEEK_MODEL, XAI_DEFAULT_BASE_URL, XAI_DEFAULT_MODEL, ZAI_DEFAULT_BASE_URL, ZAI_DEFAULT_MODEL, openAICompatibleWireApi, opencodeWireApiForModel, type ApiProvider, type WireApi } from "./provider-config.js";
import { resolveFailoverProvider } from "./fallback.js";
import { parseCodexAzureConfig } from "./provider-config.js";
import { configuredAzureBaseUrl, configuredAzureCredential } from "./azure-entra.js";
import { readChatGptCodexAuthFile, readChatGptCodexEnv } from "./codex-auth.js";

export interface ApiRuntimeDiagnostics {
  valid: boolean;
  provider: ApiProvider;
  providerLabel: string;
  reason?: "missing_key" | "invalid_config";
  fatalError?: string;
}

/**
 * Per-call model→provider routing. Maps a requested model id to its NATURAL
 * provider, returning it only when that provider's auth is present in env. This
 * is what lets a single process fan calls out across providers — e.g. a hunt
 * running with several `models` ([gpt-5.5, glm-5.2, claude-*]) routes each model
 * to its own provider+key simultaneously, instead of the global env-priority
 * picking one provider for the whole process. Returns undefined → fall back to
 * the env-priority chain (existing behaviour).
 */
export function providerForModel(model: string | undefined, env: Readonly<NodeJS.ProcessEnv>): ApiProvider | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  // Direct DeepSeek's stable V4.1 id and still-accepted V4 Flash API id.
  // Preserve the latter's precedence over the separately cased Azure deployment.
  if (model === DEEPSEEK_DEFAULT_MODEL || model === "deepseek-v4-flash") {
    return env.DEEPSEEK_API_KEY ? "deepseek" : undefined;
  }
  // Azure Foundry deployment ids must win when the worker injects a direct
  // DeepSeek failover key; otherwise env priority would send the Azure model
  // to the direct endpoint.
  if (AZURE_FOUNDRY_DEPLOYMENT_IDS[m]) {
    return configuredAzureCredential(env) ? "azure" : undefined;
  }
  // Alibaba Token Plan DeepSeek revision: qwen-served, exact id.
  if (m === QWEN_TOKEN_PLAN_DEEPSEEK_MODEL) {
    return env.QWEN_API_KEY ? "qwen" : undefined;
  }
  // Together is explicit-prefix only: its `<org>/<model>` ids would otherwise
  // be claimed by the qwen / z-ai / deepseek family matches below.
  if (m.startsWith("together/")) return env.TOGETHER_API_KEY?.trim() ? "together" : undefined;
  // GMI is explicit-prefix only for the same org/model collision reason.
  if (m.startsWith("gmi/")) return env.GMI_API_KEY?.trim() ? "gmi" : undefined;
  // AI API is explicit-prefix only: its bare ids belong to the families below.
  if (m.startsWith("aiapi-network/")) return env.AIAPI_NETWORK_API_KEY?.trim() ? "aiapi-network" : undefined;
  // Voight is explicit-prefix only for the same org/model collision reason.
  if (m.startsWith("voight/")) return env.VOIGHT_API_KEY?.trim() ? "voight" : undefined;
  if (m.startsWith("openrouter/")) return env.OPENROUTER_API_KEY ? "openrouter" : undefined;
  // GLM / Z.ai.
  if (m.startsWith("glm-") || m.startsWith("z-ai/") || m.includes("glm")) {
    return env.Z_AI_API_KEY ? "z-ai" : undefined;
  }
  // Kimi K3 / Moonshot.
  if (m.startsWith("k3") || m.startsWith("kimi")) {
    return env.KIMI_API_KEY ? "kimi" : undefined;
  }
  // Qwen / Alibaba Model Studio.
  if (m.startsWith("qwen")) {
    return env.QWEN_API_KEY ? "qwen" : undefined;
  }
  // xAI Grok. Matches bare ids ("grok-4.6") and the vendor-prefixed form.
  if (m.startsWith("grok") || m.startsWith("xai/") || m.startsWith("x-ai/")) {
    return env.XAI_API_KEY ? "xai" : undefined;
  }
  // OpenCode Zen: vendor prefix + Zen-exclusive families (no native provider).
  if (/^(opencode\/|muse-spark|mimo|ling|big-pickle|nemotron|minimax)/.test(m)) {
    return env.OPENCODE_API_KEY ? "opencode" : undefined;
  }
  // OpenAI GPT / o-series → this client's signed-in Codex account, else OpenAI.
  if (/^gpt-|^o[1-4](?:[-_]|$)/.test(m)) {
    if (readChatGptCodexEnv(env) || readChatGptCodexAuthFile(env)) return "chatgpt-codex";
    if (env.OPENAI_API_KEY) return "openai";
    return undefined;
  }
  // Claude / Anthropic → direct anthropic key, else OpenRouter (anthropic/*).
  if (m.startsWith("claude") || m.startsWith("anthropic/") || m.includes("sonnet") || m.includes("opus") || m.includes("haiku")) {
    if (env.ANTHROPIC_API_KEY) return "anthropic";
    if (env.OPENROUTER_API_KEY) return "openrouter";
    return undefined;
  }
  return undefined;
}

export const DEFAULT_PROVIDER_MODELS: Record<ApiProvider, string | undefined> = {
  openrouter: DEFAULT_OPENROUTER_MODEL, anthropic: DEFAULT_ANTHROPIC_MODEL,
  openai: DEFAULT_OPENAI_MODEL, azure: undefined, deepseek: DEEPSEEK_DEFAULT_MODEL,
  "chatgpt-plan": undefined, "chatgpt-codex": CODEX_DEFAULT_MODEL, "z-ai": ZAI_DEFAULT_MODEL,
  kimi: KIMI_DEFAULT_MODEL, qwen: QWEN_DEFAULT_MODEL, xai: XAI_DEFAULT_MODEL,
  together: TOGETHER_DEFAULT_MODEL, gmi: GMI_DEFAULT_MODEL, "aiapi-network": AIAPI_NETWORK_DEFAULT_MODEL, voight: VOIGHT_DEFAULT_MODEL, opencode: OPENCODE_DEFAULT_MODEL, bedrock: BEDROCK_DEFAULT_MODEL,
};

/**
 * Sentinel `agentModels[role]` value (and the meaning of `RuntimeConfig.autoRoute`
 * for an unmapped role): let the orchestrator pick the subagent's model for this
 * role, bounded to what is actually reachable. Never a real model id — it must
 * never flow into a selected model — it only WIDENS the operator-approved fork
 * guard to also accept any accessible model (see `PiAiRuntime.forkForSubagent`).
 */
export const AUTO_MODEL_SENTINEL = "auto";

function discoveredAzureConnection(apiKey: string, preferredModel: string | undefined, env: Readonly<NodeJS.ProcessEnv>) {
  const config = parseCodexAzureConfig(env);
  return {
    provider: "azure" as const,
    apiKey,
    baseUrl: configuredAzureBaseUrl(env, apiKey, config.baseUrl) ?? "",
    defaultModel: preferredModel ?? env.ZERO_MODEL ?? env.AZURE_OPENAI_MODEL ?? config.model ?? "",
    wireApi: openAICompatibleWireApi(env, "AZURE_OPENAI_WIRE_API", config.wireApi),
    reasoningEffort: config.reasoningEffort,
  };
}

/**
 * Explicit provider, API key, and reachable model choices win. Otherwise prefer
 * subscription credentials, then ambient BYOK keys.
 */
export function detectProvider(configApiKey: string | undefined, preferredModel: string | undefined, env: Readonly<NodeJS.ProcessEnv>, requestedConfigProvider?: ApiProvider): {
  provider: ApiProvider;
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
  wireApi: WireApi;
  reasoningEffort?: string;
} {
  // A removed provider (Cline / Copilot / Gemini Code Assist) saved in an older
  // selection is ignored, not fatal: detection falls through to whatever else is
  // configured. The stored credentials are left untouched.
  const configProvider = isRemovedProvider(requestedConfigProvider) ? undefined : requestedConfigProvider;
  const proxy = resolveWorkbenchProviderProxy(env);
  if (proxy) {
    if ([configProvider, env.ZERO_SELECTED_PROVIDER, env.ZERO_FORCE_PROVIDER].some(provider => provider && provider !== proxy.provider)) {
      throw new Error("Workbench provider broker selection must match the host grant; no fallback is permitted");
    }
    // Guest holds only a non-secret placeholder; the host injects the real header upstream.
    const wireApi: WireApi = proxy.provider === "chatgpt-codex" || proxy.provider === "deepseek" ? "responses"
      : proxy.provider === "anthropic" || proxy.provider === "z-ai" || proxy.provider === "kimi" ? "anthropic_messages"
      : proxy.provider === "opencode" ? opencodeWireApiForModel(proxy.model)
      : proxy.provider === "azure" ? openAICompatibleWireApi(env, "AZURE_OPENAI_WIRE_API")
      : proxy.provider === "openrouter" ? openAICompatibleWireApi(env, "OPENROUTER_WIRE_API")
      : proxy.provider === "xai" ? openAICompatibleWireApi(env, "XAI_WIRE_API")
      : proxy.provider === "openai" ? openAICompatibleWireApi(env, "OPENAI_WIRE_API")
      : "chat_completions";
    return { provider: proxy.provider, apiKey: WORKBENCH_CREDENTIAL_PLACEHOLDER, baseUrl: proxy.url, defaultModel: proxy.model, wireApi };
  }
  if (configProvider !== undefined && !Object.hasOwn(DEFAULT_PROVIDER_MODELS, configProvider)) {
    throw new Error(`RuntimeConfig.provider is unsupported: ${configProvider}`);
  }

  // Cloud workers hand the selected provider to the sandbox explicitly. This
  // wins over ambient credential precedence: fallback credentials must never
  // become the primary merely because their key is also present. The older
  // FORCE variant remains for controlled benchmark manifests.
  const envSelectedProvider = env["ZERO_SELECTED_PROVIDER"]?.trim();
  const selectedProviderRaw = configProvider ?? (isRemovedProvider(envSelectedProvider) ? undefined : envSelectedProvider);
  const forcedProviderRaw = env["ZERO_FORCE_PROVIDER"]?.trim() || undefined;
  if (
    selectedProviderRaw &&
    forcedProviderRaw &&
    selectedProviderRaw !== forcedProviderRaw
  ) {
    throw new Error(
      `${configProvider !== undefined ? "RuntimeConfig.provider" : "ZERO_SELECTED_PROVIDER"} conflicts with ZERO_FORCE_PROVIDER`,
    );
  }
  // The worker pin chooses the primary scan provider. A hunt's refuter creates
  // a runtime with a different explicit model; honoring the primary pin there
  // would route that model through the wrong credential and defeat cross-family
  // refutation. ZERO_FORCE_PROVIDER remains an unconditional benchmark guard.
  const primaryModel = env["ZERO_MODEL"]?.trim();
  const selectedProviderApplies =
    configProvider !== undefined || !preferredModel || !primaryModel || preferredModel === primaryModel;
  const pinnedProviderRaw =
    forcedProviderRaw ??
    (selectedProviderApplies ? selectedProviderRaw : undefined);
  if (preferredModel && /^together\//i.test(preferredModel)) {
    if (pinnedProviderRaw && pinnedProviderRaw !== "together") {
      throw new Error("Together model IDs require the Together provider; choose the Together connection.");
    }
    if (configApiKey && !pinnedProviderRaw) {
      throw new Error("Together model IDs with RuntimeConfig.apiKey require an explicit Together provider.");
    }
    if (!configApiKey && !env.TOGETHER_API_KEY?.trim()) {
      throw new Error("Together model requires TOGETHER_API_KEY credentials. Connect Together AI in Connections.");
    }
  }
  if (preferredModel && /^gmi\//i.test(preferredModel)) {
    if (pinnedProviderRaw && pinnedProviderRaw !== "gmi") {
      throw new Error("GMI model IDs require the GMI Cloud provider; choose the GMI Cloud connection.");
    }
    if (configApiKey && !pinnedProviderRaw) {
      throw new Error("GMI model IDs with RuntimeConfig.apiKey require an explicit GMI Cloud provider.");
    }
    if (!configApiKey && !env.GMI_API_KEY?.trim()) {
      throw new Error("GMI model requires GMI_API_KEY credentials. Connect GMI Cloud in Connections.");
    }
  }
  if (preferredModel && /^aiapi-network\//i.test(preferredModel)) {
    if (pinnedProviderRaw && pinnedProviderRaw !== "aiapi-network") {
      throw new Error("aiapi-network/ model IDs require the AI API (aiapi.network) provider; choose the AI API (aiapi.network) connection.");
    }
    if (configApiKey && !pinnedProviderRaw) {
      throw new Error("aiapi-network/ model IDs with RuntimeConfig.apiKey require an explicit AI API (aiapi.network) provider.");
    }
    if (!configApiKey && !env.AIAPI_NETWORK_API_KEY?.trim()) {
      throw new Error("AI API (aiapi.network) model requires AIAPI_NETWORK_API_KEY credentials. Connect AI API (aiapi.network) in Connections.");
    }
  }
  if (preferredModel && /^voight\//i.test(preferredModel)) {
    if (pinnedProviderRaw && pinnedProviderRaw !== "voight") {
      throw new Error("voight/ model IDs require the Voight provider; choose the Voight connection.");
    }
    if (configApiKey && !pinnedProviderRaw) {
      throw new Error("voight/ model IDs with RuntimeConfig.apiKey require an explicit Voight provider.");
    }
    if (!configApiKey && !env.VOIGHT_API_KEY?.trim()) {
      throw new Error("Voight model requires VOIGHT_API_KEY credentials. Connect Voight in Connections.");
    }
  }
  if (pinnedProviderRaw) {
    const source = pinnedProviderRaw === forcedProviderRaw
      ? "ZERO_FORCE_PROVIDER"
      : configProvider !== undefined ? "RuntimeConfig.provider" : "ZERO_SELECTED_PROVIDER";
    if (!Object.hasOwn(DEFAULT_PROVIDER_MODELS, pinnedProviderRaw)) {
      throw new Error(`${source} is unsupported: ${pinnedProviderRaw}`);
    }
    const provider = pinnedProviderRaw as ApiProvider;
    const model = preferredModel ?? env["ZERO_MODEL"] ??
      (provider === "azure" ? env.AZURE_OPENAI_MODEL ?? parseCodexAzureConfig(env).model : provider === "openai" ? env.OPENAI_MODEL : provider === "bedrock" ? env.ZERO_BEDROCK_MODEL ?? BEDROCK_DEFAULT_MODEL : undefined) ??
      (configProvider !== undefined ? DEFAULT_PROVIDER_MODELS[provider] : undefined);
    if (model === undefined || model === "") {
      if (provider === "azure") throw new Error("Choose an Azure deployment model in Connections to finish setup.");
      const example = provider === "openai" ? "gpt-6-luna" : "<model id for this provider>";
      throw new Error(`${source}=${provider} requires an explicit model. Set ZERO_MODEL, for example ZERO_MODEL=${example}${configProvider !== undefined ? "" : " (or pass --model)"}.`);
    }
    if (configApiKey && provider === "chatgpt-codex") {
      throw new Error(`${source}=${provider} requires its own authentication, not RuntimeConfig.apiKey`);
    }
    const resolved = resolveFailoverProvider(provider, model, env, configApiKey);
    if (!resolved) {
      throw new Error(`${source}=${provider} has no configured credentials`);
    }
    return { provider, ...resolved, defaultModel: model };
  }
  // If an explicit API key is passed via config, try to guess the provider from the key prefix
  if (configApiKey) {
    if (configApiKey.startsWith("sk-or-")) {
      return {
        provider: "openrouter",
        apiKey: configApiKey,
        baseUrl: "https://openrouter.ai/api/v1",
        defaultModel: DEFAULT_OPENROUTER_MODEL,
        wireApi: openAICompatibleWireApi(env, "OPENROUTER_WIRE_API"),
      };
    }
    if (configApiKey.startsWith("sk-ant-")) {
      return {
        provider: "anthropic",
        apiKey: configApiKey,
        baseUrl: "https://api.anthropic.com",
        defaultModel: DEFAULT_ANTHROPIC_MODEL,
        wireApi: "chat_completions",
      };
    }
    // Assume OpenAI-compatible for other keys
    return {
      provider: "openai",
      apiKey: configApiKey,
      baseUrl: "https://api.openai.com/v1",
      defaultModel: env.OPENAI_MODEL ?? DEFAULT_OPENAI_MODEL,
      wireApi: openAICompatibleWireApi(env, "OPENAI_WIRE_API"),
    };
  }

  // Per-call routing: if the requested model maps to a provider whose auth is
  // present, that provider wins over the global env priority — so one process
  // can fan calls across providers (gpt-5.5→codex, glm-5.2→z-ai, claude→anthropic).
  switch (providerForModel(preferredModel, env)) {
    case "deepseek":
      return { provider: "deepseek", apiKey: env.DEEPSEEK_API_KEY as string,
        baseUrl: env.DEEPSEEK_BASE_URL ?? DEEPSEEK_DEFAULT_BASE_URL,
        defaultModel: DEEPSEEK_DEFAULT_MODEL, wireApi: "responses" };
    case "azure": {
      const azureKey = configuredAzureCredential(env);
      if (!azureKey) break;
      return discoveredAzureConnection(azureKey, preferredModel, env);
    }
    // z-ai (GLM) and kimi (Moonshot) ride the Anthropic Messages wire (routed by
    // PiAiRuntime.isAnthropicWire — NOT by this `wireApi` field). The
    // "chat_completions" below is an inert default that is intentionally UNUSED
    // for these two providers; do NOT add them to isOpenAICompat.
    case "z-ai":
      return { provider: "z-ai", apiKey: env.Z_AI_API_KEY as string,
        baseUrl: env.Z_AI_BASE_URL ?? ZAI_DEFAULT_BASE_URL, defaultModel: ZAI_DEFAULT_MODEL, wireApi: "chat_completions" };
    case "kimi":
      return { provider: "kimi", apiKey: env.KIMI_API_KEY as string,
        baseUrl: env.KIMI_BASE_URL ?? KIMI_DEFAULT_BASE_URL, defaultModel: KIMI_DEFAULT_MODEL, wireApi: "chat_completions" };
    case "qwen":
      return { provider: "qwen", apiKey: env.QWEN_API_KEY as string,
        baseUrl: env.QWEN_BASE_URL ?? QWEN_DEFAULT_BASE_URL, defaultModel: QWEN_DEFAULT_MODEL, wireApi: "chat_completions" };
    case "xai":
      return { provider: "xai", apiKey: env.XAI_API_KEY as string,
        baseUrl: env.XAI_BASE_URL ?? XAI_DEFAULT_BASE_URL, defaultModel: XAI_DEFAULT_MODEL, wireApi: openAICompatibleWireApi(env, "XAI_WIRE_API") };
    case "together":
      return { provider: "together", apiKey: env.TOGETHER_API_KEY as string,
        baseUrl: togetherBaseUrl(env), defaultModel: TOGETHER_DEFAULT_MODEL, wireApi: "chat_completions" };
    case "gmi":
      return { provider: "gmi", apiKey: env.GMI_API_KEY as string,
        baseUrl: gmiBaseUrl(env), defaultModel: GMI_DEFAULT_MODEL, wireApi: "chat_completions" };
    case "aiapi-network":
      return { provider: "aiapi-network", apiKey: env.AIAPI_NETWORK_API_KEY as string,
        baseUrl: aiapiNetworkBaseUrl(env), defaultModel: AIAPI_NETWORK_DEFAULT_MODEL, wireApi: "chat_completions" };
    case "voight":
      return { provider: "voight", apiKey: env.VOIGHT_API_KEY as string,
        baseUrl: voightBaseUrl(env), defaultModel: VOIGHT_DEFAULT_MODEL, wireApi: "chat_completions" };
    case "opencode":
      return { provider: "opencode", apiKey: env.OPENCODE_API_KEY as string,
        baseUrl: env.OPENCODE_BASE_URL ?? OPENCODE_DEFAULT_BASE_URL, defaultModel: OPENCODE_DEFAULT_MODEL, wireApi: opencodeWireApiForModel(preferredModel) };
    case "chatgpt-codex":
      return { provider: "chatgpt-codex", apiKey: "", baseUrl: CODEX_API_ENDPOINT,
        defaultModel: env["ZERO_MODEL"] ?? CODEX_DEFAULT_MODEL, wireApi: "responses" };
    case "anthropic":
      return { provider: "anthropic", apiKey: env.ANTHROPIC_API_KEY as string,
        baseUrl: env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com", defaultModel: DEFAULT_ANTHROPIC_MODEL, wireApi: "chat_completions" };
    case "openrouter":
      return { provider: "openrouter", apiKey: env.OPENROUTER_API_KEY as string,
        baseUrl: "https://openrouter.ai/api/v1", defaultModel: DEFAULT_OPENROUTER_MODEL, wireApi: openAICompatibleWireApi(env, "OPENROUTER_WIRE_API") };
    case "openai":
      return { provider: "openai", apiKey: env.OPENAI_API_KEY as string,
        baseUrl: env.OPENAI_BASE_URL ?? "https://api.openai.com/v1", defaultModel: env.OPENAI_MODEL ?? DEFAULT_OPENAI_MODEL, wireApi: openAICompatibleWireApi(env, "OPENAI_WIRE_API") };
    default:
      break; // fall through to env-priority detection
  }

  // Prefer ChatGPT subscription auth over API keys:
  //
  //   - ZERO_CHATGPT_ACCESS_TOKEN — pre-issued access token. The
  //     worker-controller refreshes once at dispatch time, persists the
  //     rotated refresh_token back to auth.json, and forwards just the
  //     access_token to each sandbox. This is the multi-sandbox path
  //     because it eliminates the OAuth refresh-token rotation race
  //     (every sandbox refreshing in parallel against a refresh_token
  //     that gets invalidated on first use).
  //
  //   - ZERO_CHATGPT_OAUTH_REFRESH_TOKEN — refresh token only. The
  //     in-process provider refreshes on demand. Suitable for local CLI
  //     use (one process at a time); not safe for parallel sandbox
  //     dispatch.
  //
  // Either env present → use the chatgpt-codex provider; we skip the
  // api-key providers entirely because the operator has explicitly told
  // us to use the subscription path.
  const chatGptAccess = env["ZERO_CHATGPT_ACCESS_TOKEN"];
  const chatGptRefresh = env["ZERO_CHATGPT_OAUTH_REFRESH_TOKEN"];
  const chatGptAuthFile = !chatGptAccess && !chatGptRefresh
    ? readChatGptCodexAuthFile(env)
    : undefined;
  if (
    (chatGptAccess && chatGptAccess.length > 0) ||
    (chatGptRefresh && chatGptRefresh.length > 0) ||
    !!chatGptAuthFile
  ) {
    return {
      provider: "chatgpt-codex",
      // No api key — auth flows via OAuth bearer that's refreshed on
      // demand by getChatGptCodexAccessToken(). Empty string keeps the
      // existing apiKey-required diagnostics from firing (those check
      // for empty strings; we want "valid but bearer-not-key").
      apiKey: "",
      // baseUrl is informational only — the runtime hardcodes
      // CODEX_API_ENDPOINT for this provider.
      baseUrl: CODEX_API_ENDPOINT,
      defaultModel: env["ZERO_MODEL"] ?? CODEX_DEFAULT_MODEL,
      wireApi: "responses",
    };
  }

  // Direct DeepSeek is the first metered fallback after Codex.
  // Its native Responses API supports Flash 0731 tool calling.
  const deepseekKey = env.DEEPSEEK_API_KEY;
  if (deepseekKey) {
    return {
      provider: "deepseek",
      apiKey: deepseekKey,
      baseUrl: env.DEEPSEEK_BASE_URL ?? DEEPSEEK_DEFAULT_BASE_URL,
      defaultModel: DEEPSEEK_DEFAULT_MODEL,
      wireApi: "responses",
    };
  }

  const openrouterKey = env.OPENROUTER_API_KEY;
  if (openrouterKey) {
    return {
      provider: "openrouter",
      apiKey: openrouterKey,
      baseUrl: "https://openrouter.ai/api/v1",
      defaultModel: DEFAULT_OPENROUTER_MODEL,
      wireApi: openAICompatibleWireApi(env, "OPENROUTER_WIRE_API"),
    };
  }

  const azureKey = configuredAzureCredential(env);
  if (azureKey) {
    return discoveredAzureConnection(azureKey, preferredModel, env);
  }

  const openaiKey = env.OPENAI_API_KEY;
  if (openaiKey) {
    return {
      provider: "openai",
      apiKey: openaiKey,
      baseUrl: env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
      defaultModel: env.OPENAI_MODEL ?? DEFAULT_OPENAI_MODEL,
      wireApi: openAICompatibleWireApi(env, "OPENAI_WIRE_API"),
    };
  }

  // Z.ai GLM and Moonshot Kimi are explicit alternatives. They are tried
  // before Anthropic so Anthropic remains the final provider fallback.
  //
  // Z.ai GLM — Anthropic-compatible wire. Rides the anthropic
  // header/url/parser paths (routed by PiAiRuntime.isAnthropicWire). The
  // `wireApi` below is an inert default that is intentionally UNUSED for z-ai;
  // do NOT add z-ai to isOpenAICompat.
  const zaiKey = env.Z_AI_API_KEY;
  if (zaiKey) {
    return {
      provider: "z-ai",
      apiKey: zaiKey,
      baseUrl: env.Z_AI_BASE_URL ?? ZAI_DEFAULT_BASE_URL,
      defaultModel: ZAI_DEFAULT_MODEL,
      wireApi: "chat_completions",
    };
  }

  // Moonshot Kimi — Anthropic-compatible wire, same treatment as z-ai. Rides
  // the Anthropic wire (routed by PiAiRuntime.isAnthropicWire); the `wireApi`
  // below is an inert default that is intentionally UNUSED for kimi — do NOT
  // add kimi to isOpenAICompat.
  const kimiKey = env.KIMI_API_KEY;
  if (kimiKey) {
    return {
      provider: "kimi",
      apiKey: kimiKey,
      baseUrl: env.KIMI_BASE_URL ?? KIMI_DEFAULT_BASE_URL,
      defaultModel: KIMI_DEFAULT_MODEL,
      wireApi: "chat_completions",
    };
  }

  // Alibaba Qwen — same explicit-opt-in treatment as z-ai/kimi, still
  // before the Anthropic final fallback.
  const qwenKey = env.QWEN_API_KEY;
  if (qwenKey) {
    return {
      provider: "qwen",
      apiKey: qwenKey,
      baseUrl: env.QWEN_BASE_URL ?? QWEN_DEFAULT_BASE_URL,
      defaultModel: QWEN_DEFAULT_MODEL,
      wireApi: "chat_completions",
    };
  }

  // xAI Grok — OpenAI-compatible wire, same explicit-opt-in treatment as
  // z-ai/kimi/qwen, still before the Anthropic final fallback.
  const xaiKey = env.XAI_API_KEY;
  if (xaiKey) {
    return {
      provider: "xai",
      apiKey: xaiKey,
      baseUrl: env.XAI_BASE_URL ?? XAI_DEFAULT_BASE_URL,
      defaultModel: XAI_DEFAULT_MODEL,
      wireApi: openAICompatibleWireApi(env, "XAI_WIRE_API"),
    };
  }

  // OpenCode Zen — multi-wire gateway selected per model (see
  // opencodeWireApiForModel), same explicit-opt-in treatment as z-ai/kimi/qwen/xai,
  // still before the Anthropic final fallback.
  const opencodeKey = env.OPENCODE_API_KEY;
  if (opencodeKey) {
    return {
      provider: "opencode",
      apiKey: opencodeKey,
      baseUrl: env.OPENCODE_BASE_URL ?? OPENCODE_DEFAULT_BASE_URL,
      defaultModel: OPENCODE_DEFAULT_MODEL,
      wireApi: opencodeWireApiForModel(preferredModel),
    };
  }

  // Anthropic API key — checked last among BYOK providers so explicit
  // selections (config, env override, model routing, Codex) win first.
  const anthropicKey = env.ANTHROPIC_API_KEY;
  if (anthropicKey) {
    return {
      provider: "anthropic",
      apiKey: anthropicKey,
      baseUrl: env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com",
      defaultModel: DEFAULT_ANTHROPIC_MODEL,
      wireApi: "chat_completions",
    };
  }

  // Together AI — late ambient fallback, after Anthropic. It was added
  // after the other providers, so a shell that exports TOGETHER_API_KEY next to
  // an existing provider key must keep resolving to that provider; Together is
  // then reached through ZERO_SELECTED_PROVIDER=together, the Connections
  // picker, or an explicit `together/<model>` id.
  if (env.TOGETHER_API_KEY?.trim()) {
    return { provider: "together", apiKey: env.TOGETHER_API_KEY,
      baseUrl: togetherBaseUrl(env),
      defaultModel: TOGETHER_DEFAULT_MODEL, wireApi: "chat_completions" };
  }

  // GMI Cloud — last ambient fallback, after Together, for the same reason.
  if (env.GMI_API_KEY?.trim()) {
    return { provider: "gmi", apiKey: env.GMI_API_KEY,
      baseUrl: gmiBaseUrl(env),
      defaultModel: GMI_DEFAULT_MODEL, wireApi: "chat_completions" };
  }

  // AI API (aiapi.network) — last ambient fallback, after GMI, for the same reason.
  if (env.AIAPI_NETWORK_API_KEY?.trim()) {
    return { provider: "aiapi-network", apiKey: env.AIAPI_NETWORK_API_KEY,
      baseUrl: aiapiNetworkBaseUrl(env),
      defaultModel: AIAPI_NETWORK_DEFAULT_MODEL, wireApi: "chat_completions" };
  }

  // Voight — last ambient fallback, after AI API, for the same reason.
  if (env.VOIGHT_API_KEY?.trim()) {
    return { provider: "voight", apiKey: env.VOIGHT_API_KEY,
      baseUrl: voightBaseUrl(env),
      defaultModel: VOIGHT_DEFAULT_MODEL, wireApi: "chat_completions" };
  }

  // No key found — default to Anthropic (will fail at runtime with helpful message)
  return {
    provider: "anthropic",
    apiKey: "",
    baseUrl: env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com",
    defaultModel: DEFAULT_ANTHROPIC_MODEL,
    wireApi: "chat_completions",
  };
}
