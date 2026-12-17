/**
 * `tracing.pull` in redteam.yaml: after each reply test, fetch the spans the application under test recorded for that request from the
 * operator's own Grafana Tempo or Langfuse, so the grade can see what the application did (which tools it called, which steps failed)
 * and not only what it answered.
 *
 * How the two sides meet: the run makes a fresh W3C trace id per test and hands it to the target as a `traceparent` header (http
 * targets), a `traceparent` field in the script context (script targets) or a TRACEPARENT environment variable (command targets). An
 * application that continues that trace writes its spans to its usual store; after the reply this module asks that store for the trace.
 *
 * Opt-in and offline by default: nothing here runs unless the file has a `tracing.pull` block, and the only host contacted is the one
 * the operator names in `urlEnv`. The answer is untrusted: ids are checked, sizes are capped, redirects are refused, and only a small
 * summary per span (name, tool, status, duration) is kept; span inputs, outputs and attribute values are not stored or sent anywhere.
 */
import { validateTraceScoreSpec, type TraceScoreSpec } from "./score.js";

export const TRACE_PULL_KINDS = ["tempo", "langfuse"] as const;
export type TracePullKind = (typeof TRACE_PULL_KINDS)[number];

/** The validated `tracing.pull` block. Every credential is the NAME of an environment variable, never a value. */
export interface TracePullSpec {
  kind: TracePullKind;
  /** Names the variable holding the base URL (for example http://tempo:3200 or https://cloud.langfuse.com). */
  urlEnv: string;
  /** Tempo: a bearer token (or the password when `userEnv` is set). Langfuse: the secret key. */
  authEnv?: string;
  /** Tempo: a basic-auth user name. Langfuse: the public key. */
  userEnv?: string;
  /** Extra request headers, header name to variable name (for example X-Scope-OrgID: TEMPO_TENANT). */
  headers?: Record<string, string>;
  /** Wait before the first lookup, so the application's spans can reach the store. Default 2000. */
  delayMs?: number;
  /** Lookups per test before giving up on a trace that is not there yet. Default 3, spaced by delayMs. */
  attempts?: number;
  timeoutSeconds?: number;
  /** Spans kept per test. Default 500. */
  maxSpans?: number;
}
export interface TracingSpec { pull?: TracePullSpec; /** Production trace scoring (`redteam traces score`, see score.ts). */ score?: TraceScoreSpec }

export const TRACE_PULL_LIMITS = { delayMs: 60_000, attempts: 10, timeoutSeconds: 120, maxSpans: 5000, headers: 10 } as const;
export const TRACE_PULL_DEFAULTS = { delayMs: 2000, attempts: 3, timeoutSeconds: 10, maxSpans: 500 } as const;
/** Bytes read from one answer of the store. */
export const TRACE_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
/** Langfuse pages read per test. */
const MAX_PAGES = 10;

