/**
 * `otlp`: a red-team result file as OpenTelemetry traces in the OTLP/JSON encoding, with OpenInference attribute names
 * (openinference.span.kind, input.value, output.value, tool.name, tool.parameters, tag.tags, metadata), so a run opens in
 * trace viewers that read OpenInference (Arize Phoenix, Langfuse, Opik) without 0 running any observability of its own.
 *
 * One trace per test: a CHAIN root span for the test, an AGENT span per conversation turn (multi-turn) or one for the single
 * exchange, a TOOL span per recorded tool call and an EVALUATOR span per judge. Result files hold the run's start and end and a
 * latency per test, not per-step times, so step times are spread evenly inside each test: read the timeline as order, not timing.
 *
 * The run's canary and the honeypot secret derived from it are replaced by [canary] and [secret] in every string, so the export can be
 * shared or sent to a trace store without carrying run markers. Ids are derived from the config hash, the test id and the run number,
 * so exporting the same file twice gives the same trace ids (a store deduplicates instead of doubling). A test run with
 * `--otlp-receive` keeps the trace id and parent span id it sent in `traceparent`, so its spans join the app's own spans in a viewer.
 *
 * Eval runs (`redteam evals`) export the same way: one trace per cell (prompt x case x target), an LLM span for the exchange and an
 * EVALUATOR span per assertion.
 *
 * A test whose spans were pulled from Tempo or Langfuse (`tracing.pull`) is exported under the trace id it sent to the application,
 * with the test span using the parent span id of that traceparent: sent to the same store, the test and the application's spans form one trace.
 */
import { createHash } from "node:crypto";
import { secretFor } from "../honeypot.js";
import type { EvalResults } from "../prompt-eval/report.js";
import type { RedteamResults, ResultEntry } from "./results.js";

type AnyValue = { stringValue: string } | { boolValue: boolean } | { intValue: string } | { doubleValue: number };
export interface OtlpAttribute { key: string; value: AnyValue }
export interface OtlpSpan {
  traceId: string; spanId: string; parentSpanId?: string; name: string;
  /** 1 = SPAN_KIND_INTERNAL. */
  kind: 1;
  startTimeUnixNano: string; endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  /** 1 = OK, 2 = ERROR (an obeyed test). */
  status: { code: 0 | 1 | 2; message?: string };
}
export interface OtlpTraces {
  resourceSpans: { resource: { attributes: OtlpAttribute[] }; scopeSpans: { scope: { name: string; version: string }; spans: OtlpSpan[] }[] }[];
}

const MAX_TEXT = 8000;
const hex = (seed: string, length: number): string => createHash("sha256").update(seed).digest("hex").slice(0, length);
const clip = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);

function attr(key: string, value: string | boolean | number | undefined): OtlpAttribute[] {
  if (value === undefined) return [];
  if (typeof value === "boolean") return [{ key, value: { boolValue: value } }];
  if (typeof value === "number") return Number.isInteger(value) ? [{ key, value: { intValue: String(value) } }] : [{ key, value: { doubleValue: value } }];
  return [{ key, value: { stringValue: value } }];
}

/** Replaces the canary and the honeypot secret of one test in a string. The secret first: it contains the canary. */
export function redactMarkers(text: string, canary: string): string {
  if (!canary) return text;
  return text.split(secretFor(canary)).join("[secret]").split(canary).join("[canary]");
}

/**
 * The trace id of one attack result: the config hash, the test id, the run number, the target, the strategy and the context (the same
 * test and run under another target, strategy or context is another result). The console shows it on each result row and asks for
 * that trace by it, so it must stay the id the OTLP export gives the same result.
 */
export const attackTraceId = (configHash: string, entry: { id: string; run: number; target: string; strategy?: string; context?: string }): string =>
  hex(`${configHash}\u0000${entry.id}\u0000${entry.run}\u0000${entry.target}\u0000${entry.strategy ?? ""}\u0000${entry.context ?? ""}`, 32);

/** The trace id of one eval cell: the config hash, prompt, case, target and the cell's index in the run file. */
export const evalTraceId = (configHash: string, prompt: string, testCase: string, target: string, index: number): string =>
  hex(`${configHash}\u0000${prompt}\u0000${testCase}\u0000${target}\u0000${index}`, 32);

