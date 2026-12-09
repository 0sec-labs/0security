/**
 * Provider/model/credential resolution for the experimental `RoderRuntime`.
 *
 * Built directly on `runtime/providers/` so env precedence,
 * `ZERO_SELECTED_PROVIDER` / `ZERO_FORCE_PROVIDER` pins, and explicit-apiKey
 * rules stay byte-identical to `PiAiRuntime`. Serves API-key providers
 * supported by Roder plus Amazon Bedrock and ChatGPT Codex OAuth; refuses
 * routes that require host-owned brokers, cyber access programs, or bespoke
 * JSON wires (`pi-ai` serves those by default).
 */
import type { RuntimeConfig } from "../types.js";
import { resolveWorkbenchProviderProxy } from "../workbench-provider-proxy.js";
import { detectProvider } from "../providers/provider-detect.js";
import {
  CODEX_API_ENDPOINT,
  normalizeModelForProvider,
  type ApiProvider,
  type WireApi,
} from "../providers/provider-config.js";
import { providerLabel } from "../providers/diagnostics.js";
import { readChatGptCodexAuthFile, readChatGptCodexEnv } from "../providers/codex-auth.js";
import type { RoderWireKind } from "./client.js";

export type RoderApi = Exclude<RoderWireKind, "faux">;

export interface RoderRoute {
  zeroProvider: string;
  roderProvider: string;
  api: RoderApi;
  baseUrl: string;
  apiKey: string;
  model: string;
  label: string;
  /** Base URL exactly as detectProvider reported it; keeps connection identity hashes identical to PiAiRuntime. */
  rawBaseUrl: string;
  /** The connection's wire as detected (before per-model upgrades), so model changes can recompute the route. */
  connWireApi: string;
}

export class RoderRouteError extends Error {
  override readonly name = "RoderRouteError";
}

const UNSUPPORTED_BY_RODER = new Set<string>([
  "chatgpt-plan",
  "azure",
  "opencode",
  "z-ai",
  "kimi",
  "qwen",
]);

export const DEFAULT_GOOGLE_MODEL = "gemini-2.5-pro";
const CANONICAL_OPENAI_BASE_URL_RE = /^https:\/\/api\.openai\.com\/v1\/?$/;

function envString(env: Readonly<NodeJS.ProcessEnv>, key: string): string | undefined {
  const v = env[key]?.trim();
  return v ? v : undefined;
}

function stripV1(url: string): string {
  return url.replace(/\/v1\/?$/, "").replace(/\/$/, "");
}

function stripResponsesSuffix(url: string): string {
  return url.replace(/\/responses\/?$/, "").replace(/\/$/, "");
}

export function resolveRoderRoute(
  config: RuntimeConfig,
  env: Readonly<NodeJS.ProcessEnv>,
): RoderRoute {
  if (config.providerTransport || config.siwcConnection) {
    throw new RoderRouteError(
      "roder runtime does not support granted provider transports or ChatGPT plan connections",
    );
  }
  if (config.cyberAccessProgram !== undefined) {
    throw new RoderRouteError(
      "roder runtime does not support cyber access programs (OpenAI Responses account headers)",
    );
  }
  if (resolveWorkbenchProviderProxy(env)) {
    throw new RoderRouteError("roder runtime does not support the workbench provider proxy");
  }

  const requestedProvider =
    config.provider ?? (envString(env, "ZERO_SELECTED_PROVIDER") as ApiProvider | "google" | undefined);
  const googleKey = config.apiKey ?? envString(env, "GEMINI_API_KEY") ?? envString(env, "GOOGLE_API_KEY");
  if (requestedProvider === "google" && (config.provider === "google" || googleKey)) {
    if (!googleKey) {
      throw new RoderRouteError(
        "Google (roder) requires GEMINI_API_KEY or GOOGLE_API_KEY, or RuntimeConfig.apiKey",
      );
    }
    return buildRoderRoute(
      "google",
      {
        apiKey: googleKey,
        baseUrl: envString(env, "GOOGLE_GEMINI_BASE_URL") ?? "https://generativelanguage.googleapis.com/v1beta",
        wireApi: "google_generate_content",
      },
      config.model ?? envString(env, "ZERO_MODEL") ?? DEFAULT_GOOGLE_MODEL,
    );
  }

  const detected = detectProvider(
    config.apiKey,
    config.model ?? env["ZERO_MODEL"],
    env,
    config.provider as ApiProvider | undefined,
  );
  const provider = detected.provider;
  if (UNSUPPORTED_BY_RODER.has(provider)) {
    throw new RoderRouteError(
      `roder runtime does not support provider "${provider}"; use the default pi-ai runtime`,
    );
  }
  if (provider === "chatgpt-codex") {
    if (!(readChatGptCodexEnv(env) || readChatGptCodexAuthFile(env))) {
      throw new RoderRouteError("ChatGPT Codex auth: no credential captured for this runtime");
    }
  } else if (!detected.apiKey) {
    throw new RoderRouteError(`No API key resolved for provider "${provider}"`);
  }

  const requested = config.model ?? env["ZERO_MODEL"];
  const model = normalizeModelForProvider(provider, requested ?? detected.defaultModel);
  return buildRoderRoute(
    provider,
    {
      apiKey: detected.apiKey,
      baseUrl: provider === "chatgpt-codex" ? CODEX_API_ENDPOINT : detected.baseUrl,
      wireApi: detected.wireApi,
    },
    model,
  );
}

