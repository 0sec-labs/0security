import { VERSION } from "../../shared/index.js";
import { features } from "../../config/features.js";
import { type NativeMessage, type NativeContentBlock } from "../types.js";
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

export interface WireView extends WireSource {
  readonly isOpenAICompat: boolean;
  readonly isAnthropicWire: boolean;
  readonly isGoogleWire: boolean;
}

export function wireView(source: WireSource): WireView {
  return {
    ...source,
    get isOpenAICompat(): boolean { return isOpenAICompat.call(this); },
    get isAnthropicWire(): boolean { return isAnthropicWire.call(this); },
    get isGoogleWire(): boolean { return isGoogleWire.call(this); },
  };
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
export function isOpenAICompat(this: WireView): boolean {
  return (
    this.provider === "openrouter" ||
    this.provider === "openai" ||
    this.provider === "chatgpt-plan" ||
    this.provider === "azure" ||
    this.provider === "deepseek" ||
    this.provider === "qwen" ||
    this.provider === "xai" ||
    this.provider === "together" ||
    this.provider === "gmi" ||
    (this.provider === "opencode" &&
      (this.wireApi === "chat_completions" || this.wireApi === "responses")) ||
    // chatgpt-codex always speaks Responses API; treat it as
    // OpenAI-compat for body-shape branching purposes (the Responses
    // wire-API code paths below already key on `wireApi === "responses"`
    // and produce a body codex's backend accepts as-is).
    this.provider === "chatgpt-codex"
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
export function isAnthropicWire(this: WireView): boolean {
  return (
    this.provider === "anthropic" ||
    this.provider === "z-ai" ||
    this.provider === "kimi" ||
    (this.provider === "opencode" && this.wireApi === "anthropic_messages")
  );
}

/** Whether this OpenCode Zen model uses the Google generateContent wire. */
export function isGoogleWire(this: WireView): boolean {
  return this.provider === "opencode" && this.wireApi === "google_generate_content";
}

/** Build the appropriate headers for the configured provider. */
export function buildHeaders(this: WireView): Record<string, string> {
  if (this.provider === "chatgpt-codex") {
    // OAuth bearer set lazily by ensureFreshHeaders() before each
    // request — we keep a sync facade here for caller ergonomics but
    // the actual access_token is injected pre-flight. Setting an
    // empty Authorization here would override the populated one, so
    // intentionally OMIT it — the pre-flight method writes it.
    // Keep our client identity separate from the shared backend protocol version.
    return {
      "Content-Type": "application/json",
      ...CODEX_PROTOCOL_HEADERS,
      "x-codex-routing-hint": `model=${this.model}`,
      "User-Agent": `0/${VERSION}`,
    };
  }
  if (this.isGoogleWire) {
    return {
      "Content-Type": "application/json",
      "x-goog-api-key": this.apiKey,
    };
  }
  if (this.isOpenAICompat) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.provider === "azure") {
      // Azure OpenAI uses api-key header, not Bearer token
      headers["api-key"] = this.apiKey;
    } else {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }
    if (this.provider === "openrouter") {
      headers["HTTP-Referer"] = "https://0.security";
      headers["X-Title"] = "0 Security Scanner";
    }
    return headers;
  }
  // Anthropic Messages wire — also serves the z-ai/GLM and kimi/Moonshot
  // providers (see `isAnthropicWire`). Explicit positive check rather than a
  // bare `else` so a provider that is neither OpenAI-compat nor Anthropic
  // wire fails loudly here instead of silently getting Anthropic headers.
  if (this.isAnthropicWire) {
    return {
      "Content-Type": "application/json",
      "x-api-key": this.apiKey,
      "anthropic-version": "2023-06-01",
    };
  }
  throw new Error(`buildHeaders: provider ${this.provider} is not mapped to a wire`);
}

/** Build the API endpoint URL. */
export function buildUrl(this: WireView): string {
  if (this.provider === "chatgpt-codex") {
    // Codex backend is a fixed endpoint — no base URL substitution.
    // The path is always `/backend-api/codex/responses` regardless of
    // the requested model; that's how the upstream Codex CLI talks
    // to it too.
    return CODEX_API_ENDPOINT;
  }
  if (this.isGoogleWire) {
    return `${this.baseUrl}/models/${this.model}:generateContent`;
  }
  if (this.isOpenAICompat) {
    return `${this.baseUrl}/${this.wireApi === "responses" ? "responses" : "chat/completions"}`;
  }
  // Anthropic Messages wire — also serves z-ai/GLM and kimi/Moonshot (see
  // `isAnthropicWire`). Explicit positive check rather than a bare fallthrough
  // so an unmapped provider fails loudly instead of silently hitting
  // `/v1/messages`.
  if (this.isAnthropicWire) {
    if (this.provider === "opencode") return `${this.baseUrl}/messages`;
    // Kimi's documented base used to carry /v1 (the old default); drop it so KIMI_BASE_URL=.../coding/v1 does not become /v1/v1.
    const base = this.provider === "kimi" ? this.baseUrl.replace(/\/v1\/?$/, "") : this.baseUrl;
    return `${base}/v1/messages`;
  }
  throw new Error(`buildUrl: provider ${this.provider} is not mapped to a wire`);
}

/**
 * Chat-completions param name for the token cap. Newer OpenAI model
 * families (gpt-5/6, o1/o2/o3) reject the legacy `max_tokens` field
 * and require `max_completion_tokens`. Older models still accept the
 * legacy name, so we flip based on model prefix.
 */
export function maxTokensParamKey(this: WireView): "max_tokens" | "max_completion_tokens" {
  return maxTokensParamKeyFor(this.model);
}

/** The same choice by model id alone, for callers that hold no wire view (the pi-ai JSON chat adapter). */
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
export function anthropicThinkingField(this: WireView): Record<string, unknown> {
  if (this.provider === "anthropic") {
    return features.retainedReasoning ? { thinking: { type: "adaptive" } } : {};
  }
  if (this.provider !== "z-ai") return {};

  const budget = zaiThinkingBudget();
  if (this.model.startsWith("glm-5.3")) {
    const reasoningEffort =
      this.reasoningEffort ??
      (budget <= 2048 ? "low" : budget <= 4096 ? "high" : "max");
    return {
      thinking: { type: "enabled" },
      reasoning_effort: reasoningEffort,
    };
  }

  if (budget <= 0) return {};
  return { thinking: { type: "enabled", budget_tokens: budget } };
}

/** Convert the unified transcript into Gemini generateContent contents. */
export function googleContents(this: WireView, messages: NativeMessage[]): Array<Record<string, unknown>> {
  const toolNames = new Map<string, string>();
  const upstreamCallIds = new Map<string, string>();
  const contents: Array<Record<string, unknown>> = [];

  for (const message of messages) {
    const parts: Array<Record<string, unknown>> = [];
    const rawParts =
      message.role === "assistant" &&
      message.providerRaw?.provider === this.provider &&
      message.providerRaw.model === this.model &&
      message.providerRaw.wireApi === this.wireApi &&
      Array.isArray(message.providerRaw.output)
        ? message.providerRaw.output as Array<Record<string, unknown>>
        : undefined;

    if (rawParts) {
      const toolUses = message.content.filter(
        (block): block is Extract<NativeContentBlock, { type: "tool_use" }> =>
          block.type === "tool_use",
      );
      let toolUseIndex = 0;
      for (const part of rawParts) {
        const call =
          part.functionCall && typeof part.functionCall === "object"
            ? part.functionCall as Record<string, unknown>
            : undefined;
        const toolUse = call ? toolUses[toolUseIndex++] : undefined;
        const name = typeof call?.name === "string" ? call.name : toolUse?.name;
        if (toolUse && name) {
          toolNames.set(toolUse.id, name);
          if (typeof call?.id === "string") upstreamCallIds.set(toolUse.id, call.id);
        }
        parts.push(part);
      }
    } else {
      for (const block of message.content) {
        if (block.type === "text") {
          parts.push({ text: block.text });
        } else if (block.type === "image") {
          parts.push({ inlineData: { mimeType: block.mediaType, data: block.data } });
        } else if (block.type === "tool_use") {
          toolNames.set(block.id, block.name);
          upstreamCallIds.set(block.id, block.id);
          parts.push({ functionCall: { id: block.id, name: block.name, args: block.input } });
        } else if (block.type === "tool_result") {
          const name = toolNames.get(block.tool_use_id);
          if (!name) {
            throw new Error(`Google tool result ${block.tool_use_id} has no matching tool call`);
          }
          const upstreamId = upstreamCallIds.get(block.tool_use_id);
          parts.push({
            functionResponse: {
              ...(upstreamId ? { id: upstreamId } : {}),
              name,
              response: {
                name,
                content: block.is_error ? `Error: ${block.content}` : block.content,
              },
            },
          });
        }
      }
    }
    if (parts.length > 0) {
      contents.push({ role: message.role === "assistant" ? "model" : "user", parts });
    }
  }
  return contents;
}