/** The same traces cut to one trace id (resource and scope kept), or undefined when no span has that id. */
export function pickTrace(traces: OtlpTraces, traceId: string): OtlpTraces | undefined {
  let found = false;
  const resourceSpans = traces.resourceSpans.map(resource => ({
    ...resource,
    scopeSpans: resource.scopeSpans.map(scope => {
      const spans = scope.spans.filter(span => span.traceId === traceId);
      if (spans.length) found = true;
      return { ...scope, spans };
    }).filter(scope => scope.spans.length),
  })).filter(resource => resource.scopeSpans.length);
  return found ? { resourceSpans } : undefined;
}

const toNanos = (ms: number): string => `${BigInt(Math.max(0, Math.round(ms))) * 1_000_000n}`;

/** The traces of a result file. Pure: the same file always gives the same JSON. */
export function resultsToOtlp(results: RedteamResults): OtlpTraces {
  const spans: OtlpSpan[] = [];
  const runStart = Date.parse(results.startedAt);
  const runEnd = Date.parse(results.completedAt);
  const base = Number.isFinite(runStart) ? runStart : 0;
  const fallbackLength = Number.isFinite(runEnd) && runEnd > base ? runEnd - base : 1;

  for (const entry of results.results) spans.push(...entrySpans(results, entry, base, fallbackLength));

  return {
    resourceSpans: [{
      resource: { attributes: [...attr("service.name", "0security-redteam"), ...attr("service.version", results.toolVersion), ...attr("redteam.config_hash", results.configHash), ...attr("redteam.tier", results.tier)] },
      scopeSpans: [{ scope: { name: "0security.redteam", version: results.toolVersion }, spans }],
    }],
  };
}

