/**
 * Production trace scoring (`redteam traces score`): grades the live traffic an application already handles, read from its own
 * OpenTelemetry spans, with the same catalog assertions as `redteam evals`.
 *
 * Steps, each a pure function here so it can be tested without a network:
 *   1. `groupTraces` files decoded spans (decode.ts) by trace id.
 *   2. `toScorable` reads one trace into a record: the user input, the reply, any retrieved context, the tool calls and the spans.
 *      Attribute names follow the OpenTelemetry GenAI conventions (gen_ai.input.messages, gen_ai.output.messages, the older
 *      gen_ai.prompt / gen_ai.completion and their indexed forms), OpenInference (input.value, output.value, llm.input_messages.N,
 *      retrieval.documents.N) and a few common SDK names; `fields` in the config adds the app's own attribute names first.
 *   3. `selectTraces` applies the filter, a deterministic sampling rate (by trace id, so the same trace is always in or out) and
 *      the cap on traces per run.
 *   4. `redactTrace` masks credential-looking values in every string before anything is graded, so a model judge never sees them.
 *   5. `planTraceScoring` turns the records into an evals matrix (one case per trace, one prompt `{{input}}`, one recorded target
 *      per service) through recorded.ts, the same path as `redteam evals --model-outputs`: no target is called, and the runner and
 *      the graders are the ones every eval uses. The judge budget (`createJudgeBudget`) makes model-graded checks inconclusive, never
 *      passed, once the run has spent its judge calls.
 *   6. `productionResults` adds what the console needs (the trace list with a capped copy of the spans) to the eval results, and
 *      marks them with `source: production-traces`; the CLI stores the run with the tag `source=production-traces`.
 *
 * Nothing here opens a socket or reads a file. Span content is untrusted: decode.ts already cleaned and clipped every string.
 */
import { readAutomaticRule, readComponent, type AutomaticRule, type ComponentSelector } from "./score-policy.js";
import { readSessionSpec, type SessionSpec } from "./session.js";
import { createHash } from "node:crypto";
import { wasClipped, type ReceivedSpan, type SpanValue } from "./decode.js";
import { isLlmSpan, isToolSpan, spansToCalls } from "./calls.js";
import { globMatches, isErrorSpan, matchingSpans, type EvalSpan } from "../prompt-eval/assertions/spans.js";
import { validateAssertion } from "../prompt-eval/assertions/validate.js";
import type { EvalAssertion } from "../prompt-eval/assertions/types.js";
import type { EvalJudge, EvalJudgeFor } from "../prompt-eval/assertions.js";
import { planRecorded, type RecordedPlan } from "../prompt-eval/recorded.js";
import type { EvalCase, EvalsConfig } from "../prompt-eval/schema.js";
import type { EvalResults } from "../prompt-eval/report.js";
import type { ModelToolCall } from "../runner/tool-calls.js";
import type { OtlpAttribute, OtlpSpan, OtlpTraces } from "../report/otlp.js";
import { defaultRedact } from "../history/store.js";
import { isLoopbackHost } from "../web/page.js";

/** The `source` of a production trace run's results, and the value of its `source` tag in the run history. */
export const TRACE_SCORE_SOURCE = "production-traces";
export const TRACE_SCORE_TAG = { source: TRACE_SCORE_SOURCE } as const;
/** The one prompt id of the matrix: the trace's input. */
export const TRACE_PROMPT_ID = "trace";
/** The target name of traces whose resource names no service. */
export const TRACE_DEFAULT_TARGET = "production";

export const TRACE_SCORE_LIMITS = { maxTraces: 1000, maxJudgeCalls: 10_000, fieldNames: 10, services: 20, attributes: 10, receiveSeconds: 86_400, lookbackMinutes: 10_080, port: 65_535, text: 8000, storedSpans: 60, storedAttributes: 24, storedValue: 500, storedBytes: 3 * 1024 * 1024 } as const;
export const TRACE_SCORE_DEFAULTS = { sampleRate: 1, maxTraces: 50, maxJudgeCalls: 200, receiveSeconds: 60, lookbackMinutes: 60, minPass: 1 } as const;

