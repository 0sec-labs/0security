/**
 * Host-relayed inference for pi-ai: granted provider transports (`RuntimeConfig.providerTransport`) and the guest side
 * of the workbench provider proxy (`ZERO_WORKBENCH_PROVIDER_PROXY`).
 *
 * Neither route owns a credential or an endpoint. The request body is sent through `transport.request(envelope)` (a
 * host-side relay) or, for the guest proxy, POSTed to the fixed loopback address as the same envelope. pi still
 * renders the transcript; the adapters in key-routes.ts / provider-routes.ts rebuild the exact legacy wire body, and
 * the relay fetch below hands that body to the transport instead of the network. Nothing here makes a direct
 * provider call, and a non-POST is refused outright.
 *
 * The default wire follows the legacy rule for a grant (Codex and DeepSeek on Responses, Anthropic/z-ai/kimi on Messages,
 * everything else chat completions); the guest proxy keeps the wire the provider detection reports.
 */
import { createHash } from "node:crypto";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { GrantedProviderTransport, RuntimeConfig } from "../types.js";
import { WORKBENCH_CREDENTIAL_PLACEHOLDER } from "../workbench-provider-broker.js";
import { LOCAL_ADMISSION_UNAVAILABLE } from "../request-admission.js";
import { providerLabel } from "../providers/diagnostics.js";
import type { ApiProvider, WireApi } from "../providers/provider-config.js";
import { planJsonWire, type KeyRoutePlan } from "./key-routes.js";
import { createResponsesWireFetch, formatProviderResponsesBody, type AuthRouteContext } from "./provider-routes.js";
import type { PiApi, PiRoute } from "./route.js";

/** The origin a transport grant carries as its (never dialled) base URL. */
export const TRANSPORT_RELAY_ORIGIN = "https://provider-relay.invalid";

export interface GuestProxy { url: string; model: string; models: readonly string[]; provider: ApiProvider }

/** The wire a granted provider speaks (legacy `applyConfiguration` for a transport grant). */
export function grantWire(provider: string): WireApi {
  return provider === "chatgpt-codex" || provider === "deepseek" ? "responses"
    : provider === "anthropic" || provider === "z-ai" || provider === "kimi" ? "anthropic_messages"
    : "chat_completions";
}

function apiOf(wire: WireApi): PiApi {
  return wire === "responses" ? "openai-responses" : wire === "anthropic_messages" ? "anthropic-messages"
    : wire === "google_generate_content" ? "google-generative-ai" : "openai-completions";
}

/** A route that sends through a transport. The `auth` marker is what the runtime keys every relay decision on. */
export function relayRoute(provider: ApiProvider, wire: WireApi, model: string, rawBaseUrl: string, transport: GrantedProviderTransport, proxy?: GuestProxy): PiRoute {
  const api = apiOf(wire);
  return {
    zeroProvider: provider, piProvider: api === "anthropic-messages" ? "anthropic" : api === "google-generative-ai" ? "google" : "openai-compat",
    api, baseUrl: api === "anthropic-messages" ? rawBaseUrl.replace(/\/v1\/?$/, "").replace(/\/$/, "") : rawBaseUrl, apiKey: "", model,
    label: providerLabel.call({ provider }), rawBaseUrl, connWireApi: wire,
    auth: { kind: "grant", transport, ...(proxy ? { proxy: { url: proxy.url, model: proxy.model } } : {}) },
  };
}

/** Validate a selection against its grant, exactly as the legacy client does, and build the route. */
export function grantedPiRoute(config: RuntimeConfig): PiRoute {
  const grant = config.providerTransport!;
  const model = config.model;
  if ((config.provider && config.provider !== grant.provider) || !model || !grant.models.includes(model)) throw new Error("Model is outside the explicit provider transport grant");
  for (const id of Object.values(config.agentModels ?? {})) if (id !== "auto" && !grant.models.includes(id)) throw new Error("Worker model is outside the explicit provider transport grant");
  const defaultWire = grantWire(grant.provider);
  const wire = grant.wireApi ?? defaultWire;
  if (wire !== defaultWire && !(wire === "responses" && (grant.provider === "openai" || grant.provider === "azure"))) {
    throw new Error("Wire API is outside the supported provider transport grant");
  }
  return relayRoute(grant.provider, wire, model, TRANSPORT_RELAY_ORIGIN, grant);
}

/** Recompute a grant route for another model of the same grant (fork, reconfigure). Fails closed outside the grant. */
export function grantedRouteForModel(route: PiRoute, model: string): PiRoute {
  const auth = route.auth;
  if (auth?.kind !== "grant") throw new Error("Not a transport route");
  if (!auth.transport.models.includes(model) && model !== route.model) throw new Error("Model is outside the explicit provider transport grant");
  return relayRoute(route.zeroProvider as ApiProvider, route.connWireApi as WireApi, model, route.rawBaseUrl, auth.transport, auth.proxy ? { ...auth.proxy, models: auth.transport.models, provider: route.zeroProvider as ApiProvider } : undefined);
}

