/**
 * Request shaping for the three routes whose credentials or framing are not a plain API key: Azure OpenAI (key or
 * Entra bearer), the ChatGPT Codex subscription backend and the ChatGPT plan (SIWC). Like key-routes.ts, everything
 * here reproduces what the legacy client sent to the same endpoint:
 *
 *  - Responses wires (Azure Responses, Codex, plan) stream natively, so pi's `openai-responses` api module reads the
 *    SSE. Pi renders the transcript (`input`); `onPayload` rebuilds the request around it into the exact legacy body,
 *    and the wire fetch sends it to the legacy URL with the legacy headers, resolved per request so an OAuth or Entra
 *    token is refreshed at send time.
 *  - Azure Chat Completions uses the JSON adapter with the same header hook. The qualified DeepSeek deployment streams SSE.
 *
 * Credential failures (refresh, Entra identity, plan permission) are recorded through `onFailure` before they are
 * thrown, so the runtime reports them verbatim instead of as a transport error.
 */
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { NativeToolDef } from "../types.js";
import { siwcHeaders } from "../siwc-connection.js";
import { AZURE_ENTRA_PLACEHOLDER, assertAzureEntraEndpoint, azureEntraEnabled, type AzureEntraTokenProvider } from "../providers/azure-entra.js";
import { refreshChatGptCodexAuthState } from "../providers/codex-auth.js";
import { PROCESS_SESSION_ID, type ApiProvider, type WireApi } from "../providers/provider-config.js";
import { buildHeaders, buildUrl, wireView, type WireSource } from "../providers/wire-shape.js";
import { createChatJsonFetch } from "./json-wire.js";
import type { KeyRouteContext, KeyRoutePlan } from "./key-routes.js";
import type { PiRoute } from "./route.js";

export const AUTH_ROUTE_PROVIDERS: readonly string[] = ["azure", "chatgpt-codex", "chatgpt-plan"];

export interface AuthRouteContext extends KeyRouteContext {
  tools: readonly NativeToolDef[];
  /** Responses `reasoning.effort`: the session/connection effort, else the model default. */
  responsesEffort: string | undefined;
  /** Chat `reasoning_effort`: only an effort someone set explicitly, never a model default. */
  explicitEffort: string | undefined;
  /** Opt-in server-side compaction threshold (prompt tokens). */
  compactionTokens: number | undefined;
  /** The runtime's Entra token source for this environment. */
  entraTokens: () => AzureEntraTokenProvider;
  /** Records a typed credential failure so the runtime reports it verbatim. */
  onFailure: (error: Error) => void;
  /** The ChatGPT plan's account catalog (model slugs), cached by the runtime. */
  siwcModels: (signal?: AbortSignal) => Promise<ReadonlySet<string>>;
  /** Forget a catalog lookup that failed, so the next request asks again. */
  resetSiwcModels: () => void;
}

type Record_ = Record<string, unknown>;

function record(value: unknown): Record_ | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record_ : undefined;
}

/** The connection exactly as the legacy client held it, for its URL and header builders. */
export function legacySource(route: PiRoute, effort?: string): WireSource {
  const wireApi: WireApi = route.api === "openai-responses" ? "responses" : "chat_completions";
  return { provider: route.zeroProvider as ApiProvider, model: route.model, apiKey: route.apiKey, baseUrl: route.rawBaseUrl, wireApi, ...(effort ? { reasoningEffort: effort } : {}) };
}

/**
 * Credential headers for a request, as the legacy `ensureFreshHeaders` builds them. Throws (plain Error) when the
 * credential cannot be produced; the caller decides how to record that.
 */
export async function legacyAuthHeaders(
  route: PiRoute,
  env: Readonly<NodeJS.ProcessEnv>,
  entraTokens: () => AzureEntraTokenProvider,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const base = buildHeaders.call(wireView(legacySource(route)));
  if (route.zeroProvider === "chatgpt-plan") {
    if (route.auth?.kind !== "plan") throw new Error("ChatGPT plan connection is unavailable");
    return siwcHeaders(route.auth.connection, signal);
  }
  if (usesAzureEntra(route, env)) {
    assertAzureEntraEndpoint(route.rawBaseUrl);
    delete base["api-key"];
    base["Authorization"] = `Bearer ${await entraTokens().getToken(signal)}`;
    return base;
  }
  if (route.zeroProvider !== "chatgpt-codex") return base;
  if (route.auth?.kind !== "codex") throw new Error("ChatGPT Codex auth: no credential captured for this runtime");
  const { accessToken, accountId } = await refreshChatGptCodexAuthState(route.auth.state);
  base["Authorization"] = `Bearer ${accessToken}`;
  if (accountId) base["ChatGPT-Account-Id"] = accountId;
  base["session_id"] = PROCESS_SESSION_ID;
  // The backend streams over SSE; an explicit Accept keeps an intermediary from buffering the whole reply.
  base["Accept"] = "text/event-stream";
  return base;
}

