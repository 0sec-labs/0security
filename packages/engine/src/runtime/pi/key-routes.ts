/**
 * Per-route request shaping for the key-based providers pi serves through our adapter layer: kimi, z-ai, qwen and
 * OpenCode (Zen and Go). Everything here reproduces what the legacy client sent to the same endpoint; see json-wire.ts
 * for the JSON-over-SSE adapters and the Responses `onPayload` below for the one wire that streams natively.
 */
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { VERSION } from "../../shared/index.js";
import { features } from "../../config/features.js";
import { isOpenCodeGoEndpoint } from "../opencode-go.js";
import { providerSupportsPromptCache } from "../prompt-cache.js";
import { anthropicThinkingField, type WireSource } from "../providers/wire-shape.js";
import type { ApiProvider, WireApi } from "../providers/provider-config.js";
import { createChatJsonFetch, createGoogleJsonFetch, createMessagesJsonFetch } from "./json-wire.js";
import type { PiRoute } from "./route.js";

export interface KeyRouteContext {
  env: Readonly<NodeJS.ProcessEnv>;
  system: string;
  maxTokens: number;
  /** pi conversation id; the Go session id is `ses_<id>` for the life of the runtime. */
  conversationId: string;
  /** The dispatching fetch (modelFetch or an injected one). */
  baseFetch: typeof fetch;
  /** Gateway admission on the final serialized request (no-op unless ZERO_REQUIRE_REQUEST_ADMISSION=1). */
  admit: (url: URL, init: RequestInit) => Promise<void>;
  /** An embedder's own `onPayload`, applied first. */
  innerOnPayload?: SimpleStreamOptions["onPayload"];
}

export interface KeyRoutePlan {
  /** The fetch the policy layer dispatches through. */
  baseFetch: typeof fetch;
  /** The adapter rewrites the body, so admission is checked there rather than on pi's body. */
  transformsBody: boolean;
  /** pi stream options to merge over the common ones. */
  options: Partial<SimpleStreamOptions>;
  /** Whether a reasoning sidecar may be replayed to this endpoint (legacy never replays thinking to these). */
  retainsReasoning: boolean;
  /** Final usage is authoritative only after the native Chat Completions terminator. */
  requireChatDone?: boolean;
}

const WIRE_OF_API: Record<string, WireApi> = {
  "anthropic-messages": "anthropic_messages", "google-generative-ai": "google_generate_content",
  "openai-responses": "responses", "openai-completions": "chat_completions",
};

/** OpenCode Go identifies a conversation by an opaque session id and its own user agent; keyed on the destination, never the label. */
export function goEndpointHeaders(route: Pick<PiRoute, "rawBaseUrl">, conversationId: string): Record<string, string> {
  return URL.canParse(route.rawBaseUrl) && isOpenCodeGoEndpoint(new URL(route.rawBaseUrl))
    ? { "x-opencode-session": `ses_${conversationId}`, "User-Agent": `0/${VERSION}` } : {};
}

/**
 * pi-ai adds its own session header to any `opencode.ai` host regardless of scheme, port or path. Only a verified Go
 * endpoint may carry the conversation id, so every other destination explicitly drops it (a null header is removed).
 */
export function sessionHeaders(route: Pick<PiRoute, "rawBaseUrl">, conversationId: string): Record<string, string | null> {
  const go = goEndpointHeaders(route, conversationId);
  return Object.keys(go).length ? go : { "x-opencode-session": null };
}

/**
 * The OpenAI SDK under pi-ai adds OPENAI_ORG_ID, OPENAI_PROJECT_ID and OPENAI_CUSTOM_HEADERS from the process
 * environment to every client. They belong to an OpenAI account, so AI API and Voight requests drop them (a null header is
 * removed) and state their own key again in case the custom headers carry another Authorization.
 */
export function withoutOpenAiAccountHeaders(route: Pick<PiRoute, "zeroProvider" | "apiKey">, custom = process.env.OPENAI_CUSTOM_HEADERS): Record<string, string | null> {
  if (route.zeroProvider !== "aiapi-network" && route.zeroProvider !== "voight") return {};
  const names = (custom ?? "").split("\n").filter(line => line.includes(":")).map(line => line.slice(0, line.indexOf(":")).trim().toLowerCase()).filter(Boolean);
  return Object.fromEntries([
    ...["openai-organization", "openai-project", ...names].map(name => [name, null] as const),
    ["authorization", `Bearer ${route.apiKey}`],
  ]);
}

export function planKeyRoute(route: PiRoute, ctx: KeyRouteContext): KeyRoutePlan | undefined {
  if (!["kimi", "z-ai", "qwen", "opencode"].includes(route.zeroProvider)) return undefined;
  return planJsonWire(route, ctx);
}

/** The JSON exchanges (Messages, chat completions, generateContent) and OpenCode's Responses body, for any provider. */
export function planJsonWire(route: PiRoute, ctx: KeyRouteContext): KeyRoutePlan | undefined {
  const provider = route.zeroProvider as ApiProvider;
  const wireApi = WIRE_OF_API[route.api];
  if (!wireApi) return undefined;
  const effort = ctx.env["ZERO_REASONING_EFFORT"];
  const source: WireSource = { provider, model: route.model, apiKey: route.apiKey, baseUrl: route.rawBaseUrl, wireApi, ...(effort ? { reasoningEffort: effort } : {}) };
  const common = { source, fetchImpl: ctx.baseFetch, extraHeaders: goEndpointHeaders(route, ctx.conversationId), beforeDispatch: ctx.admit };
  if (route.api === "anthropic-messages") {
    const promptCache = features.promptCache && providerSupportsPromptCache(provider);
    return {
      baseFetch: createMessagesJsonFetch({ ...common, system: ctx.system, thinking: anthropicThinkingField(source), promptCache }),
      transformsBody: true, retainsReasoning: false, options: { cacheRetention: "none" },
    };
  }
  if (route.api === "openai-completions") {
    const streamChat = provider === "azure" && route.auth?.kind === "grant" && route.auth.transport.azureChatSse === true;
    return { baseFetch: createChatJsonFetch({ ...common, streamChat, ...(effort ? { reasoningEffort: effort } : {}) }), transformsBody: true, retainsReasoning: true, requireChatDone: streamChat, options: { cacheRetention: "none" } };
  }
  if (route.api === "google-generative-ai") {
    return { baseFetch: createGoogleJsonFetch({ ...common, maxTokens: ctx.maxTokens }), transformsBody: true, retainsReasoning: true, options: {} };
  }
  // OpenCode Responses streams natively; only the request body differs from pi's default.
  return {
    baseFetch: ctx.baseFetch, transformsBody: false, retainsReasoning: true,
    options: {
      cacheRetention: "none",
      onPayload: async (body, model) => {
        const payload = (await ctx.innerOnPayload?.(body, model)) ?? body;
        if (!payload || typeof payload !== "object") throw new Error("Invalid OpenCode Responses request");
        const { store: _store, prompt_cache_key: _cacheKey, ...request } = payload as Record<string, unknown>;
        if (!Array.isArray(request.input)) throw new Error("Invalid OpenCode Responses input");
        // The system prompt travels as the first input item with input_text parts, as it always has.
        const input = request.input.filter((item, index) => index !== 0 || (item?.role !== "system" && item?.role !== "developer"));
        input.unshift({ role: "system", content: [{ type: "input_text", text: ctx.system }] });
        return { ...request, input, max_output_tokens: ctx.maxTokens };
      },
    },
  };
}