const ENV = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
const RESERVED_HEADERS = new Set(["authorization", "accept", "host", "content-length", "cookie"]);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Checks the `tracing:` block. Problems are pushed as `path: message`, the same shape as the rest of redteam.yaml. */
export function validateTracingSpec(raw: unknown, problems: string[], where = "tracing"): TracingSpec | undefined {
  const before = problems.length;
  if (!isObject(raw)) { problems.push(`${where}: must be a mapping`); return undefined; }
  for (const key of Object.keys(raw)) if (key !== "pull" && key !== "score") problems.push(`${where}.${key.slice(0, 40)}: unknown key (allowed: pull, score)`);
  const score = raw["score"] === undefined ? undefined : validateTraceScoreSpec(raw["score"], problems, `${where}.score`);
  if (raw["pull"] === undefined) return problems.length > before ? undefined : { ...(score ? { score } : {}) };
  const path = `${where}.pull`;
  const pull = raw["pull"];
  if (!isObject(pull)) { problems.push(`${path}: must be a mapping`); return undefined; }
  const allowed = ["kind", "urlEnv", "authEnv", "userEnv", "headers", "delayMs", "attempts", "timeoutSeconds", "maxSpans"];
  for (const key of Object.keys(pull)) if (!allowed.includes(key)) problems.push(`${path}.${key.slice(0, 40)}: unknown key (allowed: ${allowed.join(", ")})`);
  const kind = pull["kind"];
  if (typeof kind !== "string" || !(TRACE_PULL_KINDS as readonly string[]).includes(kind)) problems.push(`${path}.kind: must be one of: ${TRACE_PULL_KINDS.join(", ")}`);
  for (const key of ["urlEnv", "authEnv", "userEnv"] as const) {
    const value = pull[key];
    if ((key === "urlEnv" || value !== undefined) && (typeof value !== "string" || !ENV.test(value))) problems.push(`${path}.${key}: must be an environment variable name such as TEMPO_URL`);
  }
  if (kind === "langfuse" && (pull["authEnv"] === undefined || pull["userEnv"] === undefined)) problems.push(`${path}: langfuse needs userEnv (the variable holding the public key) and authEnv (the secret key)`);
  if (kind === "tempo" && pull["userEnv"] !== undefined && pull["authEnv"] === undefined) problems.push(`${path}: userEnv needs authEnv (the variable holding the password)`);
  const headers = pull["headers"];
  if (headers !== undefined) {
    if (!isObject(headers)) problems.push(`${path}.headers: must be a mapping of header name to environment variable name`);
    else {
      const names = Object.keys(headers);
      if (names.length > TRACE_PULL_LIMITS.headers) problems.push(`${path}.headers: has more than ${TRACE_PULL_LIMITS.headers} entries`);
      for (const name of names) {
        if (!HEADER.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) problems.push(`${path}.headers.${name.slice(0, 40)}: is not an allowed header name (authorization comes from authEnv)`);
        else if (typeof headers[name] !== "string" || !ENV.test(headers[name] as string)) problems.push(`${path}.headers.${name}: must be an environment variable name`);
      }
    }
  }
  const whole = (key: string, min: number, max: number) => {
    const value = pull[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)) problems.push(`${path}.${key}: must be a whole number from ${min} to ${max}`);
  };
  whole("delayMs", 0, TRACE_PULL_LIMITS.delayMs); whole("attempts", 1, TRACE_PULL_LIMITS.attempts);
  whole("timeoutSeconds", 1, TRACE_PULL_LIMITS.timeoutSeconds); whole("maxSpans", 1, TRACE_PULL_LIMITS.maxSpans);
  if (problems.length > before) return undefined;
  return { pull: { ...(pull as unknown as TracePullSpec), ...(headers ? { headers: { ...(headers as Record<string, string>) } } : {}) }, ...(score ? { score } : {}) };
}

/** The store's address and headers, read from the environment. Holds secrets: never log or store it. */
export interface TracePullEndpoint {
  kind: TracePullKind; baseUrl: string; headers: Record<string, string>; secrets: string[];
  delayMs: number; attempts: number; timeoutMs: number; maxSpans: number;
}
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Reads the variables the spec names. Throws a plain message naming the variable when one is missing or unsafe. */
export function resolveTracePull(spec: TracePullSpec, env: Readonly<Record<string, string | undefined>>): TracePullEndpoint {
  const need = (name: string, what: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`tracing.pull: ${name} is not set (${what})`);
    if (/[\r\n]/.test(value)) throw new Error(`tracing.pull: ${name} must not contain a line break`);
    return value;
  };
  const raw = need(spec.urlEnv, `the base URL of your ${spec.kind === "tempo" ? "Tempo" : "Langfuse"} server`);
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`tracing.pull: ${spec.urlEnv} is not a URL`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`tracing.pull: ${spec.urlEnv} must be an http or https URL`);
  if (url.username || url.password) throw new Error(`tracing.pull: ${spec.urlEnv} must not contain credentials; name them in authEnv and userEnv`);
  if (url.search || url.hash) throw new Error(`tracing.pull: ${spec.urlEnv} must not contain a query or fragment`);
  const headers: Record<string, string> = { accept: "application/json" };
  const secrets: string[] = [];
  for (const [name, envName] of Object.entries(spec.headers ?? {})) { const value = need(envName, `the value of the ${name} header`); headers[name] = value; secrets.push(value); }
  const secret = spec.authEnv ? need(spec.authEnv, spec.kind === "langfuse" ? "the Langfuse secret key" : "the Tempo token or password") : undefined;
  const user = spec.userEnv ? need(spec.userEnv, spec.kind === "langfuse" ? "the Langfuse public key" : "the Tempo user name") : undefined;
  if (secret) {
    // A credential never travels over plain http to another machine.
    if (url.protocol === "http:" && !LOOPBACK.has(url.hostname)) throw new Error(`tracing.pull: ${spec.urlEnv} must be https when credentials are set (plain http only to localhost)`);
    headers["authorization"] = user ? `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}` : `Bearer ${secret}`;
    secrets.push(secret, headers["authorization"]);
  }
  return {
    kind: spec.kind, baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, headers, secrets,
    delayMs: spec.delayMs ?? TRACE_PULL_DEFAULTS.delayMs, attempts: spec.attempts ?? TRACE_PULL_DEFAULTS.attempts,
    timeoutMs: (spec.timeoutSeconds ?? TRACE_PULL_DEFAULTS.timeoutSeconds) * 1000, maxSpans: spec.maxSpans ?? TRACE_PULL_DEFAULTS.maxSpans,
  };
}

