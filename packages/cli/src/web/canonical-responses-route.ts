/** Direct Responses endpoints qualified for hosted review and local provider relay. */
export function isCanonicalResponsesRoute(provider: string, route: { baseUrl: string; wireApi: string }): boolean {
  if (route.wireApi !== "responses") return false;
  const base = route.baseUrl.replace(/\/$/, "");
  if (provider === "openai") return base === "https://api.openai.com/v1";
  return provider === "azure" && isCanonicalAzureV1(base);
}

export function isCanonicalAzureV1(baseUrl: string): boolean {
  return /^https:\/\/[a-z0-9-]+\.(?:openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)\/openai\/v1$/i.test(baseUrl.replace(/\/$/, ""));
}

/** Qualified key-authenticated Azure Chat Completions deployment for bounded inference. */
export function isQualifiedAzureChatRoute(route: {
  provider: string; wireApi: string | undefined; baseUrl: string; model: string; apiKey: string; env: Readonly<NodeJS.ProcessEnv>;
}): boolean {
  return route.provider === "azure" && route.wireApi === "chat_completions"
    && route.model.toLowerCase() === "deepseek-v4-pro" && isCanonicalAzureV1(route.baseUrl)
    && !!route.apiKey && route.apiKey !== "entra-id" && route.env.AZURE_OPENAI_AUTH?.trim().toLowerCase() !== "entra";
}

/** Direct Entra streaming support is qualified on the Cognitive Services endpoint. */
export function isQualifiedAzureEntraChatRoute(route: Parameters<typeof isQualifiedAzureChatRoute>[0]): boolean {
  return route.provider === "azure" && route.wireApi === "chat_completions"
    && route.model.toLowerCase() === "deepseek-v4-pro" && isCanonicalAzureV1(route.baseUrl)
    && new URL(route.baseUrl).hostname.endsWith(".cognitiveservices.azure.com")
    && (route.apiKey === "entra-id" || route.env.AZURE_OPENAI_AUTH?.trim().toLowerCase() === "entra");
}

/** The direct OpenAI Chat Completions model qualified for bounded source inference. */
export function isQualifiedOpenAiChatRoute(route: {
  provider: string; wireApi: string | undefined; baseUrl: string; model: string; apiKey: string;
}): boolean {
  return route.provider === "openai" && route.wireApi === "chat_completions"
    && route.model === "gpt-4o-mini" && route.baseUrl.replace(/\/$/, "") === "https://api.openai.com/v1" && !!route.apiKey;
}