/** The guest's view of the host broker as a transport: POST the envelope to the fixed loopback route. */
export function guestProxyTransport(proxy: GuestProxy): GrantedProviderTransport {
  return {
    provider: proxy.provider as GrantedProviderTransport["provider"], models: proxy.models,
    // Same hash the legacy client derives for the placeholder credential at the proxy address.
    identity: createHash("sha256").update(JSON.stringify([proxy.provider, proxy.url, WORKBENCH_CREDENTIAL_PLACEHOLDER])).digest("hex"),
    request: (envelope, signal) => fetch(proxy.url, {
      method: "POST", redirect: "error", headers: { "Content-Type": "application/json" }, body: JSON.stringify(envelope), ...(signal ? { signal } : {}),
    }),
  };
}

/** The generic Responses SDK needs an explicit completion type for Codex's done alias. */
function normalizeCodexRelaySse(response: Response): Response {
  if (!response.ok || !response.body || !response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) return response;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  const line = (value: string): string => {
    if (!value.startsWith("data:") || !value.includes('"response.done"')) return value;
    try {
      const event = JSON.parse(value.slice(5));
      const status = event?.response?.status;
      if (event?.type === "response.done" && (status === "completed" || status === "incomplete")) {
        return `data: ${JSON.stringify({ ...event, type: `response.${status}` })}${value.endsWith("\r") ? "\r" : ""}`;
      }
    } catch { /* Leave unreadable events for the SDK to reject. */ }
    return value;
  };
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      if (pending.length > 8 * 1024 * 1024) throw new Error("Codex relay SSE line exceeds response limit");
      if (lines.length) controller.enqueue(encoder.encode(`${lines.map(line).join("\n")}\n`));
    },
    flush(controller) {
      const tail = pending + decoder.decode();
      if (tail) controller.enqueue(encoder.encode(line(tail)));
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** A fetch that hands the final request body to the transport. It never touches the network itself. */
export function createRelayFetch(options: { provider: string; model: string; transport: GrantedProviderTransport; blocked?: () => void }): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "POST") throw new Error("Provider transport carries inference requests only; no direct network call is made");
    if (typeof init?.body !== "string") throw new Error("Provider transport request needs a serialized body");
    options.blocked?.();
    init.signal?.throwIfAborted();
    const response = await options.transport.request({ provider: options.provider, model: options.model, body: init.body }, init.signal ?? undefined);
    return options.provider === "chatgpt-codex" ? normalizeCodexRelaySse(response) : response;
  }) as typeof fetch;
}

/** Gateway admission cannot be proven through the guest proxy, so a policy that demands it refuses (legacy behaviour). */
export function proxyAdmissionBlock(env: Readonly<NodeJS.ProcessEnv>): () => void {
  return () => {
    if (env["ZERO_REQUIRE_REQUEST_ADMISSION"] === "1") throw new Error(`${LOCAL_ADMISSION_UNAVAILABLE} gateway admission cannot use a workbench proxy; no inference request sent`);
  };
}

/** Send exactly one bounded Chat Completions limit and request streamed usage. */
export function boundedOpenAiChatPayload(payload: unknown, maxTokens: number) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid bounded Chat Completions request.");
  const { max_tokens: _legacyCap, max_output_tokens: _responsesCap, ...fields } = payload as Record<string, unknown>;
  return { ...fields, max_completion_tokens: maxTokens, stream_options: { include_usage: true } };
}

/** The plan for a relayed route; undefined for any other route. */
export function planGrantRoute(route: PiRoute, ctx: AuthRouteContext): KeyRoutePlan | undefined {
  const auth = route.auth;
  if (auth?.kind !== "grant") return undefined;
  const relay = createRelayFetch({ provider: route.zeroProvider, model: route.model, transport: auth.transport, ...(auth.proxy ? { blocked: proxyAdmissionBlock(ctx.env) } : {}) });
  if (route.api === "openai-completions" && route.zeroProvider === "openai" && !auth.proxy
    && auth.transport.wireApi === "chat_completions" && route.model === "gpt-4o-mini") {
    return {
      baseFetch: relay, transformsBody: true, retainsReasoning: false,
      options: {
        onPayload: async (body, model) => boundedOpenAiChatPayload((await ctx.innerOnPayload?.(body, model)) ?? body, ctx.maxTokens),
      },
    };
  }
  if (route.api === "anthropic-messages" && route.zeroProvider === "anthropic" && !auth.proxy
    && auth.transport.wireApi === "anthropic_messages") {
    return {
      baseFetch: relay, transformsBody: true, retainsReasoning: true,
      options: {
        cacheRetention: "none",
        onPayload: async (body, model) => {
          const payload = (await ctx.innerOnPayload?.(body, model)) ?? body;
          if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid relayed Anthropic Messages request.");
          return { ...payload, max_tokens: ctx.maxTokens };
        },
      },
    };
  }
  if (route.api !== "openai-responses") return planJsonWire(route, { ...ctx, baseFetch: relay, admit: async () => {} });
  const options: Partial<SimpleStreamOptions> = {
    cacheRetention: "none",
    onPayload: async (body, model) => formatProviderResponsesBody(route.zeroProvider, (await ctx.innerOnPayload?.(body, model)) ?? body, route, ctx, Boolean(auth.proxy || auth.transport.wireApi === "responses")),
  };
  return {
    // The relay ignores URL and headers (the host injects the credential); the wire fetch only has to be well formed.
    baseFetch: createResponsesWireFetch({ url: route.rawBaseUrl, headers: async () => ({}), fetchImpl: relay, beforeDispatch: async () => {}, onFailure: ctx.onFailure }),
    transformsBody: true, retainsReasoning: true, options,
  };
}