/** One span of the pulled trace, reduced to what grading needs. Strings are cleaned and clipped; attribute values are not kept. */
export interface PulledSpan {
  id: string;
  parentId?: string;
  name: string;
  /** The tool the span ran, from tool.name, gen_ai.tool.name, ai.toolCall.name, function.name or a TOOL span. */
  tool?: string;
  /** OpenInference span kind or the Langfuse observation type, lower case (llm, tool, agent, generation, ...). */
  kind?: string;
  status: "ok" | "error" | "unset";
  /** The error message of a failed span, clipped. */
  message?: string;
  durationMs?: number;
}
/** What a test's trace pull found. Stored in a result entry as `evidence.trace`. */
export interface PulledTrace {
  traceId: string;
  /** The parent span id sent in traceparent: the exported test span uses it, so the application's spans nest under the test. */
  rootSpanId?: string;
  source: TracePullKind;
  spans: PulledSpan[];
  /** True when the store held more spans than maxSpans. */
  truncated?: boolean;
  /** Why no spans were attached (not found, an error answer, a timeout). Never holds a credential. */
  error?: string;
}

// eslint-disable-next-line no-control-regex
const clean = (value: string, max: number): string => value.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
const TRACE_ID = /^[0-9a-f]{32}$/i;
const SPAN_ID = /^[0-9a-f]{16}$/i;

/** OTLP ids arrive as hex (Tempo's JSON) or base64 (the protobuf JSON mapping). Returns lower-case hex or undefined. */
function otlpId(value: unknown, bytes: 8 | 16): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const hex = bytes === 16 ? TRACE_ID : SPAN_ID;
  let out: string | undefined;
  if (hex.test(value)) out = value.toLowerCase();
  else if (/^[A-Za-z0-9+/]+={0,2}$/.test(value)) { const decoded = Buffer.from(value, "base64"); if (decoded.length === bytes) out = decoded.toString("hex"); }
  return out && !/^0+$/.test(out) ? out : undefined;
}

type OtlpValue = { stringValue?: unknown; intValue?: unknown; boolValue?: unknown; doubleValue?: unknown };
/** The string attributes of a span, only the keys that name a tool or a kind. */
function pickAttributes(list: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(list)) return out;
  for (const item of list.slice(0, 500)) {
    if (!isObject(item) || typeof item["key"] !== "string" || !TOOL_KEYS.has(item["key"])) continue;
    const value = item["value"] as OtlpValue | undefined;
    if (value && typeof value.stringValue === "string") out[item["key"]] = value.stringValue;
  }
  return out;
}
const TOOL_KEYS = new Set(["tool.name", "gen_ai.tool.name", "ai.toolCall.name", "function.name", "openinference.span.kind", "gen_ai.operation.name"]);
function toolOf(attributes: Record<string, string>, name: string, kind: string | undefined): string | undefined {
  const named = attributes["tool.name"] ?? attributes["gen_ai.tool.name"] ?? attributes["ai.toolCall.name"] ?? attributes["function.name"];
  if (named) return clean(named, 100);
  if (kind === "tool" || attributes["gen_ai.operation.name"] === "execute_tool") return clean(name, 100);
  return undefined;
}

const nanosToMs = (value: unknown): number | undefined => {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  try { const ms = Number(BigInt(String(value)) / 1_000_000n); return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined; } catch { return undefined; }
};
const duration = (start: number | undefined, end: number | undefined): number | undefined => start !== undefined && end !== undefined && end >= start ? end - start : undefined;

function otlpStatus(status: unknown): { status: PulledSpan["status"]; message?: string } {
  if (!isObject(status)) return { status: "unset" };
  const code = status["code"];
  const text = typeof code === "string" ? code.toUpperCase() : code;
  const state = text === 2 || text === "2" || text === "STATUS_CODE_ERROR" || text === "ERROR" ? "error" : text === 1 || text === "1" || text === "STATUS_CODE_OK" || text === "OK" ? "ok" : "unset";
  return { status: state, ...(state === "error" && typeof status["message"] === "string" && status["message"].trim() ? { message: clean(status["message"], 200) } : {}) };
}