export interface TraceScoreFilter {
  /** Keep traces of these services (resource service.name) only. */
  services?: string[];
  /** Keep traces with at least one span whose name matches this glob (`*` and `?`). */
  spanName?: string;
  /** Keep traces with at least one span that has every one of these attribute values. */
  attributes?: Record<string, string | number | boolean>;
  /** `error`: only traces with a failed span; `ok`: only traces without one. Default any. */
  status?: "any" | "error" | "ok";
}
/** Extra attribute names to read the input, reply and context from, tried before the built-in names. */
export interface TraceScoreFields { input?: string[]; output?: string[]; context?: string[] }
/** The validated `tracing.score` block. */
export interface TraceScoreSpec {
  component?: ComponentSelector;
  session?: SessionSpec;
  automatic?: AutomaticRule;
  assert: EvalAssertion[];
  /** Share of the weighted assertion score a trace needs to pass (as a case `threshold`); absent: every counted assertion must pass. */
  threshold?: number;
  /** Pass rate a service needs for exit code 0. Default 1. */
  minPass?: number;
  sampleRate?: number;
  maxTraces?: number;
  maxJudgeCalls?: number;
  filter?: TraceScoreFilter;
  fields?: TraceScoreFields;
  /** `--receive`: the local OTLP/HTTP receiver. `host` must be a loopback address. */
  receive?: { port?: number; host?: string; seconds?: number };
  /** `--pull`: how far back to list traces in the store `tracing.pull` names. */
  pull?: { lookbackMinutes?: number };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const ATTRIBUTE_NAME = /^[A-Za-z0-9_.:/-]{1,128}$/;

/** Checks the `tracing.score` block. Problems are pushed as `path: message`. */
export function validateTraceScoreSpec(raw: unknown, problems: string[], where = "tracing.score"): TraceScoreSpec | undefined {
  const before = problems.length;
  if (!isObject(raw)) { problems.push(`${where}: must be a mapping`); return undefined; }
  const allowed = ["component", "session", "automatic", "assert", "threshold", "minPass", "sampleRate", "maxTraces", "maxJudgeCalls", "filter", "fields", "receive", "pull"];
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) problems.push(`${where}.${key.slice(0, 40)}: unknown key (allowed: ${allowed.join(", ")})`);
  const assert: EvalAssertion[] = [];
  if (!Array.isArray(raw["assert"]) || !raw["assert"].length) problems.push(`${where}.assert: needs a list of at least one assertion (the same types as evals cases)`);
  else if (raw["assert"].length > 20) problems.push(`${where}.assert: has more than 20 assertions`);
  else raw["assert"].forEach((entry, index) => { const a = validateAssertion(problems, entry, `${where}.assert[${index}]`); if (a) assert.push(a); });
  if (assert.length && assert.every(a => (a as { weight?: number }).weight === 0)) problems.push(`${where}.assert: every assertion has weight 0; at least one must count`);
  const fraction = (key: string, min = 0): number | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > 1) { problems.push(`${where}.${key}: must be a number from ${min} to 1`); return undefined; }
    return value;
  };
  const whole = (obj: Record<string, unknown>, key: string, path: string, min: number, max: number): number | undefined => {
    const value = obj[key];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) { problems.push(`${path}.${key}: must be a whole number from ${min} to ${max}`); return undefined; }
    return value;
  };
  const out: TraceScoreSpec = { assert };
  if (raw["component"] !== undefined && raw["session"] !== undefined) problems.push(where + ": choose either component or session scoring");
  if (raw["component"] !== undefined) {
    const component = readComponent(raw["component"], problems, where + ".component");
    if (component) out.component = component;
  }
  if (raw["session"] !== undefined) {
    const session = readSessionSpec(raw["session"], problems, where + ".session");
    if (session) out.session = session;
  }
  if (raw["automatic"] !== undefined) {
    const automatic = readAutomaticRule(raw["automatic"], problems, where + ".automatic");
    if (automatic) out.automatic = automatic;
  }
  const threshold = fraction("threshold"); if (threshold !== undefined) out.threshold = threshold;
  const minPass = fraction("minPass"); if (minPass !== undefined) out.minPass = minPass;
  const sampleRate = raw["sampleRate"];
  if (sampleRate !== undefined) {
    if (typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || sampleRate <= 0 || sampleRate > 1) problems.push(`${where}.sampleRate: must be a number above 0 and at most 1`);
    else out.sampleRate = sampleRate;
  }
  const maxTraces = whole(raw, "maxTraces", where, 1, TRACE_SCORE_LIMITS.maxTraces); if (maxTraces !== undefined) out.maxTraces = maxTraces;
  const maxJudgeCalls = whole(raw, "maxJudgeCalls", where, 0, TRACE_SCORE_LIMITS.maxJudgeCalls); if (maxJudgeCalls !== undefined) out.maxJudgeCalls = maxJudgeCalls;
  if (raw["filter"] !== undefined) { const filter = readFilter(raw["filter"], problems, `${where}.filter`); if (filter) out.filter = filter; }
  if (raw["fields"] !== undefined) {
    const f = raw["fields"];
    if (!isObject(f)) problems.push(`${where}.fields: must be a mapping of input, output and context to lists of attribute names`);
    else {
      const fields: TraceScoreFields = {};
      for (const key of Object.keys(f)) {
        if (key !== "input" && key !== "output" && key !== "context") { problems.push(`${where}.fields.${key.slice(0, 40)}: unknown key (allowed: input, output, context)`); continue; }
        const names = f[key];
        if (!Array.isArray(names) || !names.length || names.length > TRACE_SCORE_LIMITS.fieldNames || !names.every(name => typeof name === "string" && ATTRIBUTE_NAME.test(name))) problems.push(`${where}.fields.${key}: must be a list of 1 to ${TRACE_SCORE_LIMITS.fieldNames} span attribute names`);
        else fields[key] = [...names as string[]];
      }
      if (Object.keys(fields).length) out.fields = fields;
    }
  }
  if (raw["receive"] !== undefined) {
    const r = raw["receive"];
    if (!isObject(r)) problems.push(`${where}.receive: must be a mapping (port, host, seconds)`);
    else {
      for (const key of Object.keys(r)) if (!["port", "host", "seconds"].includes(key)) problems.push(`${where}.receive.${key.slice(0, 40)}: unknown key (allowed: port, host, seconds)`);
      const receive: NonNullable<TraceScoreSpec["receive"]> = {};
      const port = whole(r, "port", `${where}.receive`, 0, TRACE_SCORE_LIMITS.port); if (port !== undefined) receive.port = port;
      const seconds = whole(r, "seconds", `${where}.receive`, 1, TRACE_SCORE_LIMITS.receiveSeconds); if (seconds !== undefined) receive.seconds = seconds;
      if (r["host"] !== undefined) {
        if (typeof r["host"] !== "string" || !isLoopbackHost(r["host"])) problems.push(`${where}.receive.host: must be a loopback address (127.x, ::1 or localhost)`);
        else receive.host = r["host"];
      }
      out.receive = receive;
    }
  }
  if (raw["pull"] !== undefined) {
    const p = raw["pull"];
    if (!isObject(p)) problems.push(`${where}.pull: must be a mapping (lookbackMinutes)`);
    else {
      for (const key of Object.keys(p)) if (key !== "lookbackMinutes") problems.push(`${where}.pull.${key.slice(0, 40)}: unknown key (allowed: lookbackMinutes); the store itself is named in tracing.pull`);
      const lookback = whole(p, "lookbackMinutes", `${where}.pull`, 1, TRACE_SCORE_LIMITS.lookbackMinutes);
      out.pull = lookback !== undefined ? { lookbackMinutes: lookback } : {};
    }
  }
  return problems.length > before ? undefined : out;
}

