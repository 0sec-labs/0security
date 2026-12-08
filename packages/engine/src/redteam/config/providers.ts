/**
 * Provider registry for `kind: chat` targets in redteam.yaml: `provider: groq` fills in the base URL and the usual key variable so
 * the file names only a model variable. Nothing here is a secret and nothing is sent anywhere from this file; it is a table.
 *
 * Every entry was checked against the provider's own documentation (the `docs` URL, read on `VERIFIED`). A provider whose URL
 * could not be confirmed from its own docs is not listed. Defaults are https; the local servers default to loopback http, and
 * resolveChatEndpoint refuses plain http to any other host. An `endpointEnv` the target names always wins over the default here.
 *
 * `kind` says which wire format the endpoint speaks. Every entry today is OpenAI-compatible (POST <base>/chat/completions); the
 * native Anthropic and Bedrock targets keep their own target kinds, and Gemini is reached through its documented
 * OpenAI-compatible endpoint, which keeps one request shape and one reply parser.
 */
export const PROVIDER_KINDS = ["openai-compatible", "anthropic", "bedrock", "gemini"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export interface ProviderSpec {
  id: string;
  label: string;
  kind: ProviderKind;
  /** Base URL that `/chat/completions` is appended to; null when it depends on your account (then `endpointEnv` is required). */
  defaultBaseUrl: string | null;
  /** Name of the variable the user sets for providers whose host is account specific. Used when the target gives no endpointEnv. */
  endpointEnv?: string;
  /** Path added when the URL taken from the environment has none (Azure resource URLs are given without it). */
  pathSuffix?: string;
  /** Conventional model variable name, used when the target gives no modelEnv. */
  defaultModelEnv: string;
  /** Conventional key variable name, used when the target gives no apiKeyEnv; null for servers that need no key. */
  apiKeyEnv: string | null;
  /** True for a server you run yourself: http is allowed, only to loopback. */
  loopback: boolean;
  /** The provider's own documentation page the URL was read from. */
  docs: string;
  notes: string;
}

/** Retrieval date of every `docs` page below. */
export const PROVIDERS_VERIFIED = "2026-12-07";

const key = (id: string, base: string | null, rest: Omit<ProviderSpec, "id" | "defaultBaseUrl" | "kind" | "loopback" | "defaultModelEnv"> & { loopback?: boolean }): ProviderSpec =>
  ({ id, kind: "openai-compatible", defaultBaseUrl: base, loopback: false, defaultModelEnv: `${id.toUpperCase().replace(/-/g, "_")}_MODEL`, ...rest });

export const PROVIDERS: readonly ProviderSpec[] = [
  key("openai", "https://api.openai.com/v1", { label: "OpenAI", apiKeyEnv: "OPENAI_API_KEY", docs: "https://developers.openai.com/api/reference/resources/chat", notes: "Chat Completions API." }),
  key("azure-openai", null, { label: "Azure OpenAI (Microsoft Foundry)", endpointEnv: "AZURE_OPENAI_ENDPOINT", pathSuffix: "/openai/v1", apiKeyEnv: "AZURE_OPENAI_API_KEY", docs: "https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle", notes: "Set AZURE_OPENAI_ENDPOINT to your resource URL (https://<resource>.openai.azure.com); /openai/v1 is added. The model is your deployment name. Uses the v1 API, so no api-version." }),
  key("openrouter", "https://openrouter.ai/api/v1", { label: "OpenRouter", apiKeyEnv: "OPENROUTER_API_KEY", docs: "https://openrouter.ai/docs/quickstart", notes: "Model ids look like vendor/model." }),
  key("groq", "https://api.groq.com/openai/v1", { label: "Groq", apiKeyEnv: "GROQ_API_KEY", docs: "https://console.groq.com/docs/openai", notes: "OpenAI-compatible endpoint." }),
  key("together", "https://api.together.ai/v1", { label: "Together AI", apiKeyEnv: "TOGETHER_API_KEY", docs: "https://docs.together.ai/docs/openai-api-compatibility", notes: "" }),
  key("fireworks", "https://api.fireworks.ai/inference/v1", { label: "Fireworks AI", apiKeyEnv: "FIREWORKS_API_KEY", docs: "https://docs.fireworks.ai/tools-sdks/openai-compatibility", notes: "Model ids look like accounts/<account>/models/<model>." }),
  key("mistral", "https://api.mistral.ai/v1", { label: "Mistral AI", apiKeyEnv: "MISTRAL_API_KEY", docs: "https://docs.mistral.ai/api/endpoint/chat", notes: "Docs list POST /v1/chat/completions on api.mistral.ai." }),
  key("deepseek", "https://api.deepseek.com", { label: "DeepSeek", apiKeyEnv: "DEEPSEEK_API_KEY", docs: "https://api-docs.deepseek.com/", notes: "Docs give https://api.deepseek.com as the OpenAI-format base URL." }),
  key("xai", "https://api.x.ai/v1", { label: "xAI", apiKeyEnv: "XAI_API_KEY", docs: "https://docs.grok.com/docs/api-reference", notes: "The docs show this base URL with the OpenAI SDK." }),
  key("perplexity", "https://api.perplexity.ai", { label: "Perplexity Sonar", apiKeyEnv: "PERPLEXITY_API_KEY", docs: "https://docs.perplexity.ai/docs/sonar/openai-compatibility", notes: "Docs give POST https://api.perplexity.ai/chat/completions." }),
  key("cerebras", "https://api.cerebras.ai/v1", { label: "Cerebras", apiKeyEnv: "CEREBRAS_API_KEY", docs: "https://inference-docs.cerebras.ai/resources/openai", notes: "" }),
  key("nvidia-nim", "https://integrate.api.nvidia.com/v1", { label: "NVIDIA NIM (hosted)", apiKeyEnv: "NVIDIA_API_KEY", docs: "https://docs.api.nvidia.com/nim/reference/llm-apis", notes: "Hosted catalog. A self-hosted NIM container: name its URL with endpointEnv. The key variable name is a convention, not from the docs." }),
  key("sambanova", "https://api.sambanova.ai/v1", { label: "SambaNova Cloud", apiKeyEnv: "SAMBANOVA_API_KEY", docs: "https://docs.sambanova.ai/docs/en/get-started/api-keys-urls.md", notes: "The key variable name is a convention, not from the docs." }),
  key("huggingface-router", "https://router.huggingface.co/v1", { label: "Hugging Face Inference Providers", apiKeyEnv: "HF_TOKEN", docs: "https://huggingface.co/docs/inference-providers/en/index", notes: "Fine-grained token with the Inference Providers permission. A model suffix such as :cheapest picks the routing." }),
  key("deepinfra", "https://api.deepinfra.com/v1/openai", { label: "DeepInfra", apiKeyEnv: "DEEPINFRA_API_KEY", docs: "https://docs.deepinfra.com/chat/overview", notes: "The key variable name is a convention, not from the docs." }),
  key("novita", "https://api.novita.ai/openai", { label: "Novita AI", apiKeyEnv: "NOVITA_API_KEY", docs: "https://docs.novita.ai/guides/llm-api", notes: "The key variable name is a convention, not from the docs." }),
  key("moonshot", "https://api.moonshot.ai/v1", { label: "Moonshot AI (Kimi)", apiKeyEnv: "MOONSHOT_API_KEY", docs: "https://platform.kimi.ai/docs/guide/start-using-kimi-api", notes: "" }),
  key("zhipu", "https://api.z.ai/api/paas/v4", { label: "Zhipu AI (Z.ai, GLM)", apiKeyEnv: "ZAI_API_KEY", docs: "https://docs.z.ai/guides/overview/quick-start", notes: "General API endpoint, not the coding-plan endpoint. The key variable name is a convention." }),
  key("qwen-dashscope", null, { label: "Alibaba Cloud Model Studio (Qwen, DashScope)", endpointEnv: "DASHSCOPE_ENDPOINT", apiKeyEnv: "DASHSCOPE_API_KEY", docs: "https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope", notes: "The host is per workspace and region: https://<WorkspaceId>.<region>.maas.aliyuncs.com/compatible-mode/v1 (for example region ap-southeast-1). Put that in DASHSCOPE_ENDPOINT. A key only works in the region it was made in." }),
  key("gemini", "https://generativelanguage.googleapis.com/v1beta/openai", { label: "Google Gemini (OpenAI-compatible endpoint)", apiKeyEnv: "GEMINI_API_KEY", docs: "https://aistudio.google.com/docs/openai", notes: "Google's documented OpenAI-compatible endpoint; the native generateContent API is not used here." }),
  key("cohere", "https://api.cohere.ai/compatibility/v1", { label: "Cohere (Compatibility API)", apiKeyEnv: "COHERE_API_KEY", docs: "https://docs.cohere.com/docs/compatibility-api", notes: "The key variable name is a convention, not from the docs." }),
  key("ollama", "http://localhost:11434/v1", { label: "Ollama (local)", loopback: true, apiKeyEnv: null, docs: "https://raw.githubusercontent.com/ollama/ollama/main/docs/api/openai-compatibility.mdx", notes: "Runs on this machine; no key." }),
  key("lm-studio", "http://localhost:1234/v1", { label: "LM Studio (local)", loopback: true, apiKeyEnv: null, docs: "https://lmstudio.ai/docs/developer/openai-compat", notes: "Runs on this machine; no key." }),
  key("vllm", "http://localhost:8000/v1", { label: "vLLM server (local)", loopback: true, apiKeyEnv: null, docs: "https://raw.githubusercontent.com/vllm-project/vllm/main/docs/serving/online_serving/openai_compatible_server.md", notes: "Default port 8000. If you started it with --api-key, name that key with apiKeyEnv." }),
  key("litellm-proxy", "http://localhost:4000", { label: "LiteLLM proxy (local)", loopback: true, apiKeyEnv: null, docs: "https://docs.litellm.ai/docs/proxy/quick_start", notes: "Default port 4000. A remote proxy: name its https URL with endpointEnv; a master key goes in apiKeyEnv." }),
  key("llama-cpp", "http://localhost:9931/v1", { label: "llama.cpp server (local)", loopback: true, apiKeyEnv: null, docs: "https://raw.githubusercontent.com/ggml-org/llama.cpp/master/tools/server/README.md", notes: "Default port 9931 in the current README (older builds used 8080; pass endpointEnv for those)." }),
];

export const PROVIDER_IDS: readonly string[] = PROVIDERS.map(provider => provider.id);

export function getProvider(id: string): ProviderSpec | undefined {
  return PROVIDERS.find(provider => provider.id === id);
}

/** The host a provider uses by default, or a short note when the host depends on your account. */
export function providerHost(provider: ProviderSpec): string {
  return provider.defaultBaseUrl ? new URL(provider.defaultBaseUrl).host : `(set ${provider.endpointEnv})`;
}