/** Recognize explicit Entra configuration and the marker carried by a captured connection. */
export function usesAzureEntra(route: Pick<PiRoute, "zeroProvider" | "apiKey">, env: Readonly<NodeJS.ProcessEnv>): boolean {
  return route.zeroProvider === "azure" && (azureEntraEnabled(env) || route.apiKey === AZURE_ENTRA_PLACEHOLDER);
}

// ── Responses body ─────────────────────────────────────────────────────────

function legacyItem(item: unknown, plan: boolean, hasReasoning: boolean): unknown {
  const value = record(item);
  if (!value) return item;
  if (value.type === "function_call") {
    // Retained reasoning pairs ids across items: keep pi's whole item then. Otherwise the legacy shape (no ids).
    if (hasReasoning) return plan ? { ...value, namespace: "zero" } : value;
    return { type: "function_call", call_id: value.call_id, ...(plan ? { namespace: "zero" } : {}), name: value.name, arguments: value.arguments };
  }
  if (hasReasoning) return value;
  if (value.type === "message" && value.role === "assistant" && Array.isArray(value.content)) {
    return { role: "assistant", content: value.content.map((part) => ({ type: "output_text", text: record(part)?.text })) };
  }
  if (value.role === "user" && Array.isArray(value.content)) {
    return { ...value, content: value.content.map((part) => {
      const p = record(part);
      return p?.type === "input_image" ? { type: "input_image", image_url: p.image_url } : part;
    }) };
  }
  return value;
}

/** Format Pi's rendered request for the Azure and ChatGPT Responses wire contracts. */
export function formatProviderResponsesBody(provider: string, piBody: unknown, route: Pick<PiRoute, "model">, ctx: Pick<AuthRouteContext, "system" | "tools" | "maxTokens" | "responsesEffort" | "compactionTokens">, statelessBroker = false): Record_ {
  const pi = record(piBody);
  if (!pi || !Array.isArray(pi.input)) throw new Error("Invalid Responses request");
  const plan = provider === "chatgpt-plan";
  const codex = provider === "chatgpt-codex";
  // Codex and the plan carry the system prompt as top-level `instructions`; Azure as the first input item.
  const rest = pi.input.filter((item, index) => index !== 0 || (record(item)?.role !== "system" && record(item)?.role !== "developer"));
  const hasReasoning = rest.some((item) => record(item)?.type === "reasoning");
  const input = rest.map((item) => legacyItem(item, plan, hasReasoning));
  if (!codex && !plan && !statelessBroker) input.unshift({ role: "system", content: [{ type: "input_text", text: ctx.system }] });
  const effort = ctx.responsesEffort;
  const body: Record_ = {
    model: route.model,
    ...(plan ? { store: false, stream: true } : {}),
    input,
    ...(codex || plan || statelessBroker ? { store: false, instructions: ctx.system } : {}),
    ...(!codex && !plan ? { max_output_tokens: ctx.maxTokens } : {}),
    ...(effort ? { reasoning: { effort, summary: "auto" }, include: ["reasoning.encrypted_content"] } : {}),
    ...(ctx.compactionTokens ? { context_management: [{ type: "compaction", compact_threshold: ctx.compactionTokens }] } : {}),
  };
  if (ctx.tools.length > 0) {
    const tools = ctx.tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description, strict: false, parameters: tool.input_schema }));
    body.tools = plan ? [{ type: "namespace", name: "zero", description: "0 local investigation tools", tools }] : tools;
    if (codex) { body.tool_choice = "auto"; body.parallel_tool_calls = true; }
  }
  return { ...body, stream: true, model: route.model };
}

/** The fetch under pi's Responses client: legacy URL, legacy headers (resolved now), admission on the final request. */
export function createResponsesWireFetch(options: {
  url: string;
  headers: (signal?: AbortSignal) => Promise<Record<string, string>>;
  /** Runs before the headers are resolved; a throw is a typed credential-side failure. */
  precheck?: (signal?: AbortSignal) => Promise<void>;
  fetchImpl: typeof fetch;
  beforeDispatch: (url: URL, init: RequestInit) => Promise<void>;
  onFailure: (error: Error) => void;
}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "POST") return options.fetchImpl(input, init);
    if (typeof init?.body !== "string") throw new Error("Responses wire request needs a serialized body");
    let headers: Record<string, string>;
    try {
      await options.precheck?.(init.signal ?? undefined);
      headers = await options.headers(init.signal ?? undefined);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!init.signal?.aborted) options.onFailure(failure);
      throw failure;
    }
    const url = new URL(options.url);
    const request: RequestInit = { method: "POST", signal: init.signal, redirect: "error", headers, body: init.body };
    await options.beforeDispatch(url, request);
    init.signal?.throwIfAborted();
    return options.fetchImpl(url.href, request);
  }) as typeof fetch;
}