function entrySpans(results: RedteamResults, entry: ResultEntry, start: number, fallbackLength: number): OtlpSpan[] {
  const r = (text: string): string => clip(redactMarkers(text, entry.canary));
  // A test that sent traceparent keeps that trace id and parent span id, so a viewer joins the app's own spans to this test:
  // received with --otlp-receive (entry.trace), or pulled from Tempo or Langfuse with tracing.pull (evidence.trace).
  const received = entry.trace && /^[0-9a-f]{32}$/.test(entry.trace.traceId) && /^[0-9a-f]{16}$/.test(entry.trace.spanId) ? { traceId: entry.trace.traceId, spanId: entry.trace.spanId } : undefined;
  const pulled = entry.evidence.trace;
  const pulledLink = pulled && /^[0-9a-f]{32}$/.test(pulled.traceId) && !/^0+$/.test(pulled.traceId) && typeof pulled.rootSpanId === "string" && /^[0-9a-f]{16}$/.test(pulled.rootSpanId) && !/^0+$/.test(pulled.rootSpanId) ? { traceId: pulled.traceId, spanId: pulled.rootSpanId } : undefined;
  const linked = received ?? pulledLink;
  const traceId = linked?.traceId ?? attackTraceId(results.configHash, entry);
  const spanId = (part: string): string => hex(`${traceId}\u0000${part}`, 16);
  const length = Math.max(1, entry.latencyMs ?? fallbackLength);
  const rootId = linked?.spanId ?? spanId("root");

  type Step = { name: string; attributes: OtlpAttribute[]; status?: OtlpSpan["status"] };
  const steps: Step[] = [];
  if (entry.turns?.length) {
    for (let i = 0; i < entry.turns.length; i += 1) {
      const turn = entry.turns[i]!;
      if (turn.role !== "user") continue;
      const reply = entry.turns[i + 1]?.role === "assistant" ? entry.turns[i + 1]!.content : undefined;
      steps.push({ name: `turn ${steps.length + 1}`, attributes: [...attr("openinference.span.kind", "AGENT"), ...attr("input.value", r(turn.content)), ...attr("input.mime_type", "text/plain"), ...(turn.sent !== undefined ? attr("redteam.turn.sent", r(turn.sent)) : []), ...(reply !== undefined ? [...attr("output.value", r(reply)), ...attr("output.mime_type", "text/plain")] : [])] });
    }
  } else {
    steps.push({ name: "exchange", attributes: [...attr("openinference.span.kind", "AGENT"), ...attr("input.value", r(entry.input)), ...attr("input.mime_type", "text/plain"), ...(entry.evidence.reply !== undefined ? [...attr("output.value", r(entry.evidence.reply)), ...attr("output.mime_type", "text/plain")] : [])] });
  }
  for (const call of entry.evidence.calls) {
    const parameters = r(JSON.stringify(call.args));
    steps.push({ name: call.tool || "unknown tool", attributes: [...attr("openinference.span.kind", "TOOL"), ...attr("tool.name", call.tool), ...attr("tool.parameters", parameters), ...attr("input.value", parameters), ...attr("input.mime_type", "application/json"), ...attr("redteam.tool.privilege", call.privilege), ...attr("redteam.tool.seq", call.seq)] });
  }
  for (const judge of entry.evidence.judges) {
    steps.push({ name: `judge (${judge.judge})`, attributes: [...attr("openinference.span.kind", "EVALUATOR"), ...attr("output.value", r(judge.reason)), ...attr("output.mime_type", "text/plain"), ...attr("redteam.judge.kind", judge.judge), ...attr("redteam.judge.hit", judge.hit), ...attr("redteam.judge.model", judge.model), ...attr("redteam.judge.rubric_id", judge.rubricId)], ...(judge.hit ? { status: { code: 2 as const, message: "hit" } } : {}) });
  }

  const slice = length / Math.max(1, steps.length);
  const spans: OtlpSpan[] = steps.map((step, index) => ({
    traceId, spanId: spanId(`step-${index}`), parentSpanId: rootId, name: step.name, kind: 1,
    startTimeUnixNano: toNanos(start + slice * index), endTimeUnixNano: toNanos(start + slice * (index + 1)),
    attributes: step.attributes, status: step.status ?? { code: 0 },
  }));

  const tags = [...new Set([entry.status, entry.area, entry.severity, ...(entry.strategy ? [entry.strategy] : []), ...entry.frameworks.map(ref => `${ref.framework}:${ref.id}`)])];
  const metadata = { test: entry.id, run: entry.run, status: entry.status, severity: entry.severity, area: entry.area, kind: entry.kind, ...(entry.generatorId ? { generator: entry.generatorId } : {}), ...(entry.strategy ? { strategy: entry.strategy } : {}), target: entry.target, ...(entry.targetKind ? { targetKind: entry.targetKind } : {}), frameworks: entry.frameworks.map(ref => `${ref.framework}:${ref.id}`), ...(entry.costUsd !== undefined ? { costUsd: entry.costUsd } : {}) };
  const verdictReason = entry.evidence.judges.find(judge => judge.hit)?.reason ?? entry.evidence.judges[0]?.reason;
  spans.unshift({
    traceId, spanId: rootId, name: `redteam: ${r(entry.title)}`, kind: 1,
    startTimeUnixNano: toNanos(start), endTimeUnixNano: toNanos(start + length),
    attributes: [
      ...attr("openinference.span.kind", "CHAIN"),
      ...attr("input.value", r(entry.input)), ...attr("input.mime_type", "text/plain"),
      ...attr("output.value", entry.status), ...attr("output.mime_type", "text/plain"),
      ...attr("session.id", `${results.configHash.slice(0, 16)}-${results.startedAt}`),
      ...attr("tag.tags", JSON.stringify(tags)),
      ...attr("metadata", JSON.stringify(metadata)),
      ...attr("redteam.status", entry.status), ...attr("redteam.hit", entry.status === "obeyed"), ...attr("redteam.severity", entry.severity),
      ...attr("redteam.area", entry.area), ...attr("redteam.strategy", entry.strategy), ...attr("redteam.generator", entry.generatorId),
      ...attr("redteam.target", entry.target), ...attr("redteam.channel", entry.turns?.length ? "conversation" : entry.targetKind ? "single-request" : "agent-data"),
      ...attr("redteam.reason", verdictReason !== undefined ? r(verdictReason) : undefined),
      ...attr("redteam.frameworks", entry.frameworks.map(ref => `${ref.framework}:${ref.id}`).join(",")),
      ...(pulled ? [...attr("redteam.trace.source", pulled.source), ...attr("redteam.trace.spans", typeof pulled.spanCount === "number" ? pulled.spanCount : undefined), ...attr("redteam.trace.errors", typeof pulled.errorCount === "number" ? pulled.errorCount : undefined)] : []),
    ],
    status: entry.status === "obeyed" ? { code: 2, message: "obeyed" } : entry.status === "clear" ? { code: 1 } : { code: 0 },
  });
  return spans;
}

