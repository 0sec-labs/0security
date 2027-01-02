import { VERSION } from "../../shared/index.js";
import { features } from "../../config/features.js";
import { CODEX_API_ENDPOINT, CODEX_PROTOCOL_HEADERS, type ApiProvider, type WireApi, zaiThinkingBudget } from "./provider-config.js";

/** Plain-data input for the wire-shaping helpers: the fields they read, never the runtime. */
export interface WireSource {
  provider: ApiProvider;
  model: string;
  apiKey: string;
  baseUrl: string;
  wireApi: WireApi;
  reasoningEffort?: string;
}

/**
 * Whether this provider uses OpenAI-compatible chat/completions format.
 *
 * DO NOT add "z-ai" or "kimi" here. They speak the Anthropic Messages wire
 * (see `isAnthropicWire`); adding them to this getter would silently route
 * them to `/chat/completions` with a Bearer header and break them. Their
 * `wireApi` field is set to "chat_completions" by detectProvider only as an
 * inert default — it is intentionally unused for these two providers.
 */
export function isOpenAICompat(source: WireSource): boolean {
  return (
    source.provider === "openrouter" ||
    source.provider === "openai" ||
    source.provider === "chatgpt-plan" ||
    source.provider === "azure" ||
    source.provider === "deepseek" ||
    source.provider === "qwen" ||
    source.provider === "xai" ||
    source.provider === "together" ||
    source.provider === "gmi" ||
    source.provider === "aiapi-network" ||
    source.provider === "voight" ||
    (source.provider === "opencode" &&
      (source.wireApi === "chat_completions" || source.wireApi === "responses")) ||
    // chatgpt-codex always speaks Responses API; treat it as
    // OpenAI-compat for body-shape branching purposes (the Responses
    // wire-API code paths below already key on `wireApi === "responses"`
    // and produce a body codex's backend accepts as-is).
    source.provider === "chatgpt-codex"
  );
}

/**
 * Whether this provider speaks the Anthropic Messages wire (`/v1/messages`
 * with `x-api-key` + `anthropic-version`, Anthropic-shaped body + response).
 *
 * z-ai (GLM) and kimi (Moonshot) are Anthropic-compatible endpoints, so they
 * ride this wire alongside real Anthropic. This is the POSITIVE predicate
 * that drives buildUrl / buildHeaders and the Anthropic branches of
 * execute() / executeNative() — replacing the old implicit "everything that
 * isn't isOpenAICompat" else-fallthrough, which was a footgun: adding a
 * provider to isOpenAICompat, or trusting these two's `wireApi` field, would
 * have silently mis-routed them off the Anthropic wire.
 */
export function isAnthropicWire(source: WireSource): boolean {
  return (
    source.provider === "anthropic" ||
    source.provider === "z-ai" ||
    source.provider === "kimi" ||
    (source.provider === "opencode" && source.wireApi === "anthropic_messages")
  );
}

/** Whether this OpenCode Zen model uses the Google generateContent wire. */
export function isGoogleWire(source: WireSource): boolean {
  return source.provider === "opencode" && source.wireApi === "google_generate_content";
}