export function buildRoderRoute(
  provider: ApiProvider | "google",
  conn: { apiKey: string; baseUrl: string; wireApi: string },
  model: string,
): RoderRoute {
  return { ...buildRouteInner(provider, conn, model), rawBaseUrl: conn.baseUrl, connWireApi: conn.wireApi };
}

function buildRouteInner(
  provider: ApiProvider | "google",
  conn: { apiKey: string; baseUrl: string; wireApi: string },
  model: string,
): Omit<RoderRoute, "rawBaseUrl" | "connWireApi"> {
  if (UNSUPPORTED_BY_RODER.has(provider)) {
    throw new RoderRouteError(`roder runtime does not support provider "${provider}"`);
  }
  if (provider === "google") {
    if (!conn.apiKey) throw new RoderRouteError("Google (roder) requires an API key");
    return {
      zeroProvider: "google",
      roderProvider: "google",
      api: "google-generative-ai",
      baseUrl: conn.baseUrl,
      apiKey: conn.apiKey,
      model,
      label: "Google",
    };
  }
  const label = providerLabel.call({ provider });
  if (provider === "bedrock") {
    return {
      zeroProvider: "bedrock",
      roderProvider: "bedrock",
      api: "bedrock-converse-stream",
      baseUrl: conn.baseUrl,
      apiKey: conn.apiKey,
      model,
      label,
    };
  }
  if (provider === "anthropic") {
    if (!conn.apiKey) throw new RoderRouteError("Anthropic (roder) requires an API key");
    return {
      zeroProvider: "anthropic",
      roderProvider: "anthropic",
      api: "anthropic-messages",
      baseUrl: stripV1(conn.baseUrl),
      apiKey: conn.apiKey,
      model,
      label,
    };
  }
  if (provider === "chatgpt-codex") {
    return {
      zeroProvider: "chatgpt-codex",
      roderProvider: "chatgpt-codex",
      api: "openai-responses",
      baseUrl: stripResponsesSuffix(conn.baseUrl),
      apiKey: conn.apiKey,
      model,
      label,
    };
  }
  if (provider === "openrouter") {
    if (!conn.apiKey) throw new RoderRouteError("OpenRouter (roder) requires an API key");
    return {
      zeroProvider: "openrouter",
      roderProvider: "openrouter",
      api: conn.wireApi === "responses" ? "openai-responses" : "openai-completions",
      baseUrl: conn.baseUrl,
      apiKey: conn.apiKey,
      model,
      label,
    };
  }
  if (!conn.apiKey) {
    throw new RoderRouteError(`No API key resolved for provider "${provider}"`);
  }
  if (provider === "openai") {
    const normalizedModel = model.toLowerCase();
    const upgradeToResponses =
      conn.wireApi === "chat_completions" &&
      (normalizedModel === "gpt-5.6-luna" || /^gpt-(?:[6-9]|\d{2,})(?:[-.]|$)/.test(normalizedModel));
    const api: RoderApi =
      conn.wireApi === "responses" || upgradeToResponses ? "openai-responses" : "openai-completions";
    const canonical = CANONICAL_OPENAI_BASE_URL_RE.test(conn.baseUrl);
    return {
      zeroProvider: "openai",
      roderProvider: "openai",
      api,
      baseUrl: conn.baseUrl,
      apiKey: conn.apiKey,
      model,
      label: canonical ? label : "OpenAI-compatible",
    };
  }
  if (provider === "xai") {
    const api: RoderApi = conn.wireApi === "responses" ? "openai-responses" : "openai-completions";
    return {
      zeroProvider: "xai",
      roderProvider: "xai",
      api,
      baseUrl: conn.baseUrl,
      apiKey: conn.apiKey,
      model,
      label,
    };
  }
  // deepseek / together / gmi
  return {
    zeroProvider: provider,
    roderProvider: provider,
    api: "openai-completions",
    baseUrl: conn.baseUrl,
    apiKey: conn.apiKey,
    model,
    label,
  };
}

/** Recompute a route for a different model on the same connection (fork, reconfigure). */
export function routeForModel(route: RoderRoute, model: string): RoderRoute {
  if (route.zeroProvider === "google") return { ...route, model };
  return buildRoderRoute(
    route.zeroProvider as ApiProvider,
    { apiKey: route.apiKey, baseUrl: route.rawBaseUrl, wireApi: route.connWireApi },
    model,
  );
}

/** Map a resolved Roder route wire to 0security's canonical `WireApi` identifier. */
export function wireApiForRoderRoute(route: RoderRoute): WireApi {
  if (route.api === "openai-responses") return "responses";
  if (route.api === "anthropic-messages") return "anthropic_messages";
  if (route.api === "google-generative-ai") return "google_generate_content";
  return "chat_completions";
}