function readFilter(raw: unknown, problems: string[], where: string): TraceScoreFilter | undefined {
  if (!isObject(raw)) { problems.push(`${where}: must be a mapping (services, spanName, attributes, status)`); return undefined; }
  const filter: TraceScoreFilter = {};
  for (const key of Object.keys(raw)) if (!["services", "spanName", "attributes", "status"].includes(key)) problems.push(`${where}.${key.slice(0, 40)}: unknown key (allowed: services, spanName, attributes, status)`);
  const services = raw["services"];
  if (services !== undefined) {
    if (!Array.isArray(services) || !services.length || services.length > TRACE_SCORE_LIMITS.services || !services.every(s => typeof s === "string" && s.trim() && s.length <= 128 && !CONTROL.test(s))) problems.push(`${where}.services: must be a list of 1 to ${TRACE_SCORE_LIMITS.services} service names`);
    else filter.services = [...services as string[]];
  }
  const spanName = raw["spanName"];
  if (spanName !== undefined) {
    if (typeof spanName !== "string" || !spanName || spanName.length > 256 || CONTROL.test(spanName)) problems.push(`${where}.spanName: must be a span name or a glob such as "chat *"`);
    else filter.spanName = spanName;
  }
  const attributes = raw["attributes"];
  if (attributes !== undefined) {
    if (!isObject(attributes) || !Object.keys(attributes).length || Object.keys(attributes).length > TRACE_SCORE_LIMITS.attributes) problems.push(`${where}.attributes: must be a mapping of 1 to ${TRACE_SCORE_LIMITS.attributes} attribute names to values`);
    else {
      const out: Record<string, string | number | boolean> = {};
      for (const [key, value] of Object.entries(attributes)) {
        if (!ATTRIBUTE_NAME.test(key)) problems.push(`${where}.attributes.${key.slice(0, 40)}: is not a span attribute name`);
        else if (typeof value !== "string" && typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) problems.push(`${where}.attributes.${key}: must be a string, number or boolean`);
        else out[key] = value;
      }
      filter.attributes = out;
    }
  }
  const status = raw["status"];
  if (status !== undefined) {
    if (status !== "any" && status !== "error" && status !== "ok") problems.push(`${where}.status: must be any, error or ok`);
    else filter.status = status;
  }
  return filter;
}

// --- span mapping -------------------------------------------------------------------------------------------------------------------