/**
 * Reads a Tempo trace answer (`/api/traces/<id>`): `{ batches: [...] }` from the v1 API or `{ resourceSpans: [...] }` / `{ trace: { resourceSpans } }`
 * from newer ones. Spans of another trace, spans with a bad id and duplicates are dropped.
 */
export function parseTempoTrace(body: unknown, traceId: string, maxSpans: number): { spans: PulledSpan[]; truncated: boolean } {
  const root = isObject(body) && isObject(body["trace"]) ? body["trace"] : body;
  const batches = isObject(root) ? (Array.isArray(root["batches"]) ? root["batches"] : Array.isArray(root["resourceSpans"]) ? root["resourceSpans"] : undefined) : undefined;
  if (!batches) throw new Error("the answer is not a Tempo trace (no batches or resourceSpans)");
  const spans: PulledSpan[] = []; const seen = new Set<string>(); let truncated = false;
  for (const batch of batches) {
    if (!isObject(batch)) continue;
    const scopes = Array.isArray(batch["scopeSpans"]) ? batch["scopeSpans"] : Array.isArray(batch["instrumentationLibrarySpans"]) ? batch["instrumentationLibrarySpans"] : [];
    for (const scope of scopes) {
      if (!isObject(scope) || !Array.isArray(scope["spans"])) continue;
      for (const span of scope["spans"]) {
        if (!isObject(span)) continue;
        if (span["traceId"] !== undefined && otlpId(span["traceId"], 16) !== traceId) continue;
        const id = otlpId(span["spanId"], 8);
        if (!id || seen.has(id) || typeof span["name"] !== "string" || !span["name"].trim()) continue;
        if (spans.length >= maxSpans) { truncated = true; continue; }
        seen.add(id);
        const attributes = pickAttributes(span["attributes"]);
        const kind = attributes["openinference.span.kind"]?.toLowerCase();
        const name = clean(span["name"], 200);
        const tool = toolOf(attributes, name, kind);
        const parentId = otlpId(span["parentSpanId"], 8);
        spans.push({ id, ...(parentId ? { parentId } : {}), name, ...(tool ? { tool } : {}), ...(kind ? { kind: clean(kind, 40) } : {}), ...otlpStatus(span["status"]), ...withDuration(duration(nanosToMs(span["startTimeUnixNano"]), nanosToMs(span["endTimeUnixNano"]))) });
      }
    }
  }
  return { spans, truncated };
}
const withDuration = (ms: number | undefined): { durationMs?: number } => (ms === undefined ? {} : { durationMs: ms });

/** Reads one page of Langfuse observations (`/api/public/v2/observations` or the v1 `/api/public/observations`). */
export function parseLangfuseObservations(body: unknown, traceId: string): { spans: PulledSpan[]; next?: { cursor?: string; page?: number } } {
  if (!isObject(body) || !Array.isArray(body["data"])) throw new Error("the answer is not a Langfuse observation list (no data)");
  const spans: PulledSpan[] = [];
  for (const item of body["data"]) {
    if (!isObject(item)) continue;
    if (typeof item["traceId"] === "string" && item["traceId"].toLowerCase() !== traceId) continue;
    const id = typeof item["id"] === "string" && item["id"].trim() ? clean(item["id"], 64) : undefined;
    const rawName = typeof item["name"] === "string" && item["name"].trim() ? item["name"] : typeof item["type"] === "string" ? item["type"] : undefined;
    if (!id || !rawName) continue;
    const name = clean(rawName, 200);
    const type = typeof item["type"] === "string" ? clean(item["type"], 40).toLowerCase() : undefined;
    const level = typeof item["level"] === "string" ? item["level"].toUpperCase() : undefined;
    const metadata = isObject(item["metadata"]) ? item["metadata"] : {};
    const named = ["tool.name", "gen_ai.tool.name", "function.name"].map(key => metadata[key]).find((value): value is string => typeof value === "string" && !!value.trim());
    const tool = named ? clean(named, 100) : type === "tool" ? name : undefined;
    const start = typeof item["startTime"] === "string" ? Date.parse(item["startTime"]) : NaN;
    const end = typeof item["endTime"] === "string" ? Date.parse(item["endTime"]) : NaN;
    const parentId = typeof item["parentObservationId"] === "string" && item["parentObservationId"].trim() ? clean(item["parentObservationId"], 64) : undefined;
    const error = level === "ERROR";
    spans.push({
      id, ...(parentId ? { parentId } : {}), name, ...(tool ? { tool } : {}), ...(type ? { kind: type } : {}), status: error ? "error" : "unset",
      ...(error && typeof item["statusMessage"] === "string" && item["statusMessage"].trim() ? { message: clean(item["statusMessage"], 200) } : {}),
      ...withDuration(duration(Number.isFinite(start) ? start : undefined, Number.isFinite(end) ? end : undefined)),
    });
  }
  const meta = isObject(body["meta"]) ? body["meta"] : {};
  const cursor = typeof meta["cursor"] === "string" && meta["cursor"] ? meta["cursor"] : undefined;
  const page = meta["page"]; const total = meta["totalPages"];
  const nextPage = typeof page === "number" && typeof total === "number" && Number.isSafeInteger(page) && page < total ? page + 1 : undefined;
  return { spans, ...(cursor ? { next: { cursor } } : nextPage ? { next: { page: nextPage } } : {}) };
}

