/**
 * `redteam traces score --pull`: lists the recent traces of the operator's own Tempo or Langfuse (the store `tracing.pull` names) and
 * reads each one into spans for scoring (score.ts). Same safety as pull.ts: the only host contacted is the one in `urlEnv`, requests
 * go through its timeout, redirect refusal and byte cap, and every answer is untrusted data.
 *
 * Tempo: `GET /api/search?start&end&limit` for the trace ids, then `GET /api/traces/<id>`, whose OTLP/JSON body is decoded like a
 * received export (decode.ts), so every attribute the app recorded is available to the span mapping.
 * Langfuse: `GET /api/public/traces?fromTimestamp&limit` (each trace's input and output) and `GET /api/public/observations?traceId`
 * for its steps; both are turned into spans with OpenInference attribute names (input.value, output.value, gen_ai.tool.name), a
 * root span for the trace and a child span per observation.
 */
import { cleanText, decodeOtlpJson, SPAN_LIMITS, type ReceivedSpan, type SpanValue } from "./decode.js";
import { fetchTraceStoreJson, TRACE_RESPONSE_MAX_BYTES, type TracePullEndpoint } from "./pull.js";
import { hexSpanId, hexTraceId } from "./score.js";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export interface ListTracesOptions { fetch: Fetch; now: Date; lookbackMinutes: number; limit: number }
export interface ListedTraces { spans: ReceivedSpan[]; traces: number; errors: string[] }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const MAX_ERRORS = 5;

/** The recent traces of the store as spans. Never throws for one bad trace: its error is listed and the rest are kept. Throws when the listing itself fails. */
export async function listRecentTraces(endpoint: TracePullEndpoint, options: ListTracesOptions): Promise<ListedTraces> {
  const scrub = (text: string) => cleanText(endpoint.secrets.filter(Boolean).reduce((out, secret) => out.split(secret).join("[secret]"), text), 200);
  try {
    return endpoint.kind === "tempo" ? await listTempo(endpoint, options, scrub) : await listLangfuse(endpoint, options, scrub);
  } catch (error) {
    throw new Error(`tracing.pull (${endpoint.kind}): ${scrub(error instanceof Error ? error.message : String(error))}`);
  }
}

async function listTempo(endpoint: TracePullEndpoint, options: ListTracesOptions, scrub: (text: string) => string): Promise<ListedTraces> {
  const end = Math.floor(options.now.getTime() / 1000);
  const url = new URL(`${endpoint.baseUrl}/api/search`);
  url.searchParams.set("start", String(end - options.lookbackMinutes * 60));
  url.searchParams.set("end", String(end));
  url.searchParams.set("limit", String(options.limit));
  const listed = await fetchTraceStoreJson(endpoint, url.href, options.fetch, { bytes: TRACE_RESPONSE_MAX_BYTES });
  if (!isObject(listed) || !Array.isArray(listed["traces"])) throw new Error("the search answer is not a Tempo trace list (no traces)");
  const ids = [...new Set(listed["traces"].flatMap(item => (isObject(item) && typeof item["traceID"] === "string" && /^[0-9a-f]{1,32}$/i.test(item["traceID"]) ? [item["traceID"].toLowerCase().padStart(32, "0")] : [])))].slice(0, options.limit);
  const spans: ReceivedSpan[] = []; const errors: string[] = [];
  for (const id of ids) {
    try {
      const body = await fetchTraceStoreJson(endpoint, `${endpoint.baseUrl}/api/traces/${id}`, options.fetch, { bytes: TRACE_RESPONSE_MAX_BYTES });
      const root = isObject(body) && isObject(body["trace"]) ? body["trace"] : body;
      const resourceSpans = isObject(root) ? (Array.isArray(root["resourceSpans"]) ? root["resourceSpans"] : root["batches"]) : undefined;
      spans.push(...decodeOtlpJson({ resourceSpans }).filter(span => span.traceId === id).slice(0, endpoint.maxSpans));
    } catch (error) { if (errors.length < MAX_ERRORS) errors.push(`trace ${id}: ${scrub(error instanceof Error ? error.message : String(error))}`); }
  }
  return { spans, traces: ids.length, errors };
}

/** Langfuse input/output values are JSON of any shape: kept as text (a JSON string when not a string), clipped like received message attributes. */
const asText = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined ? undefined : cleanText(text, SPAN_LIMITS.message);
};
const isoNanos = (value: unknown): string => { const ms = typeof value === "string" ? Date.parse(value) : NaN; return Number.isFinite(ms) && ms >= 0 ? (BigInt(ms) * 1_000_000n).toString() : "0"; };