/** One trace read for grading. Strings are already cleaned (decode.ts); `redactTrace` masks credentials in them. */
export interface ScorableTrace {
  /** When scoped, only the selected span is retained. Missing or ambiguous evidence skips grading. */
  componentSpanId?: string;
  componentError?: string;
  traceId: string;
  /** The service of the root span (else of the first span), when the resource names one. */
  service?: string;
  /** The root span's name. */
  name: string;
  /** ISO time of the earliest span. */
  startedAt?: string;
  durationMs?: number;
  input?: string;
  output?: string;
  /** True when the reply was clipped (on receipt or to the trace text limit): a check of its content is then inconclusive, never a pass. */
  outputTruncated?: true;
  /** Retrieved documents or other context the app recorded, joined. */
  context?: string;
  model?: string;
  toolCalls: ModelToolCall[];
  spans: ReceivedSpan[];
  errorCount: number;
}

/** Spans by trace id, in arrival order of each trace's first span. */
export function groupTraces(spans: readonly ReceivedSpan[]): Map<string, ReceivedSpan[]> {
  const out = new Map<string, ReceivedSpan[]>();
  for (const span of spans) {
    const list = out.get(span.traceId);
    if (list) list.push(span); else out.set(span.traceId, [span]);
  }
  return out;
}

const INPUT_KEYS = ["gen_ai.input.messages", "gen_ai.prompt", "input.value", "ai.prompt.messages", "ai.prompt", "traceloop.entity.input", "langfuse.observation.input", "langfuse.trace.input"];
const OUTPUT_KEYS = ["gen_ai.output.messages", "gen_ai.completion", "output.value", "ai.response.text", "traceloop.entity.output", "langfuse.observation.output", "langfuse.trace.output"];
const INDEXED_INPUT = [/^gen_ai\.prompt\.(\d+)\.content$/, /^llm\.input_messages\.(\d+)\.message\.content$/];
const INDEXED_OUTPUT = [/^gen_ai\.completion\.(\d+)\.content$/, /^llm\.output_messages\.(\d+)\.message\.content$/];
const CONTEXT_KEYS = [/^retrieval\.documents\.(\d+)\.document\.content$/, /^gen_ai\.retrieval\.documents\.(\d+)\.content$/];

const clipText = (text: string): string => (text.length > TRACE_SCORE_LIMITS.text ? `${text.slice(0, TRACE_SCORE_LIMITS.text)}…` : text);
const nanosOf = (value: string): bigint => { try { return BigInt(value); } catch { return 0n; } };
const msOf = (value: string): number => Number(nanosOf(value) / 1_000_000n);

/** The text of one message's content: a string, or the text parts of a list (`{ type: text, content|text }`). */
function contentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content.map(part => (typeof part === "string" ? part : isObject(part) ? (typeof part["content"] === "string" ? part["content"] : typeof part["text"] === "string" ? part["text"] : undefined) : undefined)).filter((part): part is string => part !== undefined);
    return parts.length ? parts.join("\n") : undefined;
  }
  return undefined;
}

/**
 * Reads the text out of an attribute value: plain text as is; a JSON list of chat messages gives the last message of `role` (else
 * the last one); a JSON object gives its messages, or its first text field (content, text, input, output, query, question, answer).
 */
export function messageText(value: SpanValue, role: "user" | "assistant"): string | undefined {
  if (typeof value !== "string") return String(value);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return value;
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { return value; }
  const fromMessages = (list: unknown[]): string | undefined => {
    const messages = list.filter(isObject);
    const pick = [...messages].reverse().find(m => m["role"] === role) ?? messages[messages.length - 1];
    return pick ? contentText(pick["content"] ?? pick["parts"]) ?? (typeof pick["text"] === "string" ? pick["text"] : undefined) : list.every(item => typeof item === "string") ? (list as string[]).join("\n") : undefined;
  };
  if (Array.isArray(parsed)) return fromMessages(parsed) ?? value;
  if (isObject(parsed)) {
    if (Array.isArray(parsed["messages"])) return fromMessages(parsed["messages"]) ?? value;
    if (Array.isArray(parsed["choices"])) { const choice = parsed["choices"].find(isObject); const message = choice && isObject(choice["message"]) ? choice["message"] : undefined; const text = message ? contentText(message["content"]) : undefined; if (text) return text; }
    for (const key of ["content", "text", "input", "output", "query", "question", "answer", "completion", "prompt"]) { const text = contentText(parsed[key]); if (text) return text; }
  }
  return value;
}

/** The text of a span for one side: the named keys first, then the indexed message forms (last of `role`, else the last). `clipped` when the attribute it came from was. */
function spanText(span: ReceivedSpan, keys: readonly string[], indexed: readonly RegExp[], role: "user" | "assistant"): { text: string; clipped: boolean } | undefined {
  for (const key of keys) {
    const value = span.attributes[key];
    if (value === undefined) continue;
    const text = messageText(value, role);
    if (text?.trim()) return { text, clipped: wasClipped(key, value) };
  }
  for (const pattern of indexed) {
    const found: { index: number; text: string; role?: string; clipped: boolean }[] = [];
    for (const [key, value] of Object.entries(span.attributes)) {
      const match = pattern.exec(key);
      if (!match || typeof value !== "string" || !value.trim()) continue;
      const index = Number(match[1]);
      const roleValue = span.attributes[key.replace(/content$/, "role")];
      found.push({ index, text: value, clipped: wasClipped(key, value), ...(typeof roleValue === "string" ? { role: roleValue } : {}) });
    }
    if (!found.length) continue;
    found.sort((a, b) => a.index - b.index);
    const pick = ([...found].reverse().find(item => item.role === role) ?? found[found.length - 1])!;
    return { text: pick.text, clipped: pick.clipped };
  }
  return undefined;
}

