import { VERSION } from "../shared/index.js";
import { CODEX_API_ENDPOINT, CODEX_PROTOCOL_HEADERS, type WireApi } from "./llm-api/provider-config.js";

/**
 * Providers the host broker can serve. Guest processes never receive their
 * real credentials; the host injects auth only on the allowed upstream host.
 * Excluded: `chatgpt-plan` (SIWC transport) and `google` (removed).
 * `bedrock` is bearer-token only here (AWS chain stays on the host SDK path).
 */
export const WORKBENCH_BROKER_PROVIDERS = [
  "chatgpt-codex", "openai", "anthropic", "azure", "deepseek", "openrouter",
  "z-ai", "kimi", "qwen", "xai", "together", "opencode", "bedrock",
] as const;
export type WorkbenchBrokerProvider = (typeof WORKBENCH_BROKER_PROVIDERS)[number];

/** Stand-in the guest may hold; never a real secret. Host replaces it at the model host. */
export const WORKBENCH_CREDENTIAL_PLACEHOLDER = "workbench-brokered";

export function isWorkbenchBrokerProvider(value: unknown): value is WorkbenchBrokerProvider {
  return typeof value === "string" && (WORKBENCH_BROKER_PROVIDERS as readonly string[]).includes(value);
}

/** The guest supplies a request, never an endpoint, headers or credentials. */
export interface WorkbenchProviderRequest { provider: string; model: string; body: string; }
export interface WorkbenchProviderLimits {
  maxRequests: number;
  maxConcurrent: number;
  timeoutMs: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  maxTotalResponseBytes: number;
}
export interface WorkbenchProviderGrant {
  protocol: 1;
  provider: WorkbenchBrokerProvider;
  models: readonly string[];
  limits: Readonly<WorkbenchProviderLimits>;
}
export interface WorkbenchProviderCredentials {
  accessToken: string;
  accountId?: string;
  /** Extra values to redact from upstream streams (never returned to the guest). */
  redact?: readonly string[];
}
export interface WorkbenchProviderBrokerOptions {
  provider: WorkbenchBrokerProvider;
  /** Host-selected exact models; guest requests cannot expand this list. */
  models: readonly string[];
  /** Host-only closure. Never serialize this or its result into admission. */
  resolveCredentials: () => Promise<WorkbenchProviderCredentials>;
  /**
   * Host-resolved upstream base (origin + optional path prefix). Required for
   * every provider except chatgpt-codex, whose endpoint is fixed.
   */
  baseUrl?: string;
  /** Wire family for URL path and body-key allowlist. Defaults per provider. */
  wireApi?: WireApi;
  limits?: Partial<WorkbenchProviderLimits>;
  signal?: AbortSignal;
  /** Dependency injection for qualification; never obtained from a guest. */
  fetchImpl?: typeof fetch;
}
export interface WorkbenchProviderBroker {
  readonly grant: WorkbenchProviderGrant;
  request(request: WorkbenchProviderRequest, signal?: AbortSignal): Promise<Response>;
  close(): Promise<void>;
}
export const DEFAULT_WORKBENCH_PROVIDER_LIMITS: Readonly<WorkbenchProviderLimits> = Object.freeze({
  maxRequests: 256, maxConcurrent: 8, timeoutMs: 120_000,
  maxRequestBytes: 4 * 1024 * 1024, maxResponseBytes: 8 * 1024 * 1024,
  maxTotalResponseBytes: 64 * 1024 * 1024,
});

const RESPONSES_BODY_KEYS = new Set(["model", "input", "instructions", "store", "stream", "reasoning", "include", "tools", "tool_choice", "parallel_tool_calls", "context_management", "max_output_tokens", "temperature", "top_p", "metadata", "text", "access_programs"]);
const CHAT_COMPLETIONS_BODY_KEYS = new Set(["model", "messages", "stream", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "max_tokens", "max_completion_tokens", "response_format", "n", "stop", "presence_penalty", "frequency_penalty", "user", "seed", "logit_bias", "logprobs", "top_logprobs", "stream_options"]);
const ANTHROPIC_BODY_KEYS = new Set(["model", "messages", "system", "stream", "tools", "tool_choice", "temperature", "top_p", "top_k", "max_tokens", "stop_sequences", "metadata", "thinking", "reasoning_effort"]);

type BrokerWire = "responses" | "chat_completions" | "anthropic_messages";

function defaultWire(provider: WorkbenchBrokerProvider): BrokerWire {
  if (provider === "chatgpt-codex" || provider === "deepseek") return "responses";
  if (provider === "anthropic" || provider === "z-ai" || provider === "kimi") return "anthropic_messages";
  return "chat_completions";
}

