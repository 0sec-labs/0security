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