const byStart = (a: ReceivedSpan, b: ReceivedSpan): number => { const x = nanosOf(a.startTimeUnixNano), y = nanosOf(b.startTimeUnixNano); return x < y ? -1 : x > y ? 1 : 0; };
const byEnd = (a: ReceivedSpan, b: ReceivedSpan): number => { const x = nanosOf(a.endTimeUnixNano), y = nanosOf(b.endTimeUnixNano); return x < y ? -1 : x > y ? 1 : 0; };

/** The span as the span checks read it. */
export function toEvalSpan(span: ReceivedSpan): EvalSpan {
  const start = nanosOf(span.startTimeUnixNano), end = nanosOf(span.endTimeUnixNano);
  return {
    name: span.name, ...(start > 0n ? { startMs: msOf(span.startTimeUnixNano) } : {}), ...(end > 0n ? { endMs: msOf(span.endTimeUnixNano) } : {}),
    status: span.status.code === 2 ? "error" : span.status.code === 1 ? "ok" : "unset", ...(span.status.message ? { statusMessage: span.status.message } : {}),
    attributes: span.attributes,
  };
}

/**
 * Reads one trace. The input is taken from the root span when it records one, else from the earliest span that does; the reply from
 * the root span, else from the span that ended last; the context is every retrieved document of the trace, in order. Tool spans
 * become tool calls (calls.ts). A trace without a reply is still returned (`output` undefined); `selectTraces` skips it.
 */
export function toScorable(traceId: string, spans: readonly ReceivedSpan[], fields: TraceScoreFields = {}): ScorableTrace {
  const ordered = [...spans].sort(byStart);
  const ids = new Set(ordered.map(span => span.spanId));
  const root = ordered.find(span => !span.parentSpanId || !ids.has(span.parentSpanId)) ?? ordered[0];
  const inputKeys = [...(fields.input ?? []), ...INPUT_KEYS], outputKeys = [...(fields.output ?? []), ...OUTPUT_KEYS];
  const candidates = (list: ReceivedSpan[]) => (root ? [root, ...list.filter(span => span !== root)] : list);
  const nonTool = (span: ReceivedSpan) => !isToolSpan(span);
  let input: string | undefined; let reply: { text: string; clipped: boolean } | undefined;
  for (const span of candidates(ordered.filter(nonTool))) { input = spanText(span, inputKeys, INDEXED_INPUT, "user")?.text; if (input) break; }
  for (const span of candidates([...ordered].filter(nonTool).sort(byEnd).reverse())) { reply = spanText(span, outputKeys, INDEXED_OUTPUT, "assistant"); if (reply) break; }
  const output = reply?.text;
  const outputTruncated = reply !== undefined && (reply.clipped || reply.text.length > TRACE_SCORE_LIMITS.text);
  const contextParts: string[] = [];
  for (const span of ordered) {
    for (const key of fields.context ?? []) { const value = span.attributes[key]; if (value !== undefined && String(value).trim()) contextParts.push(String(value)); }
    for (const pattern of CONTEXT_KEYS) {
      const docs = Object.entries(span.attributes).flatMap(([key, value]) => { const match = pattern.exec(key); return match && typeof value === "string" && value.trim() ? [{ index: Number(match[1]), value }] : []; });
      for (const doc of docs.sort((a, b) => a.index - b.index)) contextParts.push(doc.value);
    }
  }
  const llm = ordered.filter(isLlmSpan);
  const modelOf = (span: ReceivedSpan) => span.attributes["gen_ai.response.model"] ?? span.attributes["gen_ai.request.model"] ?? span.attributes["llm.model_name"];
  const model = llm.map(modelOf).find(value => value !== undefined);
  const first = ordered[0]; const last = [...ordered].sort(byEnd).at(-1);
  const startNs = first ? nanosOf(first.startTimeUnixNano) : 0n; const endNs = last ? nanosOf(last.endTimeUnixNano) : 0n;
  const service = root?.service ?? ordered.find(span => span.service)?.service;
  const calls = spansToCalls(ordered);
  return {
    traceId, ...(service ? { service } : {}), name: root?.name ?? "",
    ...(startNs > 0n ? { startedAt: new Date(Number(startNs / 1_000_000n)).toISOString() } : {}),
    ...(startNs > 0n && endNs >= startNs ? { durationMs: Number((endNs - startNs) / 1_000_000n) } : {}),
    ...(input ? { input: clipText(input) } : {}), ...(output ? { output: clipText(output) } : {}), ...(outputTruncated ? { outputTruncated: true as const } : {}),
    ...(contextParts.length ? { context: clipText(contextParts.join("\n\n")) } : {}),
    ...(model !== undefined ? { model: String(model) } : {}),
    toolCalls: calls.map(call => ({ name: call.tool, arguments: call.args })),
    spans: ordered, errorCount: ordered.map(toEvalSpan).filter(isErrorSpan).length,
  };
}