function normalizeWire(provider: WorkbenchBrokerProvider, wireApi: WireApi | undefined): BrokerWire {
  const wire = wireApi ?? defaultWire(provider);
  if (wire === "google_generate_content") throw new Error("Workbench provider broker does not support Google generateContent");
  if (provider === "chatgpt-codex" && wire !== "responses") throw new Error("chatgpt-codex broker requires the Responses wire");
  if ((provider === "anthropic" || provider === "z-ai" || provider === "kimi") && wire !== "anthropic_messages" && wire !== "chat_completions") {
    // detectProvider historically labels anthropic wire as chat_completions; treat that as Messages.
    return "anthropic_messages";
  }
  if (wire === "anthropic_messages" || wire === "responses" || wire === "chat_completions") return wire;
  throw new Error(`Unsupported workbench broker wire: ${wire}`);
}

function checkedLimits(input: Partial<WorkbenchProviderLimits> = {}): Readonly<WorkbenchProviderLimits> {
  const limits = { ...DEFAULT_WORKBENCH_PROVIDER_LIMITS, ...input };
  for (const [key, ceiling] of Object.entries(DEFAULT_WORKBENCH_PROVIDER_LIMITS)) {
    const value = limits[key as keyof WorkbenchProviderLimits];
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new Error(`Invalid provider broker limit: ${key}`);
  }
  return Object.freeze(limits);
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function assertHttpsUpstream(url: URL, provider: WorkbenchBrokerProvider): void {
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("Provider broker upstream must be a fixed https host URL");
  }
  if (provider === "chatgpt-codex" && (url.origin + url.pathname) !== CODEX_API_ENDPOINT) {
    throw new Error("chatgpt-codex broker endpoint is fixed");
  }
}

function resolveUpstreamUrl(provider: WorkbenchBrokerProvider, baseUrl: string | undefined, model: string, wire: BrokerWire): string {
  if (provider === "chatgpt-codex") return CODEX_API_ENDPOINT;
  if (!baseUrl || typeof baseUrl !== "string") throw new Error("Host provider broker requires a captured upstream base URL");
  let root: URL;
  try { root = new URL(baseUrl); } catch { throw new Error("Invalid host provider upstream URL"); }
  assertHttpsUpstream(root, provider);
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (wire === "anthropic_messages") {
    return provider === "opencode" ? `${trimmed}/messages` : `${trimmed}/v1/messages`;
  }
  if (wire === "responses") return `${trimmed}/responses`;
  if (provider === "bedrock") {
    // ConverseStream path; model id is part of the URL for Bedrock Runtime.
    return `${trimmed}/model/${encodeURIComponent(model)}/converse-stream`;
  }
  return `${trimmed}/chat/completions`;
}

function buildUpstreamHeaders(
  provider: WorkbenchBrokerProvider,
  credentials: WorkbenchProviderCredentials,
  model: string,
  wire: BrokerWire,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "User-Agent": `0/${VERSION}`,
  };
  if (provider === "chatgpt-codex") {
    Object.assign(headers, CODEX_PROTOCOL_HEADERS);
    headers.Authorization = `Bearer ${credentials.accessToken}`;
    headers["x-codex-routing-hint"] = `model=${model}`;
    if (credentials.accountId) headers["ChatGPT-Account-Id"] = credentials.accountId;
    return headers;
  }
  if (wire === "anthropic_messages" || provider === "anthropic" || provider === "z-ai" || provider === "kimi") {
    headers["x-api-key"] = credentials.accessToken;
    headers["anthropic-version"] = "2023-06-01";
    return headers;
  }
  if (provider === "azure") {
    headers["api-key"] = credentials.accessToken;
    // Entra tokens are Bearer; a key-shaped secret stays on api-key.
    if (credentials.accessToken.startsWith("eyJ") || credentials.accountId === "entra") {
      delete headers["api-key"];
      headers.Authorization = `Bearer ${credentials.accessToken}`;
    }
    return headers;
  }
  headers.Authorization = `Bearer ${credentials.accessToken}`;
  if (provider === "openrouter") {
    headers["HTTP-Referer"] = "https://0.security";
    headers["X-Title"] = "0 Security Scanner";
  }
  return headers;
}