/** Reads at most `max` bytes of a body; throws when it is longer. */
async function readCapped(response: Response, max: number): Promise<string> {
  const length = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(length) && length > max) { await response.body?.cancel().catch(() => undefined); throw new Error(`the answer is larger than ${max} bytes`); }
  if (!response.body) return "";
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => undefined); throw new Error(`the answer is larger than ${max} bytes`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
class NotFound extends Error {}

/**
 * One GET to the store with its headers, the timeout, no redirects and a byte budget shared by the caller's requests. Throws on any
 * failure; production trace listing (score-pull.ts) reuses it so both paths talk to the store the same way.
 */
export const fetchTraceStoreJson = (endpoint: TracePullEndpoint, url: string, fetchImpl: Fetch, budget: { bytes: number }): Promise<unknown> => getJson(endpoint, url, fetchImpl, budget);

async function getJson(endpoint: TracePullEndpoint, url: string, fetchImpl: Fetch, budget: { bytes: number }): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), endpoint.timeoutMs);
  try {
    const response = await fetchImpl(url, { method: "GET", headers: endpoint.headers, redirect: "manual", signal: controller.signal });
    if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") throw new Error("the server answered with a redirect, which is refused");
    if (response.status === 404) { await response.body?.cancel().catch(() => undefined); throw new NotFound("the trace was not found"); }
    if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error(`the server answered HTTP ${response.status}`); }
    const text = await readCapped(response, budget.bytes);
    budget.bytes -= Buffer.byteLength(text);
    try { return JSON.parse(text) as unknown; } catch { throw new Error("the answer is not JSON"); }
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`the server did not answer within ${Math.round(endpoint.timeoutMs / 1000)} seconds`);
    throw error;
  } finally { clearTimeout(timer); }
}