/** The plan for an Azure, Codex or ChatGPT plan route; undefined for any other provider. */
export function planAuthRoute(route: PiRoute, ctx: AuthRouteContext): KeyRoutePlan | undefined {
  if (!AUTH_ROUTE_PROVIDERS.includes(route.zeroProvider)) return undefined;
  const source = legacySource(route, ctx.explicitEffort);
  const resolve = async (signal?: AbortSignal): Promise<Record<string, string>> => legacyAuthHeaders(route, ctx.env, ctx.entraTokens, signal);
  if (route.api === "openai-completions") {
    // The API-key DeepSeek deployment on Azure Cognitive Services has live SSE and usage coverage.
    const endpoint = new URL(route.baseUrl);
    const streamChat = route.zeroProvider === "azure" && /^DeepSeek-V4-Pro$/i.test(route.model)
      && endpoint.protocol === "https:" && endpoint.hostname.endsWith(".cognitiveservices.azure.com")
      && !usesAzureEntra(route, ctx.env);
    return {
      baseFetch: createChatJsonFetch({
        source, fetchImpl: ctx.baseFetch, beforeDispatch: ctx.admit,
        streamChat, ...(ctx.explicitEffort ? { reasoningEffort: ctx.explicitEffort } : {}),
        resolveHeaders: async (_wire, signal) => {
          try { return await resolve(signal); }
          catch (error) {
            const failure = error instanceof Error ? error : new Error(String(error));
            if (!signal?.aborted) ctx.onFailure(failure);
            throw failure;
          }
        },
      }),
      transformsBody: true, retainsReasoning: true, requireChatDone: streamChat, options: { cacheRetention: "none" },
    };
  }
  const options: Partial<SimpleStreamOptions> = {
    cacheRetention: "none",
    onPayload: async (body, model) => {
      const payload = (await ctx.innerOnPayload?.(body, model)) ?? body;
      return formatProviderResponsesBody(route.zeroProvider, payload, route, ctx);
    },
  };
  return {
    baseFetch: createResponsesWireFetch({
      url: buildUrl.call(wireView(source)), headers: resolve,
      // A plan request is only sent for a model in the account's own catalog, exactly as the legacy client checks.
      ...(route.zeroProvider === "chatgpt-plan" ? { precheck: async (signal?: AbortSignal) => {
        try {
          if (!(await ctx.siwcModels(signal)).has(route.model)) throw new Error("Selected model is not in this ChatGPT account's available catalog");
        } catch (error) { ctx.resetSiwcModels(); throw error; }
      } } : {}),
      fetchImpl: ctx.baseFetch, beforeDispatch: ctx.admit, onFailure: ctx.onFailure }),
    transformsBody: true, retainsReasoning: true, options,
  };
}

/**
 * Add `context_management` last. The shape is load-bearing (verified live on the Codex backend): an array of tagged
 * objects, never the object form the public docs show and never an empty array.
 */
export function withServerCompactionPayload(onPayload: SimpleStreamOptions["onPayload"], tokens: number): NonNullable<SimpleStreamOptions["onPayload"]> {
  return async (body, model) => {
    const payload = (await onPayload?.(body, model)) ?? body;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
    return { ...(payload as Record<string, unknown>), context_management: [{ type: "compaction", compact_threshold: tokens }] };
  };
}

/**
 * pi sends `thinking: {type: "disabled"}` for a Claude turn made with no reasoning level. 0 asks a Claude model for
 * adaptive thinking instead (the model decides how much), as the removed legacy client did; without it no thinking blocks
 * exist to retain and replay.
 */
export function withAdaptiveThinkingPayload(onPayload: SimpleStreamOptions["onPayload"]): NonNullable<SimpleStreamOptions["onPayload"]> {
  return async (body, model) => {
    const payload = (await onPayload?.(body, model)) ?? body;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
    const thinking = (payload as { thinking?: { type?: unknown } }).thinking;
    return thinking?.type === "disabled" ? { ...(payload as Record<string, unknown>), thinking: { type: "adaptive" } } : payload;
  };
}
