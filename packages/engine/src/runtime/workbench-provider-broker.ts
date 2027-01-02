import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { VERSION } from "../shared/index.js";
import { classifyAddress } from "../policy/scoped-target.js";
import { CODEX_API_ENDPOINT, CODEX_PROTOCOL_HEADERS, type WireApi } from "./providers/provider-config.js";

export const WORKBENCH_REQUEST_ID_HEADER = "x-0-workbench-request-id";

export function parseWorkbenchRequestId(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
    ? value : undefined;
}

/**
 * Providers the host broker can serve. Guest processes never receive their
 * real credentials; the host injects auth only on the allowed upstream host.
 * Excluded: `chatgpt-plan` (SIWC transport), `bedrock` (host AWS SDK / chain),
 * and `google` (removed).
 */
export const WORKBENCH_BROKER_PROVIDERS = [
  "chatgpt-codex", "openai", "anthropic", "azure", "deepseek", "openrouter",
  "z-ai", "kimi", "qwen", "xai", "together", "gmi", "aiapi-network", "voight", "opencode",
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
  resolveCredentials: (signal?: AbortSignal) => Promise<WorkbenchProviderCredentials>;
  /**
   * Host-resolved upstream base (origin + optional path prefix). Required for
   * every provider except chatgpt-codex, whose endpoint is fixed.
   */
  baseUrl?: string;
  /** Wire family for URL path and body-key allowlist. Defaults per provider. */
  wireApi?: WireApi;
  /** Allow the qualified Azure JSON wire used by the Pi Chat Completions adapter. */
  azureChatJson?: boolean;
  azureChatSse?: boolean;
  limits?: Partial<WorkbenchProviderLimits>;
  signal?: AbortSignal;
  /**
   * Explicit operator opt-in, from host-side config only, to a gateway on a
   * loopback or private network (for example a local LiteLLM). Off by default.
   * It widens nothing but the address class of the one configured `baseUrl`:
   * plain http is accepted only for such a host (every resolved address must
   * be loopback or private, never public), the connection is pinned to the
   * address that was checked, redirects stay refused, and link-local and
   * cloud-metadata addresses are refused even with this set.
   */
  allowLocalUpstream?: boolean;
  /** Dependency injection for qualification; never obtained from a guest. */
  fetchImpl?: typeof fetch;
  /**
   * Replaces DNS for the resolved-address check. When `fetchImpl` is injected
   * and this is not, only the literal host is checked (no real network exists).
   */
  resolveHost?: (hostname: string) => Promise<string[]>;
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

/** Output-token ceiling the broker forwards; a guest cannot ask for an unbounded generation. */
export const WORKBENCH_MAX_OUTPUT_TOKENS = 131_072;
const MAX_STOP_ENTRIES = 16, MAX_STOP_LENGTH = 256;
const TOKEN_CEILING_KEYS = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;
const SAFE_TOOL_TYPES = new Set(["function", "custom"]);
const CHAT_MESSAGE_KEYS = new Set(["role", "content", "name", "tool_calls", "tool_call_id", "reasoning_content", "reasoning", "refusal"]);
const TEXT_PART_KEYS = new Set(["type", "text", "cache_control"]);
const ANTHROPIC_BLOCK_KEYS: Record<string, Set<string>> = {
  text: TEXT_PART_KEYS,
  tool_use: new Set(["type", "id", "name", "input", "cache_control"]),
  tool_result: new Set(["type", "tool_use_id", "content", "is_error", "cache_control"]),
  thinking: new Set(["type", "thinking", "signature"]),
  redacted_thinking: new Set(["type", "data"]),
};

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

function assertHttpsUpstream(url: URL, provider: WorkbenchBrokerProvider, allowLocal: boolean): void {
  // Plain http carries the key in the clear: only an operator-approved local host may use it (checked per address later).
  const scheme = url.protocol === "https:" || (allowLocal && url.protocol === "http:");
  if (!scheme || url.username || url.password || url.hash) {
    throw new Error("Provider broker upstream must be a fixed https host URL");
  }
  if (provider === "chatgpt-codex" && (url.origin + url.pathname) !== CODEX_API_ENDPOINT) {
    throw new Error("chatgpt-codex broker endpoint is fixed");
  }
}

function checkAddress(address: string, allowLocal: boolean): void {
  const kind = classifyAddress(address);
  if (kind === "blocked" || (kind !== "public" && !allowLocal)) {
    throw new Error("Provider broker upstream must not be a private, loopback, link-local or metadata host");
  }
}

/** Cleartext http is only for a local gateway: a public address over http would expose the key on the internet. */
function requireLocalAddress(address: string): void {
  if (classifyAddress(address) === "public") throw new Error("Provider broker upstream over http must be a loopback or private host");
}

/** Literal-host check, run at grant time. Names are resolved per request by `assertResolvedUpstream`. */
function assertPublicLiteralHost(url: URL, allowLocal: boolean): void {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (isIP(host)) { checkAddress(host, allowLocal); if (url.protocol === "http:") requireLocalAddress(host); return; }
  if (!allowLocal && (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal"))) {
    throw new Error("Provider broker upstream must not be a private, loopback, link-local or metadata host");
  }
}

/** Every resolved address must pass; returns the first one so the connection can be pinned to it. */
async function assertResolvedUpstream(url: URL, allowLocal: boolean, resolve: (hostname: string) => Promise<string[]>): Promise<string> {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (isIP(host)) return host; // already judged at grant time
  const addresses = await resolve(host);
  if (!addresses.length) throw new Error("Provider upstream did not resolve");
  for (const address of addresses) { checkAddress(address, allowLocal); if (url.protocol === "http:") requireLocalAddress(address); }
  return addresses[0]!;
}

/**
 * Default transport: connects to the address that was just validated, never re-resolving the
 * name, while keeping the Host header and TLS server name of the configured host. Redirects are errors.
 */
function pinnedFetch(address: string): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const secure = url.protocol === "https:";
    const httpRequestFor = secure ? httpsRequest : httpRequest;
    const body = typeof init.body === "string" ? Buffer.from(init.body) : undefined;
    const headers = Object.fromEntries(new Headers(init.headers)); delete headers["host"];
    return new Promise<Response>((resolve, reject) => {
      const outgoing = httpRequestFor({
        hostname: address, port: url.port || (secure ? 443 : 80), path: url.pathname + url.search, method: init.method ?? "POST", agent: false, family: isIP(address),
        ...(secure && !isIP(hostname) ? { servername: hostname } : {}),
        headers: { ...headers, host: url.host, ...(body ? { "content-length": String(body.length) } : {}) },
        ...(init.signal ? { signal: init.signal } : {}),
      }, message => {
        const status = message.statusCode ?? 0;
        if (status >= 300 && status < 400) { message.destroy(); reject(new Error("redirect refused")); return; }
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(message.headers)) if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(", ") : value);
        resolve(new Response([101, 204, 205, 304].includes(status) ? null : Readable.toWeb(message) as unknown as ReadableStream, { status, headers: responseHeaders }));
      });
      outgoing.once("error", reject);
      outgoing.end(body);
    });
  }) as typeof fetch;
}