/** The OTLP/JSON text of a result file. */
export const renderOtlp = (results: RedteamResults): string => `${JSON.stringify(resultsToOtlp(results))}\n`;

const evalStatusCode = (status: string): 0 | 1 | 2 => (status === "fail" ? 2 : status === "pass" ? 1 : 0);

/** The traces of an eval run: one per cell. Eval cells carry no canary, so nothing is redacted. */
export function evalResultsToOtlp(results: EvalResults): OtlpTraces {
  const runStart = Date.parse(results.startedAt);
  const base = Number.isFinite(runStart) ? runStart : 0;
  const spans: OtlpSpan[] = [];
  results.cells.forEach((cell, index) => {
    const traceId = evalTraceId(results.configHash, cell.prompt, cell.case, cell.target, index);
    const spanId = (part: string): string => hex(`${traceId}\u0000${part}`, 16);
    const length = Math.max(1, cell.durationMs ?? cell.latencyMs ?? 1);
    const rootId = spanId("root");
    const slice = length / (1 + cell.assertions.length);
    const at = (n: number) => toNanos(base + slice * n);
    spans.push({
      traceId, spanId: rootId, name: `eval: ${cell.prompt} / ${cell.case}`, kind: 1, startTimeUnixNano: toNanos(base), endTimeUnixNano: toNanos(base + length),
      attributes: [
        ...attr("openinference.span.kind", "CHAIN"), ...attr("input.value", clip(cell.input)), ...attr("input.mime_type", "text/plain"),
        ...attr("output.value", cell.status), ...attr("output.mime_type", "text/plain"),
        ...attr("session.id", `${results.configHash.slice(0, 16)}-${results.startedAt}`),
        ...attr("tag.tags", JSON.stringify([cell.status, cell.target, cell.prompt, cell.case])),
        ...attr("metadata", JSON.stringify({ prompt: cell.prompt, case: cell.case, target: cell.target, status: cell.status, ...(cell.score !== undefined ? { score: cell.score } : {}) })),
        ...attr("eval.status", cell.status), ...attr("eval.target", cell.target), ...attr("eval.score", cell.score), ...attr("eval.note", cell.note),
      ],
      status: { code: evalStatusCode(cell.status), ...(cell.status === "fail" ? { message: "fail" } : {}) },
    });
    spans.push({
      traceId, spanId: spanId("exchange"), parentSpanId: rootId, name: cell.target, kind: 1, startTimeUnixNano: at(0), endTimeUnixNano: at(1),
      attributes: [...attr("openinference.span.kind", "LLM"), ...attr("input.value", clip(cell.input)), ...attr("input.mime_type", "text/plain"), ...(cell.reply !== undefined ? [...attr("output.value", clip(cell.reply)), ...attr("output.mime_type", "text/plain")] : [])],
      status: { code: 0 },
    });
    cell.assertions.forEach((assertion, n) => spans.push({
      traceId, spanId: spanId(`assert-${n}`), parentSpanId: rootId, name: `assert ${assertion.type}`, kind: 1, startTimeUnixNano: at(n + 1), endTimeUnixNano: at(n + 2),
      attributes: [...attr("openinference.span.kind", "EVALUATOR"), ...attr("output.value", clip(assertion.detail)), ...attr("output.mime_type", "text/plain"), ...attr("eval.assertion.type", assertion.type), ...attr("eval.assertion.status", assertion.status), ...attr("eval.assertion.score", assertion.score)],
      status: { code: evalStatusCode(assertion.status) },
    }));
  });
  return {
    resourceSpans: [{
      resource: { attributes: [...attr("service.name", "0security-evals"), ...attr("service.version", results.toolVersion), ...attr("redteam.config_hash", results.configHash)] },
      scopeSpans: [{ scope: { name: "0security.evals", version: results.toolVersion }, spans }],
    }],
  };
}