function validateBody(body: Record<string, unknown>, request: WorkbenchProviderRequest, wire: BrokerWire): void {
  const keys = wire === "responses" ? RESPONSES_BODY_KEYS
    : wire === "anthropic_messages" ? ANTHROPIC_BODY_KEYS
    : CHAT_COMPLETIONS_BODY_KEYS;
  if (Object.keys(body).some(key => !keys.has(key))) {
    throw new Error("Provider broker permits only allowlisted request fields");
  }
  if (body.model !== request.model) throw new Error("Provider or model is not granted to this workbench");
  if (wire === "responses") {
    if (body.store !== false || body.stream !== true || typeof body.instructions !== "string" || !Array.isArray(body.input)) {
      throw new Error("Provider broker permits only stateless streamed Responses requests");
    }
    if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some(tool => !record(tool) || tool.type !== "function"))) {
      throw new Error("Provider broker refuses hosted tools and external tool destinations");
    }
    for (const item of body.input) {
      if (!record(item) || (item.type !== undefined && !["message", "function_call", "function_call_output", "reasoning", "compaction"].includes(String(item.type)))) {
        throw new Error("Unsupported provider input item");
      }
      if (item.content !== undefined && (!Array.isArray(item.content) || item.content.some(part => !record(part) || !["input_text", "output_text"].includes(String(part.type)) || typeof part.text !== "string"))) {
        throw new Error("Provider broker permits text input only");
      }
    }
    return;
  }
  if (body.stream !== true) throw new Error("Provider broker permits only streamed provider requests");
  if (wire === "anthropic_messages") {
    if (!Array.isArray(body.messages) || typeof body.max_tokens !== "number") {
      throw new Error("Provider broker permits only streamed Anthropic Messages requests");
    }
  } else if (!Array.isArray(body.messages)) {
    throw new Error("Provider broker permits only streamed chat-completions requests");
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw new Error("Provider broker refuses hosted tools and external tool destinations");
    for (const tool of body.tools) {
      if (!record(tool)) throw new Error("Provider broker refuses hosted tools and external tool destinations");
      const type = String(tool.type ?? "function");
      if (type === "mcp" || type === "web_search" || typeof tool.server_url === "string" || typeof tool.url === "string") {
        throw new Error("Provider broker refuses hosted tools and external tool destinations");
      }
    }
  }
}

function validateRequest(request: WorkbenchProviderRequest, grant: WorkbenchProviderGrant, wire: BrokerWire): void {
  if (!record(request) || Object.keys(request).some(key => !["provider", "model", "body"].includes(key)) ||
    request.provider !== grant.provider || !grant.models.includes(request.model) || typeof request.body !== "string") {
    throw new Error("Provider or model is not granted to this workbench");
  }
  if (Buffer.byteLength(request.body) > grant.limits.maxRequestBytes) throw new Error("Provider request exceeds its byte limit");
  let body: unknown;
  try { body = JSON.parse(request.body); } catch { throw new Error("Invalid provider request JSON"); }
  if (!record(body)) throw new Error("Invalid provider request JSON");
  validateBody(body, request, wire);
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("Provider request cancelled or timed out"));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

/** Redact even when an upstream error echoes a token across chunk boundaries. */
class TokenRedactor {
  private tail = "";
  constructor(private readonly secrets: readonly string[]) {}
  push(text: string, final = false): string {
    let combined = this.tail + text;
    for (const secret of this.secrets) {
      if (secret) combined = combined.replaceAll(secret, "[redacted]");
    }
    this.tail = "";
    if (!final) {
      let withhold = 0;
      for (const secret of this.secrets) {
        if (!secret) continue;
        for (let length = Math.min(secret.length - 1, combined.length); length > 0; length--) {
          if (combined.endsWith(secret.slice(0, length))) withhold = Math.max(withhold, length);
        }
      }
      if (withhold > 0) {
        this.tail = combined.slice(-withhold);
        return combined.slice(0, -withhold);
      }
    }
    return combined;
  }
}

function assertCredentialShape(credentials: WorkbenchProviderCredentials): void {
  if (!credentials.accessToken || credentials.accessToken.length > 16384 || /[\r\n\0]/.test(credentials.accessToken) ||
    (credentials.accountId && (credentials.accountId.length > 256 || /[\r\n\0]/.test(credentials.accountId)))) {
    throw new Error("Host provider credentials unavailable");
  }
  if (credentials.accessToken === WORKBENCH_CREDENTIAL_PLACEHOLDER) {
    throw new Error("Host provider credentials unavailable");
  }
  for (const secret of credentials.redact ?? []) {
    if (typeof secret !== "string" || secret.length > 16384 || /[\r\n\0]/.test(secret)) {
      throw new Error("Host provider credentials unavailable");
    }
  }
}

