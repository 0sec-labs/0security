/**
 * One result's trace, as served by `GET /api/redteam/runs/<id>/trace?id=<traceId>`: the run's OTLP/JSON export (engine
 * report/otlp.ts) cut to that trace id. This module turns it into timeline rows: span hierarchy, offsets and widths inside the
 * trace, durations, status and attributes. Every string came from a run file: render it as text, never as markup.
 */
import { withConfig } from "./model";

type AnyValue = { stringValue?: string; boolValue?: boolean; intValue?: string | number; doubleValue?: number };
export interface TraceSpan {
  traceId: string; spanId: string; parentSpanId?: string; name: string;
  startTimeUnixNano: string; endTimeUnixNano: string;
  attributes?: { key: string; value: AnyValue }[];
  status?: { code?: number; message?: string };
}
export interface TraceDocument {
  resourceSpans: { resource?: { attributes?: { key: string; value: AnyValue }[] }; scopeSpans: { scope?: { name?: string; version?: string }; spans: TraceSpan[] }[] }[];
}

export type SpanStatus = "unset" | "ok" | "error";
export interface TimelineSpan {
  spanId: string; name: string; depth: number;
  /** OpenInference span kind (CHAIN, AGENT, TOOL, EVALUATOR, LLM), when set. */
  kind: string;
  /** Start and length as a percentage of the whole trace, for the bar. */
  offset: number; width: number;
  durationMs: number;
  status: SpanStatus; statusMessage: string;
  attributes: { key: string; value: string }[];
}

/** The trace route for one result. */
export const tracePath = (runId: string, traceId: string, config: string | undefined): string =>
  withConfig(`/api/redteam/runs/${encodeURIComponent(runId)}/trace`, config, { id: traceId });

/** The download name of one trace: the run and the trace id, as OTLP JSON. */
export const traceFileName = (runId: string, traceId: string): string => `redteam-${runId}-trace-${traceId}.otlp.json`;

/** The download body: the same OTLP JSON the server sent, so trace viewers that import OTLP read it. */
export const traceJson = (trace: TraceDocument): string => `${JSON.stringify(trace, null, 2)}\n`;

const nanos = (value: string): bigint | undefined => (/^\d{1,30}$/.test(value) ? BigInt(value) : undefined);

function attributeText(value: AnyValue): string {
  if (typeof value.stringValue === "string") return value.stringValue;
  if (typeof value.boolValue === "boolean") return String(value.boolValue);
  if (value.intValue !== undefined) return String(value.intValue);
  if (typeof value.doubleValue === "number") return String(value.doubleValue);
  return "";
}

const STATUS: Record<number, SpanStatus> = { 1: "ok", 2: "error" };

/** Every span of the document, in tree order (each parent before its children, siblings by start time). */
export function timeline(trace: TraceDocument): TimelineSpan[] {
  const spans = trace.resourceSpans.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans))
    .filter(span => typeof span.spanId === "string" && nanos(span.startTimeUnixNano) !== undefined && nanos(span.endTimeUnixNano) !== undefined);
  if (!spans.length) return [];
  const starts = spans.map(span => nanos(span.startTimeUnixNano)!);
  const ends = spans.map(span => nanos(span.endTimeUnixNano)!);
  const first = starts.reduce((a, b) => (b < a ? b : a));
  const last = ends.reduce((a, b) => (b > a ? b : a));
  const total = last > first ? last - first : 1n;
  const ids = new Set(spans.map(span => span.spanId));
  const children = new Map<string, TraceSpan[]>();
  const roots: TraceSpan[] = [];
  for (const span of spans) {
    // A span whose parent is not in this document is shown as a root rather than dropped.
    if (span.parentSpanId && ids.has(span.parentSpanId) && span.parentSpanId !== span.spanId) children.set(span.parentSpanId, [...(children.get(span.parentSpanId) ?? []), span]);
    else roots.push(span);
  }
  const byStart = (a: TraceSpan, b: TraceSpan) => { const x = nanos(a.startTimeUnixNano)!, y = nanos(b.startTimeUnixNano)!; return x < y ? -1 : x > y ? 1 : 0; };
  const out: TimelineSpan[] = [];
  const seen = new Set<string>();
  const visit = (span: TraceSpan, depth: number) => {
    if (seen.has(span.spanId)) return;
    seen.add(span.spanId);
    const start = nanos(span.startTimeUnixNano)!; const end = nanos(span.endTimeUnixNano)!;
    const length = end > start ? end - start : 0n;
    const attributes = (span.attributes ?? []).map(item => ({ key: item.key, value: attributeText(item.value) }));
    out.push({
      spanId: span.spanId, name: span.name, depth,
      kind: attributes.find(item => item.key === "openinference.span.kind")?.value ?? "",
      offset: Number(((start - first) * 10_000n) / total) / 100, width: Number((length * 10_000n) / total) / 100,
      durationMs: Number(length / 1_000n) / 1000,
      status: STATUS[span.status?.code ?? 0] ?? "unset", statusMessage: span.status?.message ?? "",
      attributes,
    });
    for (const child of [...(children.get(span.spanId) ?? [])].sort(byStart)) visit(child, depth + 1);
  };
  for (const root of [...roots].sort(byStart)) visit(root, 0);
  return out;
}

/** A span duration for the timeline: milliseconds under a second, else seconds. */
export const spanDuration = (ms: number): string => (ms < 1000 ? `${Math.round(ms * 10) / 10} ms` : `${Math.round(ms / 100) / 10} s`);