const SUFFIX: Record<BrokerWire, string> = { responses: "/responses", chat_completions: "/chat/completions", anthropic_messages: "/v1/messages" };

function resolveUpstreamUrl(provider: WorkbenchBrokerProvider, baseUrl: string | undefined, wire: BrokerWire, allowLocal = false): URL {
  if (provider === "chatgpt-codex") return new URL(CODEX_API_ENDPOINT);
  if (!baseUrl || typeof baseUrl !== "string") throw new Error("Host provider broker requires a captured upstream base URL");
  let root: URL;
  try { root = new URL(baseUrl); } catch { throw new Error("Invalid host provider upstream URL"); }
  assertHttpsUpstream(root, provider, allowLocal);
  assertPublicLiteralHost(root, allowLocal);
  // Set the path and keep the query (Azure's ?api-version=) separate.
  const suffix = wire === "anthropic_messages" && provider === "opencode" ? "/messages" : SUFFIX[wire];
  root.pathname = root.pathname.replace(/\/+$/, "") + suffix;
  return root;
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

function assertTools(tools: unknown): void {
  const refuse = () => { throw new Error("Provider broker refuses hosted tools and external tool destinations"); };
  if (tools === undefined) return;
  if (!Array.isArray(tools)) refuse();
  for (const tool of tools as unknown[]) {
    if (!record(tool)) return refuse();
    if (tool.type !== undefined && !(typeof tool.type === "string" && SAFE_TOOL_TYPES.has(tool.type))) refuse();
    if (tool.server_url !== undefined || tool.url !== undefined || tool.server_label !== undefined) refuse();
  }
}

function assertTextParts(content: unknown, allowed: Set<string> = TEXT_PART_KEYS): void {
  const refuse = () => { throw new Error("Provider broker permits text content only"); };
  if (typeof content === "string") return;
  if (!Array.isArray(content)) return refuse();
  for (const part of content) {
    if (!record(part) || part.type !== "text" || typeof part.text !== "string" || Object.keys(part).some(key => !allowed.has(key))) refuse();
  }
}

function assertChatMessages(messages: unknown[]): void {
  const refuse = () => { throw new Error("Provider broker permits text content only"); };
  for (const message of messages) {
    if (!record(message) || typeof message.role !== "string" || Object.keys(message).some(key => !CHAT_MESSAGE_KEYS.has(key))) return refuse();
    if (message.content !== undefined && message.content !== null) assertTextParts(message.content);
    if (message.tool_calls !== undefined) {
      if (!Array.isArray(message.tool_calls)) return refuse();
      for (const call of message.tool_calls) {
        if (!record(call) || (call.type !== undefined && call.type !== "function") || !record(call.function) || typeof call.function.name !== "string" ||
          (call.function.arguments !== undefined && typeof call.function.arguments !== "string") ||
          Object.keys(call).some(key => !["id", "type", "index", "function"].includes(key))) return refuse();
      }
    }
  }
}

function assertAnthropicMessages(messages: unknown[], system: unknown): void {
  const refuse = () => { throw new Error("Provider broker permits text content only"); };
  if (system !== undefined) assertTextParts(system);
  for (const message of messages) {
    if (!record(message) || typeof message.role !== "string" || Object.keys(message).some(key => key !== "role" && key !== "content")) return refuse();
    if (typeof message.content === "string") continue;
    if (!Array.isArray(message.content)) return refuse();
    for (const block of message.content) {
      const allowed = record(block) && typeof block.type === "string" ? ANTHROPIC_BLOCK_KEYS[block.type] : undefined;
      if (!record(block) || !allowed || Object.keys(block).some(key => !allowed.has(key))) return refuse();
      if (block.type === "text" && typeof block.text !== "string") return refuse();
      if (block.type === "tool_result" && block.content !== undefined) assertTextParts(block.content);
    }
  }
}

function assertCeilings(body: Record<string, unknown>): void {
  for (const key of TOKEN_CEILING_KEYS) {
    const value = body[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > WORKBENCH_MAX_OUTPUT_TOKENS)) {
      throw new Error(`Provider broker caps ${key} at ${WORKBENCH_MAX_OUTPUT_TOKENS}`);
    }
  }
  if (body.n !== undefined && body.n !== 1) throw new Error("Provider broker permits n=1 only");
  if (body.logit_bias !== undefined) throw new Error("Provider broker refuses logit_bias");
  for (const key of ["stop", "stop_sequences"]) {
    const stop = body[key];
    if (stop === undefined || stop === null) continue;
    const list = Array.isArray(stop) ? stop : [stop];
    if (list.length > MAX_STOP_ENTRIES || list.some(entry => typeof entry !== "string" || entry.length > MAX_STOP_LENGTH)) {
      throw new Error("Provider broker bounds stop sequences");
    }
  }
}