/** No server/listener is opened here: the controller owns authenticated transport. */
export function createWorkbenchProviderBroker(options: WorkbenchProviderBrokerOptions): WorkbenchProviderBroker {
  if (!isWorkbenchBrokerProvider(options.provider)) throw new Error("Unsupported workbench provider; no fallback is permitted");
  if (!Array.isArray(options.models) || !options.models.length || options.models.length > 32 ||
    options.models.some(model => typeof model !== "string" || !/^[A-Za-z0-9._:/-]{1,256}$/.test(model))) throw new Error("Invalid exact provider model grant");
  const wire = normalizeWire(options.provider, options.wireApi);
  // Validate the upstream URL once at grant time so a bad host config fails closed.
  resolveUpstreamUrl(options.provider, options.baseUrl, options.models[0]!, wire);
  const grant: WorkbenchProviderGrant = Object.freeze({ protocol: 1, provider: options.provider,
    models: Object.freeze([...new Set(options.models)]), limits: checkedLimits(options.limits) });
  const lifetime = new AbortController();
  const active = new Set<AbortController>();
  const stopped = () => lifetime.abort();
  options.signal?.addEventListener("abort", stopped, { once: true });
  if (options.signal?.aborted) stopped();
  let requests = 0, totalBytes = 0, closed = false;
  return {
    grant,
    async request(request, callerSignal) {
      if (closed || lifetime.signal.aborted) throw new Error("Provider broker is closed");
      callerSignal?.throwIfAborted();
      validateRequest(request, grant, wire);
      if (requests >= grant.limits.maxRequests || totalBytes >= grant.limits.maxTotalResponseBytes) throw new Error("Provider broker session budget exhausted");
      if (active.size >= grant.limits.maxConcurrent) throw new Error("Provider broker concurrency limit reached");
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, lifetime.signal, ...(callerSignal ? [callerSignal] : [])]);
      const timeout = setTimeout(() => controller.abort(), grant.limits.timeoutMs);
      active.add(controller); requests++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true; clearTimeout(timeout); active.delete(controller);
      };
      try {
        const credentials = await abortable(options.resolveCredentials(), signal);
        assertCredentialShape(credentials);
        signal.throwIfAborted();
        const upstreamUrl = resolveUpstreamUrl(options.provider, options.baseUrl, request.model, wire);
        const upstream = await abortable((options.fetchImpl ?? fetch)(upstreamUrl, {
          method: "POST", redirect: "error", signal, body: request.body,
          headers: buildUpstreamHeaders(options.provider, credentials, request.model, wire),
        }), signal);
        if (!upstream.body) { release(); return new Response(null, { status: upstream.status }); }
        const reader = upstream.body.getReader(), decoder = new TextDecoder(), encoder = new TextEncoder();
        const redactor = new TokenRedactor([credentials.accessToken, ...(credentials.redact ?? []), credentials.accountId].filter((value): value is string => Boolean(value)));
        let bytes = 0;
        let abortListener: (() => void) | undefined;
        const finish = () => { if (abortListener) signal.removeEventListener("abort", abortListener); release(); };
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            abortListener = () => {
              void reader.cancel().catch(() => {});
              finish(); stream.error(new Error("Provider request cancelled or timed out"));
            };
            signal.addEventListener("abort", abortListener, { once: true });
            if (signal.aborted) abortListener();
          },
          async pull(stream) {
            try {
              // A decoder/redactor may withhold a whole chunk. Returning without
              // enqueueing would strand a pending read: the stream cannot request
              // another pull until this demand is satisfied or externally pushed.
              for (;;) {
                signal.throwIfAborted();
                const chunk = await abortable(reader.read(), signal);
                signal.throwIfAborted();
                if (chunk.done) {
                  const tail = redactor.push(decoder.decode(), true);
                  if (tail) stream.enqueue(encoder.encode(tail));
                  finish(); stream.close(); return;
                }
                bytes += chunk.value.byteLength; totalBytes += chunk.value.byteLength;
                if (bytes > grant.limits.maxResponseBytes || totalBytes > grant.limits.maxTotalResponseBytes) {
                  controller.abort(); return;
                }
                const safe = redactor.push(decoder.decode(chunk.value, { stream: true }));
                if (safe) { stream.enqueue(encoder.encode(safe)); return; }
              }
            } catch {
              void reader.cancel().catch(() => {}); finish();
              if (!signal.aborted) stream.error(new Error("Provider response stream failed"));
            }
          },
          async cancel() { controller.abort(); finish(); await reader.cancel().catch(() => {}); },
        });
        return new Response(body, { status: upstream.status,
          headers: { "Content-Type": upstream.headers.get("content-type") ?? "text/event-stream" } });
      } catch {
        const wasAborted = signal.aborted;
        release(); controller.abort();
        // Exception text can contain credentials or host paths; never return it.
        throw new Error(wasAborted ? "Provider request cancelled or timed out" : "Host provider request failed");
      }
    },
    async close() {
      closed = true; lifetime.abort();
      options.signal?.removeEventListener("abort", stopped);
      for (const controller of active) controller.abort();
    },
  };
}