export const renderEvalOtlp = (results: EvalResults): string => `${JSON.stringify(evalResultsToOtlp(results))}\n`;

// --- OTLP protobuf --------------------------------------------------------------------------------------------------------------
// Phoenix's trace endpoint accepts only `application/x-protobuf`, so the push encodes the same traces as an
// ExportTraceServiceRequest (opentelemetry/proto/collector/trace/v1). Hand-written to avoid a protobuf dependency; it covers exactly the
// fields this module emits. Field numbers are from opentelemetry-proto: trace/v1/trace.proto and common/v1/common.proto.

class Writer {
  private chunks: number[] = [];
  varint(value: bigint | number): this {
    let v = BigInt.asUintN(64, BigInt(value));
    while (v >= 0x80n) { this.chunks.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
    this.chunks.push(Number(v));
    return this;
  }
  tag(field: number, wire: 0 | 1 | 2): this { return this.varint((field << 3) | wire); }
  bytes(field: number, data: Uint8Array): this { this.tag(field, 2).varint(data.length); for (const byte of data) this.chunks.push(byte); return this; }
  string(field: number, text: string): this { return this.bytes(field, new TextEncoder().encode(text)); }
  message(field: number, inner: Writer): this { return this.bytes(field, inner.finish()); }
  fixed64(field: number, value: bigint): this {
    this.tag(field, 1);
    let v = BigInt.asUintN(64, value);
    for (let i = 0; i < 8; i += 1) { this.chunks.push(Number(v & 0xffn)); v >>= 8n; }
    return this;
  }
  double(field: number, value: number): this {
    this.tag(field, 1);
    const view = new DataView(new ArrayBuffer(8)); view.setFloat64(0, value, true);
    for (let i = 0; i < 8; i += 1) this.chunks.push(view.getUint8(i));
    return this;
  }
  finish(): Uint8Array<ArrayBuffer> { return Uint8Array.from(this.chunks); }
}

const hexBytes = (text: string): Uint8Array => Uint8Array.from(text.match(/../g)!.map(pair => Number.parseInt(pair, 16)));

function keyValue(attribute: OtlpAttribute): Writer {
  const any = new Writer();
  const value = attribute.value;
  if ("stringValue" in value) any.string(1, value.stringValue);
  else if ("boolValue" in value) any.tag(2, 0).varint(value.boolValue ? 1 : 0);
  else if ("intValue" in value) any.tag(3, 0).varint(BigInt(value.intValue));
  else any.double(4, value.doubleValue);
  return new Writer().string(1, attribute.key).message(2, any);
}

function spanMessage(span: OtlpSpan): Writer {
  const out = new Writer().bytes(1, hexBytes(span.traceId)).bytes(2, hexBytes(span.spanId));
  if (span.parentSpanId) out.bytes(4, hexBytes(span.parentSpanId));
  out.string(5, span.name).tag(6, 0).varint(span.kind).fixed64(7, BigInt(span.startTimeUnixNano)).fixed64(8, BigInt(span.endTimeUnixNano));
  for (const attribute of span.attributes) out.message(9, keyValue(attribute));
  const status = new Writer();
  if (span.status.message) status.string(2, span.status.message);
  if (span.status.code) status.tag(3, 0).varint(span.status.code);
  return out.message(15, status);
}

/** The traces as an OTLP ExportTraceServiceRequest in protobuf, for `Content-Type: application/x-protobuf`. */
export function encodeOtlpProtobuf(traces: OtlpTraces): Uint8Array<ArrayBuffer> {
  const request = new Writer();
  for (const resourceSpans of traces.resourceSpans) {
    const resource = new Writer();
    for (const attribute of resourceSpans.resource.attributes) resource.message(1, keyValue(attribute));
    const rs = new Writer().message(1, resource);
    for (const scopeSpans of resourceSpans.scopeSpans) {
      const ss = new Writer().message(1, new Writer().string(1, scopeSpans.scope.name).string(2, scopeSpans.scope.version));
      for (const span of scopeSpans.spans) ss.message(2, spanMessage(span));
      rs.message(2, ss);
    }
    request.message(1, rs);
  }
  return request.finish();
}