function validateBody(body: Record<string, unknown>, request: WorkbenchProviderRequest, wire: BrokerWire, azureChatJson: boolean, azureChatSse: boolean): void {
  const keys = wire === "responses" ? RESPONSES_BODY_KEYS
    : wire === "anthropic_messages" ? ANTHROPIC_BODY_KEYS
    : CHAT_COMPLETIONS_BODY_KEYS;
  if (Object.keys(body).some(key => !keys.has(key))) {
    throw new Error("Provider broker permits only allowlisted request fields");
  }
  if (body.model !== request.model) throw new Error("Provider or model is not granted to this workbench");
  assertCeilings(body);
  assertTools(body.tools);
  if (wire === "responses") {
    if (body.store !== false || body.stream !== true || typeof body.instructions !== "string" || !Array.isArray(body.input)) {
      throw new Error("Provider broker permits only stateless streamed Responses requests");
    }
    for (const item of body.input) {
      if (!record(item) || (item.type !== undefined && !["message", "function_call", "function_call_output", "reasoning", "compaction"].includes(String(item.type)))) {
        throw new Error("Unsupported provider input item");
      }
      if (item.content !== undefined && (!Array.isArray(item.content) || item.content.some(part => !record(part) || !["input_text", "output_text"].includes(String(part.type)) || typeof part.text !== "string"))) {
        throw new Error("Provider broker permits text input only");
      }
      if (item.output !== undefined && typeof item.output !== "string") {
        if (!Array.isArray(item.output) || item.output.some(part => !record(part) || !["input_text", "output_text"].includes(String(part.type)) || typeof part.text !== "string")) {
          throw new Error("Provider broker permits text input only");
        }
      }
    }
    return;
  }
  if (azureChatJson) {
    const validStream = body.stream === true && azureChatSse && record(body.stream_options)
      && Object.keys(body.stream_options).length === 1 && body.stream_options.include_usage === true;
    if ((!validStream && (body.stream !== undefined || body.stream_options !== undefined))
      || body.max_completion_tokens !== undefined || !Array.isArray(body.messages)
      || !Number.isSafeInteger(body.max_tokens) || Number(body.max_tokens) < 1) {
      throw new Error("Provider broker requires bounded Azure Chat Completions JSON");
    }
    assertChatMessages(body.messages);
    return;
  }
  if (body.stream !== true) throw new Error("Provider broker permits only streamed provider requests");
  if (wire === "anthropic_messages") {
    if (!Array.isArray(body.messages) || typeof body.max_tokens !== "number") {
      throw new Error("Provider broker permits only streamed Anthropic Messages requests");
    }
    assertAnthropicMessages(body.messages, body.system);
  } else {
    if (!Array.isArray(body.messages)) throw new Error("Provider broker permits only streamed chat-completions requests");
    assertChatMessages(body.messages);
  }
}