async function listLangfuse(endpoint: TracePullEndpoint, options: ListTracesOptions, scrub: (text: string) => string): Promise<ListedTraces> {
  const url = new URL(`${endpoint.baseUrl}/api/public/traces`);
  url.searchParams.set("fromTimestamp", new Date(options.now.getTime() - options.lookbackMinutes * 60_000).toISOString());
  url.searchParams.set("limit", String(Math.min(options.limit, 100)));
  const listed = await fetchTraceStoreJson(endpoint, url.href, options.fetch, { bytes: TRACE_RESPONSE_MAX_BYTES });
  if (!isObject(listed) || !Array.isArray(listed["data"])) throw new Error("the answer is not a Langfuse trace list (no data)");
  const spans: ReceivedSpan[] = []; const errors: string[] = [];
  const items = listed["data"].filter(isObject).filter(item => typeof item["id"] === "string" && item["id"].trim()).slice(0, options.limit);
  for (const item of items) {
    const sourceId = String(item["id"]).slice(0, 128);
    const traceId = hexTraceId(sourceId);
    const rootId = hexSpanId(`trace:${sourceId}`);
    const attributes: Record<string, SpanValue> = { "openinference.span.kind": "CHAIN", "langfuse.trace.id": cleanText(sourceId, 128) };
    const input = asText(item["input"]); const output = asText(item["output"]);
    if (input !== undefined) attributes["input.value"] = input;
    if (output !== undefined) attributes["output.value"] = output;
    const start = isoNanos(item["timestamp"]);
    const latencyMs = typeof item["latency"] === "number" ? Math.round(item["latency"] * 1000) : NaN;
    const latency = Number.isFinite(latencyMs) && latencyMs >= 0 ? BigInt(latencyMs) * 1_000_000n : 0n;
    const name = typeof item["name"] === "string" && item["name"].trim() ? cleanText(item["name"], SPAN_LIMITS.name) : "trace";
    spans.push({ traceId, spanId: rootId, name, kind: 1, startTimeUnixNano: start, endTimeUnixNano: (BigInt(start) + latency).toString(), attributes, status: { code: 0 } });
    try {
      const obsUrl = new URL(`${endpoint.baseUrl}/api/public/observations`);
      obsUrl.searchParams.set("traceId", sourceId);
      obsUrl.searchParams.set("limit", String(Math.min(endpoint.maxSpans, 100)));
      const body = await fetchTraceStoreJson(endpoint, obsUrl.href, options.fetch, { bytes: TRACE_RESPONSE_MAX_BYTES });
      if (!isObject(body) || !Array.isArray(body["data"])) throw new Error("the answer is not a Langfuse observation list (no data)");
      for (const obs of body["data"].filter(isObject).slice(0, endpoint.maxSpans)) {
        if (typeof obs["id"] !== "string" || !obs["id"].trim()) continue;
        const type = typeof obs["type"] === "string" ? obs["type"].toUpperCase() : "SPAN";
        const metadata = isObject(obs["metadata"]) ? obs["metadata"] : {};
        const toolName = ["tool.name", "gen_ai.tool.name", "function.name"].map(key => metadata[key]).find((value): value is string => typeof value === "string" && !!value.trim());
        const obsName = typeof obs["name"] === "string" && obs["name"].trim() ? cleanText(obs["name"], SPAN_LIMITS.name) : type.toLowerCase();
        const a: Record<string, SpanValue> = {};
        const obsInput = asText(obs["input"]); const obsOutput = asText(obs["output"]);
        if (type === "GENERATION") { a["openinference.span.kind"] = "LLM"; if (typeof obs["model"] === "string" && obs["model"].trim()) a["gen_ai.request.model"] = cleanText(obs["model"], 128); }
        if (type === "TOOL" || toolName) { a["openinference.span.kind"] = "TOOL"; a["gen_ai.tool.name"] = cleanText(toolName ?? obsName, 128); if (obsInput !== undefined) a["gen_ai.tool.call.arguments"] = obsInput; if (obsOutput !== undefined) a["gen_ai.tool.call.result"] = obsOutput; }
        else { if (obsInput !== undefined) a["input.value"] = obsInput; if (obsOutput !== undefined) a["output.value"] = obsOutput; }
        if (type === "RETRIEVER" && obsOutput !== undefined) a["retrieval.documents.0.document.content"] = obsOutput;
        const parent = typeof obs["parentObservationId"] === "string" && obs["parentObservationId"].trim() ? hexSpanId(obs["parentObservationId"]) : rootId;
        const error = typeof obs["level"] === "string" && obs["level"].toUpperCase() === "ERROR";
        const message = error && typeof obs["statusMessage"] === "string" && obs["statusMessage"].trim() ? cleanText(obs["statusMessage"], SPAN_LIMITS.value) : undefined;
        spans.push({ traceId, spanId: hexSpanId(obs["id"]), parentSpanId: parent, name: obsName, kind: 1, startTimeUnixNano: isoNanos(obs["startTime"]), endTimeUnixNano: isoNanos(obs["endTime"] ?? obs["startTime"]), attributes: a, status: { code: error ? 2 : 0, ...(message ? { message } : {}) } });
      }
    } catch (error) { if (errors.length < MAX_ERRORS) errors.push(`trace ${cleanText(sourceId, 64)}: ${scrub(error instanceof Error ? error.message : String(error))}`); }
  }
  return { spans, traces: items.length, errors };
}