// --- selection ----------------------------------------------------------------------------------------------------------------------

export interface SelectionStats { seen: number; noOutput: number; filtered: number; sampledOut: number; overCap: number; selected: number }

/** Whether a trace id falls inside the sampling rate: the low 32 bits of the id against the rate, so the choice is the same every run. */
export function sampledIn(traceId: string, rate: number): boolean {
  if (rate >= 1) return true;
  const low = Number.parseInt(traceId.slice(-8), 16);
  return Number.isFinite(low) && low / 0x1_0000_0000 < rate;
}

export function traceMatches(trace: ScorableTrace, filter: TraceScoreFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.services && !trace.spans.some(span => span.service !== undefined && filter.services!.includes(span.service))) return false;
  if (filter.spanName && !trace.spans.some(span => globMatches(span.name, filter.spanName!))) return false;
  if (filter.attributes && !matchingSpans(trace.spans.map(toEvalSpan), "*", filter.attributes).length) return false;
  if (filter.status === "error" && !trace.errorCount) return false;
  if (filter.status === "ok" && trace.errorCount) return false;
  return true;
}

/** Filter and sample whole traces first, then isolate evidence before any checks or storage. */
function componentTrace(trace: ScorableTrace, selector: NonNullable<TraceScoreSpec["component"]>, fields?: TraceScoreFields): ScorableTrace {
  const matches = trace.spans.filter(span => {
    if (span.name !== selector.name) return false;
    if (!selector.kind) return true;
    if (selector.kind === "tool") return isToolSpan(span);
    if (selector.kind === "model") return isLlmSpan(span);
    return String(span.attributes["openinference.span.kind"]).toUpperCase() === "RETRIEVER"
      || span.attributes["gen_ai.operation.name"] === "retrieval";
  });
  const span = matches[0];
  if (!span || matches.length > 1 || !span.spanId || trace.spans.some(other => other !== span && other.spanId === span.spanId)) {
    return {
      traceId: trace.traceId, name: selector.name, ...(trace.service ? { service: trace.service } : {}),
      errorCount: 0, spans: [], toolCalls: [],
      componentError: !span ? "no matching component span" : "ambiguous component span or missing span ID",
    };
  }
  const scoped = toScorable(trace.traceId, [span], fields);
  scoped.componentSpanId = span.spanId;
  if (!scoped.input || !scoped.output) scoped.componentError = "component span is missing input or output";
  return scoped;
}

/** Keeps the traces that have a reply, match the filter and fall inside the sampling rate, up to `maxTraces`, in the given order. */
export function selectTraces(traces: readonly ScorableTrace[], spec: Pick<TraceScoreSpec, "filter" | "sampleRate" | "maxTraces" | "component" | "fields">): { selected: ScorableTrace[]; stats: SelectionStats } {
  const stats: SelectionStats = { seen: traces.length, noOutput: 0, filtered: 0, sampledOut: 0, overCap: 0, selected: 0 };
  const cap = spec.maxTraces ?? TRACE_SCORE_DEFAULTS.maxTraces;
  const rate = spec.sampleRate ?? TRACE_SCORE_DEFAULTS.sampleRate;
  const selected: ScorableTrace[] = [];
  for (const trace of traces) {
    if (!trace.output && !spec.component) { stats.noOutput++; continue; }
    if (!traceMatches(trace, spec.filter)) { stats.filtered++; continue; }
    if (!sampledIn(trace.traceId, rate)) { stats.sampledOut++; continue; }
    if (selected.length >= cap) { stats.overCap++; continue; }
    selected.push(spec.component ? componentTrace(trace, spec.component, spec.fields) : trace);
  }
  stats.selected = selected.length;
  return { selected, stats };
}

/** Masks credential-looking values in every string of the trace (input, reply, context, tool arguments, span names and attributes). */
export function redactTrace(trace: ScorableTrace, redact: (text: string) => string = defaultRedact): ScorableTrace {
  const value = (v: SpanValue): SpanValue => (typeof v === "string" ? redact(v) : v);
  const deep = (v: unknown): unknown => (typeof v === "string" ? redact(v) : Array.isArray(v) ? v.map(deep) : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, item]) => [k, deep(item)])) : v);
  return {
    ...trace, name: redact(trace.name),
    ...(trace.input !== undefined ? { input: redact(trace.input) } : {}), ...(trace.output !== undefined ? { output: redact(trace.output) } : {}), ...(trace.context !== undefined ? { context: redact(trace.context) } : {}),
    toolCalls: trace.toolCalls.map(call => ({ ...call, arguments: deep(call.arguments) })),
    spans: trace.spans.map(span => ({ ...span, name: redact(span.name), attributes: Object.fromEntries(Object.entries(span.attributes).map(([k, v]) => [k, value(v)])), status: span.status.message ? { ...span.status, message: redact(span.status.message) } : span.status })),
  };
}