function validateRequest(request: WorkbenchProviderRequest, grant: WorkbenchProviderGrant, wire: BrokerWire, azureChatJson: boolean, azureChatSse: boolean): boolean {
  if (!record(request) || Object.keys(request).some(key => !["provider", "model", "body"].includes(key)) ||
    request.provider !== grant.provider || !grant.models.includes(request.model) || typeof request.body !== "string") {
    throw new Error("Provider or model is not granted to this workbench");
  }
  if (Buffer.byteLength(request.body) > grant.limits.maxRequestBytes) throw new Error("Provider request exceeds its byte limit");
  let body: unknown;
  try { body = JSON.parse(request.body); } catch { throw new Error("Invalid provider request JSON"); }
  if (!record(body)) throw new Error("Invalid provider request JSON");
  validateBody(body, request, wire, azureChatJson, azureChatSse);
  return body.stream === true;
}

async function abortable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("Provider request cancelled or timed out"));
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

/** Spellings of a secret an upstream might echo inside JSON, a URL or base64 text. */
export function secretVariants(secret: string): string[] {
  const out = new Set<string>([secret]);
  if (secret.length < 4) return [...out];
  out.add(JSON.stringify(secret).slice(1, -1));
  for (const encoded of [encodeURIComponent(secret), encodeURI(secret)]) {
    out.add(encoded);
    out.add(encoded.replace(/%[0-9A-F]{2}/g, escape => escape.toLowerCase()));
  }
  const bytes = Buffer.from(secret, "utf8");
  // Base64 of the secret at each of the three byte alignments it can have inside a longer string.
  for (let pad = 0; pad < 3; pad++) {
    const full = Buffer.concat([Buffer.alloc(pad), bytes]).toString("base64");
    const lead = [0, 2, 3][pad]!;
    const core = full.replace(/=+$/, "");
    const trimmed = core.slice(lead, full.endsWith("=") ? -1 : undefined);
    for (const text of pad === 0 ? [full, core, trimmed] : [trimmed]) {
      if (text.length < 8) continue;
      out.add(text);
      out.add(text.replaceAll("+", "-").replaceAll("/", "_"));
    }
  }
  return [...out];
}