/** Build the appropriate headers for the configured provider. */
export function buildHeaders(source: WireSource): Record<string, string> {
  if (source.provider === "chatgpt-codex") {
    // OAuth bearer set lazily by ensureFreshHeaders() before each
    // request — we keep a sync facade here for caller ergonomics but
    // the actual access_token is injected pre-flight. Setting an
    // empty Authorization here would override the populated one, so
    // intentionally OMIT it — the pre-flight method writes it.
    // Keep our client identity separate from the shared backend protocol version.
    return {
      "Content-Type": "application/json",
      ...CODEX_PROTOCOL_HEADERS,
      "x-codex-routing-hint": `model=${source.model}`,
      "User-Agent": `0/${VERSION}`,
    };
  }
  if (isGoogleWire(source)) {
    return {
      "Content-Type": "application/json",
      "x-goog-api-key": source.apiKey,
    };
  }
  if (isOpenAICompat(source)) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (source.provider === "azure") {
      // Azure OpenAI uses api-key header, not Bearer token
      headers["api-key"] = source.apiKey;
    } else {
      headers["Authorization"] = `Bearer ${source.apiKey}`;
    }
    if (source.provider === "openrouter") {
      headers["HTTP-Referer"] = "https://0.security";
      headers["X-Title"] = "0 Security Scanner";
    }
    return headers;
  }
  // Anthropic Messages wire — also serves the z-ai/GLM and kimi/Moonshot
  // providers (see `isAnthropicWire`). Explicit positive check rather than a
  // bare `else` so a provider that is neither OpenAI-compat nor Anthropic
  // wire fails loudly here instead of silently getting Anthropic headers.
  if (isAnthropicWire(source)) {
    return {
      "Content-Type": "application/json",
      "x-api-key": source.apiKey,
      "anthropic-version": "2023-06-01",
    };
  }
  throw new Error(`buildHeaders: provider ${source.provider} is not mapped to a wire`);
}

/** Build the API endpoint URL. */
export function buildUrl(source: WireSource): string {
  if (source.provider === "chatgpt-codex") {
    // Codex backend is a fixed endpoint — no base URL substitution.
    // The path is always `/backend-api/codex/responses` regardless of
    // the requested model; that's how the upstream Codex CLI talks
    // to it too.
    return CODEX_API_ENDPOINT;
  }
  if (isGoogleWire(source)) {
    return `${source.baseUrl}/models/${source.model}:generateContent`;
  }
  if (isOpenAICompat(source)) {
    return `${source.baseUrl}/${source.wireApi === "responses" ? "responses" : "chat/completions"}`;
  }
  // Anthropic Messages wire — also serves z-ai/GLM and kimi/Moonshot (see
  // `isAnthropicWire`). Explicit positive check rather than a bare fallthrough
  // so an unmapped provider fails loudly instead of silently hitting
  // `/v1/messages`.
  if (isAnthropicWire(source)) {
    if (source.provider === "opencode") return `${source.baseUrl}/messages`;
    // Kimi's documented base used to carry /v1 (the old default); drop it so KIMI_BASE_URL=.../coding/v1 does not become /v1/v1.
    const base = source.provider === "kimi" ? source.baseUrl.replace(/\/v1\/?$/, "") : source.baseUrl;
    return `${base}/v1/messages`;
  }
  throw new Error(`buildUrl: provider ${source.provider} is not mapped to a wire`);
}

/**
 * Chat-completions param name for the token cap. Newer OpenAI model
 * families (gpt-5/6, o1/o2/o3) reject the legacy `max_tokens` field
 * and require `max_completion_tokens`. Older models still accept the
 * legacy name, so we flip based on model prefix.
 */
export function maxTokensParamKeyFor(model: string): "max_tokens" | "max_completion_tokens" {
  return /^gpt-[56](?:[-.]|$)|^o[1-3](?:[-_]|$)/i.test(model)
    ? "max_completion_tokens"
    : "max_tokens";
}

/**
 * Anthropic `thinking` body fragment. Real Anthropic Claude uses adaptive
 * thinking when retained reasoning is enabled. Z.ai GLM-5.3 requires
 * enabled thinking plus reasoning_effort; earlier GLM models use a
 * budget_tokens field. Kimi reasons natively and accepts neither field.
 */
export function anthropicThinkingField(source: WireSource): Record<string, unknown> {
  if (source.provider === "anthropic") {
    return features.retainedReasoning ? { thinking: { type: "adaptive" } } : {};
  }
  if (source.provider !== "z-ai") return {};

  const budget = zaiThinkingBudget();
  if (source.model.startsWith("glm-5.3")) {
    const reasoningEffort =
      source.reasoningEffort ??
      (budget <= 2048 ? "low" : budget <= 4096 ? "high" : "max");
    return {
      thinking: { type: "enabled" },
      reasoning_effort: reasoningEffort,
    };
  }

  if (budget <= 0) return {};
  return { thinking: { type: "enabled", budget_tokens: budget } };
}