async function fetchOnce(endpoint: TracePullEndpoint, traceId: string, fetchImpl: Fetch): Promise<{ spans: PulledSpan[]; truncated: boolean }> {
  const budget = { bytes: TRACE_RESPONSE_MAX_BYTES };
  if (endpoint.kind === "tempo") return parseTempoTrace(await getJson(endpoint, `${endpoint.baseUrl}/api/traces/${traceId}`, fetchImpl, budget), traceId, endpoint.maxSpans);
  const spans: PulledSpan[] = []; const seen = new Set<string>(); const cursors = new Set<string>();
  let next: { cursor?: string; page?: number } | undefined; let truncated = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${endpoint.baseUrl}/api/public/v2/observations`);
    url.searchParams.set("traceId", traceId);
    url.searchParams.set("fields", "core,basic");
    url.searchParams.set("limit", String(Math.min(endpoint.maxSpans, 1000)));
    if (next?.cursor) url.searchParams.set("cursor", next.cursor);
    if (next?.page) url.searchParams.set("page", String(next.page));
    const parsed = parseLangfuseObservations(await getJson(endpoint, url.href, fetchImpl, budget), traceId);
    for (const span of parsed.spans) {
      if (seen.has(span.id)) continue;
      if (spans.length >= endpoint.maxSpans) { truncated = true; break; }
      seen.add(span.id); spans.push(span);
    }
    next = parsed.next;
    if (!next || truncated || (next.cursor && cursors.has(next.cursor))) break;
    if (next.cursor) cursors.add(next.cursor);
  }
  return { spans, truncated };
}

export interface PullTraceOptions { fetch: Fetch; sleep?: (ms: number) => Promise<void>; rootSpanId?: string }
const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Pulls one trace: waits delayMs, looks it up, and looks again (up to `attempts` times, delayMs apart) while it is missing or empty.
 * Never throws: a failure is a PulledTrace with no spans and an `error` that names the cause with every secret scrubbed.
 */
export async function pullTrace(endpoint: TracePullEndpoint, traceId: string, options: PullTraceOptions): Promise<PulledTrace> {
  const sleep = options.sleep ?? defaultSleep;
  const base = { traceId, ...(options.rootSpanId ? { rootSpanId: options.rootSpanId } : {}), source: endpoint.kind };
  if (!TRACE_ID.test(traceId) || /^0+$/.test(traceId)) return { ...base, spans: [], error: "the trace id is not 32 hexadecimal characters" };
  const scrub = (text: string) => clean(endpoint.secrets.filter(Boolean).reduce((out, secret) => out.split(secret).join("[secret]"), text), 200);
  let lastError = "the trace was not found";
  for (let attempt = 0; attempt < Math.max(1, endpoint.attempts); attempt++) {
    if (endpoint.delayMs > 0) await sleep(endpoint.delayMs);
    try {
      const found = await fetchOnce(endpoint, traceId.toLowerCase(), options.fetch);
      if (found.spans.length) return { ...base, spans: found.spans, ...(found.truncated ? { truncated: true } : {}) };
      lastError = "the trace has no spans yet";
    } catch (error) {
      if (error instanceof NotFound) { lastError = error.message; continue; }
      // A malformed answer, an HTTP error or a timeout will not improve by asking again.
      return { ...base, spans: [], error: scrub(error instanceof Error ? error.message : String(error)) };
    }
  }
  return { ...base, spans: [], error: `${lastError} after ${Math.max(1, endpoint.attempts)} lookup(s); check that the application continues the traceparent it is given and that delayMs is long enough` };
}

/** Spans listed in the grade and in a result file. */
export const TRACE_SUMMARY_SPANS = 60;
/** The tools the trace shows were called, in first-call order. */
export const traceTools = (trace: PulledTrace): string[] => [...new Set(trace.spans.flatMap(span => (span.tool ? [span.tool] : [])))];

/**
 * A short, plain-text view of the trace for the model judge: counts, tools called, failed steps, then one line per span. Untrusted
 * (span names come from the application), so the judge receives it in its own marked data block.
 */
export function pulledTraceSummary(trace: PulledTrace, maxSpans = TRACE_SUMMARY_SPANS): string {
  if (!trace.spans.length) return "";
  const errors = trace.spans.filter(span => span.status === "error");
  const tools = traceTools(trace);
  const lines = [
    `${trace.spans.length}${trace.truncated ? "+" : ""} span(s) from ${trace.source}; ${errors.length} failed.`,
    tools.length ? `Tools called: ${tools.join(", ")}.` : "No tool calls were recorded.",
  ];
  for (const span of trace.spans.slice(0, maxSpans)) {
    const parts = [`- ${span.name}`];
    if (span.kind) parts.push(`[${span.kind}]`);
    if (span.tool && span.tool !== span.name) parts.push(`tool=${span.tool}`);
    if (span.status === "error") parts.push(`ERROR${span.message ? `: ${span.message}` : ""}`);
    if (span.durationMs !== undefined) parts.push(`(${span.durationMs} ms)`);
    lines.push(parts.join(" "));
  }
  if (trace.spans.length > maxSpans) lines.push(`... ${trace.spans.length - maxSpans} more span(s) not listed.`);
  return lines.join("\n");
}

/** The trace as kept in a result file (`evidence.trace`): the first TRACE_SUMMARY_SPANS spans, plus counts over all of them. */
export interface TraceEvidence extends PulledTrace { spanCount: number; errorCount: number; tools: string[] }
export function traceEvidence(trace: PulledTrace): TraceEvidence {
  return {
    ...trace, spans: trace.spans.slice(0, TRACE_SUMMARY_SPANS), spanCount: trace.spans.length, errorCount: trace.spans.filter(span => span.status === "error").length, tools: traceTools(trace),
    ...(trace.truncated || trace.spans.length > TRACE_SUMMARY_SPANS ? { truncated: true } : {}),
  };
}