/** Redact even when an upstream error echoes a token across chunk boundaries. */
class TokenRedactor {
  private tail = "";
  private readonly secrets: readonly string[];
  constructor(secrets: readonly string[]) {
    // Longest first so a spelling that contains another is replaced whole.
    this.secrets = [...new Set(secrets.flatMap(secretVariants))].sort((a, b) => b.length - a.length);
  }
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
        for (let length = Math.min(secret.length - 1, combined.length); length > withhold; length--) {
          if (combined.endsWith(secret.slice(0, length))) { withhold = length; break; }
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
  const azureChatJson = options.azureChatJson === true;
  if (azureChatJson && (options.provider !== "azure" || wire !== "chat_completions"
    || options.models.length !== 1 || options.models[0]?.toLowerCase() !== "deepseek-v4-pro")) {
    throw new Error("Azure Chat Completions JSON requires the qualified deployment");
  }
  // Validate the upstream URL once at grant time so a bad host config fails closed.
  const allowLocal = options.allowLocalUpstream === true;
  const upstream = resolveUpstreamUrl(options.provider, options.baseUrl, wire, allowLocal);
  const azureChatSse = options.azureChatSse === true;
  if (azureChatSse && (!azureChatJson || upstream.protocol !== "https:" || !upstream.hostname.endsWith(".cognitiveservices.azure.com"))) {
    throw new Error("Azure Chat Completions SSE requires the qualified Cognitive Services deployment");
  }
  const resolveHost = options.resolveHost ?? (options.fetchImpl ? undefined
    : async (hostname: string) => (await dnsLookup(hostname, { all: true })).map(entry => entry.address));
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
      const streaming = validateRequest(request, grant, wire, azureChatJson, azureChatSse);
      if (requests >= grant.limits.maxRequests || totalBytes >= grant.limits.maxTotalResponseBytes) throw new Error("Provider broker session budget exhausted");
      if (active.size >= grant.limits.maxConcurrent) throw new Error("Provider broker concurrency limit reached");
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, lifetime.signal, ...(callerSignal ? [callerSignal] : [])]);
      const timeout = setTimeout(() => controller.abort(), grant.limits.timeoutMs);
      active.add(controller); requests++;
      const requestId = randomUUID();
      let released = false;
      const release = () => {
        if (released) return;
        released = true; clearTimeout(timeout); active.delete(controller);
      };
      try {
        // Judge the destination before any credential is resolved.
        const upstreamUrl = resolveUpstreamUrl(options.provider, options.baseUrl, wire, allowLocal);
        let pinned: string | undefined;
        if (options.provider !== "chatgpt-codex" && resolveHost) pinned = await abortable(() => assertResolvedUpstream(upstreamUrl, allowLocal, resolveHost), signal);
        const credentials = await abortable(() => options.resolveCredentials(signal), signal);
        assertCredentialShape(credentials);
        signal.throwIfAborted();
        const upstream = await abortable(() => (options.fetchImpl ?? (pinned ? pinnedFetch(pinned) : fetch))(upstreamUrl.href, {
          method: "POST", redirect: "error", signal, body: request.body,
          headers: { ...buildUpstreamHeaders(options.provider, credentials, request.model, wire), ...(azureChatJson && !streaming ? { Accept: "application/json" } : {}) },
        }), signal);
        if (!upstream.body) { release(); return new Response(null, { status: upstream.status, headers: { [WORKBENCH_REQUEST_ID_HEADER]: requestId } }); }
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
                const chunk = await abortable(() => reader.read(), signal);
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
        // The upstream chooses this header; run it through the same redactor as the body.
        const contentType = new TokenRedactor([credentials.accessToken, ...(credentials.redact ?? []), credentials.accountId].filter((value): value is string => Boolean(value)))
          .push(upstream.headers.get("content-type") ?? "text/event-stream", true);
        return new Response(body, { status: upstream.status, headers: { "Content-Type": contentType, [WORKBENCH_REQUEST_ID_HEADER]: requestId } });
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