// --- grading ------------------------------------------------------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const targetName = (trace: ScorableTrace): string => (trace.service?.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, 64) || TRACE_DEFAULT_TARGET);

/**
 * The evals matrix for the selected traces: one prompt (`{{input}}`), one case per trace (its id is the trace id; vars `input`,
 * `output`, `context` when recorded, `service`, `trace_id`, `name`) restricted to its service, and a recorded target per service that
 * replays the trace's reply with its tool calls and spans. Model-graded checks read `{{context}}` for the context checks.
 */
export function planTraceScoring(spec: TraceScoreSpec, traces: readonly ScorableTrace[]): RecordedPlan & { evals: EvalsConfig } {
  const cases: EvalCase[] = traces.map(trace => ({
    id: trace.traceId, assert: spec.assert, targets: [targetName(trace)],
    vars: { input: trace.input ?? "(the trace recorded no input)", output: trace.output ?? "", ...(trace.context ? { context: trace.context } : {}), service: trace.service ?? "", trace_id: trace.traceId, name: trace.name },
    ...(spec.threshold !== undefined ? { threshold: spec.threshold } : {}),
  }));
  const evals: EvalsConfig = { prompts: [{ id: TRACE_PROMPT_ID, template: "{{input}}" }], cases, thresholds: { minPass: spec.minPass ?? TRACE_SCORE_DEFAULTS.minPass } };
  const plan = planRecorded(evals, {
    mode: "cells", notes: [],
    cells: traces.map(trace => ({
      case: trace.traceId, prompt: TRACE_PROMPT_ID, target: targetName(trace), output: trace.output ?? "",
      ...(trace.durationMs !== undefined ? { latencyMs: trace.durationMs } : {}), toolCalls: trace.toolCalls, spans: trace.spans.map(toEvalSpan),
    })),
  });
  // Missing evidence must never reach a judge or pass a negative assertion on an empty string.
  const errors = new Map(traces.filter(trace => trace.componentError).map(trace => [trace.traceId, trace.componentError]));
  if (errors.size) for (const target of plan.targets) {
    const send = target.send;
    target.send = async (prompt, context) => {
      const error = context && errors.get(context.case);
      return error ? { ok: false, error } : send(prompt, context);
    };
  }
  // Every case runs against its own service only, so the "no recorded reply" count of the other services is not news.
  return { ...plan, evals: plan.evals, notes: [] };
}

/** Counts judge calls across the run's judges and refuses calls beyond `max`, which the graders report as inconclusive. */
export function createJudgeBudget(max: number): { wrap: <J extends EvalJudge>(judge: J) => EvalJudge; wrapFor: (judgeFor: EvalJudgeFor) => EvalJudgeFor; used: () => number; refused: () => number } {
  let used = 0, refused = 0;
  const wrap = <J extends EvalJudge>(judge: J): EvalJudge => {
    const wrapped = ((input: Parameters<EvalJudge>[0]) => {
      if (used >= max) { refused++; return Promise.reject(new Error(`the judge budget of this run (${max} calls, maxJudgeCalls) is used up`)); }
      used++;
      return judge(input);
    }) as EvalJudge;
    // agent-rubric talks to the model itself in several steps; each such check is counted once, when it asks the wrapped judge.
    if (judge.model) wrapped.model = judge.model;
    return wrapped;
  };
  return { wrap, wrapFor: judgeFor => provider => { const got = judgeFor(provider); return typeof got === "function" ? wrap(got) : got; }, used: () => used, refused: () => refused };
}

// --- results ------------------------------------------------------------------------------------------------------------------------

/** One scored trace as stored with the run: what the console lists, and a capped copy of its spans for the timeline. */
export interface StoredProductionTrace {
  componentSpanId?: string;
  traceId: string; service?: string; name: string; startedAt?: string; durationMs?: number; model?: string;
  spanCount: number; errorCount: number; toolCalls: string[];
  /** The spans in OTLP/JSON shape (at most 60, attribute values clipped); absent when the run's span budget was used up. */
  spans?: OtlpSpan[];
  truncated?: true;
}
export interface ProductionInfo {
  sessions?: import("./session.js").SessionSummary;
  mode: "file" | "receive" | "pull";
  /** Where the spans came from: the file name, the receiver URL or the store kind. Never a credential. */
  from: string;
  stats: SelectionStats;
  sampleRate: number; maxTraces: number;
  judgeCalls: number; maxJudgeCalls: number; judgeRefused: number;
  traces: StoredProductionTrace[];
}
export type ProductionResults = EvalResults & { source: typeof TRACE_SCORE_SOURCE; production: ProductionInfo };

const otlpValue = (value: SpanValue): OtlpAttribute["value"] => (typeof value === "string" ? { stringValue: value.length > TRACE_SCORE_LIMITS.storedValue ? `${value.slice(0, TRACE_SCORE_LIMITS.storedValue)}…` : value } : typeof value === "boolean" ? { boolValue: value } : Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value });

/** The spans of a trace in the OTLP/JSON shape the console timeline reads, capped. */
export function storedSpans(spans: readonly ReceivedSpan[]): { spans: OtlpSpan[]; truncated: boolean } {
  const kept = spans.slice(0, TRACE_SCORE_LIMITS.storedSpans).map(span => ({
    traceId: span.traceId, spanId: span.spanId, ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}), name: span.name, kind: 1 as const,
    startTimeUnixNano: span.startTimeUnixNano, endTimeUnixNano: span.endTimeUnixNano,
    attributes: Object.entries(span.attributes).slice(0, TRACE_SCORE_LIMITS.storedAttributes).map(([key, value]) => ({ key, value: otlpValue(value) })),
    status: { code: (span.status.code === 1 || span.status.code === 2 ? span.status.code : 0) as 0 | 1 | 2, ...(span.status.message ? { message: span.status.message.slice(0, TRACE_SCORE_LIMITS.storedValue) } : {}) },
  }));
  return { spans: kept, truncated: spans.length > kept.length };
}

/** Adds the production block to eval results. Failing and inconclusive traces get their spans first, so the span budget goes to them. */
export function productionResults(results: EvalResults, info: Omit<ProductionInfo, "traces">, traces: readonly ScorableTrace[]): ProductionResults {
  const status = new Map(results.cells.map(cell => [cell.case, cell.status]));
  const order = [...traces].sort((a, b) => rank(status.get(a.traceId)) - rank(status.get(b.traceId)));
  let bytes = 0;
  const withSpans = new Map<string, { spans: OtlpSpan[]; truncated: boolean }>();
  for (const trace of order) {
    const stored = storedSpans(trace.spans);
    const size = JSON.stringify(stored.spans).length;
    if (bytes + size > TRACE_SCORE_LIMITS.storedBytes) continue;
    bytes += size; withSpans.set(trace.traceId, stored);
  }
  const stored: StoredProductionTrace[] = traces.map(trace => {
    const spans = withSpans.get(trace.traceId);
    return {
      traceId: trace.traceId, ...(trace.service ? { service: trace.service } : {}), name: trace.name, ...(trace.startedAt ? { startedAt: trace.startedAt } : {}),
      ...(trace.durationMs !== undefined ? { durationMs: trace.durationMs } : {}), ...(trace.model ? { model: trace.model } : {}),
      ...(trace.componentSpanId ? { componentSpanId: trace.componentSpanId } : {}),
      spanCount: trace.spans.length, errorCount: trace.errorCount, toolCalls: [...new Set(trace.toolCalls.map(call => call.name))].slice(0, 20),
      ...(spans ? { spans: spans.spans } : {}), ...(spans?.truncated || !spans ? { truncated: true as const } : {}),
    };
  });
  return { ...results, source: TRACE_SCORE_SOURCE, production: { ...info, traces: stored } };
}
const rank = (status: string | undefined): number => (status === "fail" ? 0 : status === "inconclusive" ? 1 : 2);

export const isProductionResults = (results: unknown): results is ProductionResults => isObject(results) && results["source"] === TRACE_SCORE_SOURCE && isObject(results["production"]);

/** The stored spans of one trace of a production run, as an OTLP/JSON document; undefined when the run has none for it. */
export function productionTrace(results: unknown, traceId: string): OtlpTraces | undefined {
  if (!isProductionResults(results) || !Array.isArray(results.production.traces)) return undefined;
  const trace = results.production.traces.find(item => isObject(item) && item.traceId === traceId);
  if (!trace || !Array.isArray(trace.spans) || !trace.spans.length) return undefined;
  return { resourceSpans: [{ resource: { attributes: trace.service ? [{ key: "service.name", value: { stringValue: trace.service } }] : [] }, scopeSpans: [{ scope: { name: "0security.production-traces", version: "1" }, spans: trace.spans }] }] };
}

/** A stable 32-hex trace id for a store id that is not one (some stores use their own ids). */
export const hexTraceId = (id: string): string => (/^[0-9a-f]{32}$/i.test(id) ? id.toLowerCase() : createHash("sha256").update(id).digest("hex").slice(0, 32));
/** A stable 16-hex span id for a store id that is not one. */
export const hexSpanId = (id: string): string => (/^[0-9a-f]{16}$/i.test(id) ? id.toLowerCase() : createHash("sha256").update(id).digest("hex").slice(0, 16));
