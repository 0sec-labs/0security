/**
 * Span checks: what the target's own tracing recorded for one cell, read from OpenTelemetry spans.
 *
 * - `trace-span-count`: between `min` and `max` spans whose name matches `pattern` (and whose attributes equal `attributes`).
 * - `trace-span-duration`: the matching spans (each, or the `percentile`-th) took at most `max` milliseconds.
 * - `trace-error-spans`: at most `maxCount` (default 0) matching spans, or at most `maxPercentage` percent of them, are errors.
 *
 * The spans reach a cell only when something collected them (an OTLP span receiver, or a sender that returns spans). Without spans
 * every check is inconclusive, never a pass. `spansFromOtlp` reads the OTLP/JSON encoding into the shape these checks read; it is a
 * pure function of untrusted data and caps what it keeps.
 */
import { trajectoryStepKind } from "../../tracing/calls.js";
import type { LocalOutcome } from "./local.js";

/** One span, as the checks read it. Times are milliseconds since the epoch; `status` follows OTLP (unset, ok, error). */
export interface EvalSpan {
  name: string;
  startMs?: number;
  endMs?: number;
  status?: "unset" | "ok" | "error";
  statusMessage?: string;
  attributes?: Readonly<Record<string, string | number | boolean>>;
}

export const SPAN_LIMITS = { spans: 10_000, name: 256, attributes: 64, attributeText: 1000, pattern: 256 } as const;
export type SpanAttributeFilter = Record<string, string | number | boolean>;

const out = (status: LocalOutcome["status"], detail: string): LocalOutcome => ({ status, detail });
// eslint-disable-next-line no-control-regex
const oneLine = (value: string, max = 60): string => value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const NO_SPANS = "no trace spans for this cell (spans arrive only through an OTLP span receiver or a target that returns them)";

/**
 * Whether a name matches a glob: `*` any run of characters, `?` one character, everything else literal and case-sensitive.
 * A two-pointer walk with one backtrack point, no regular expression: at worst name length times pattern length steps.
 */
export function globMatches(name: string, pattern: string): boolean {
  let n = 0, p = 0, star = -1, mark = 0;
  while (n < name.length) {
    if (p < pattern.length && (pattern[p] === "?" || (pattern[p] !== "*" && pattern[p] === name[n]))) { n++; p++; }
    else if (p < pattern.length && pattern[p] === "*") { star = p++; mark = n; }
    else if (star >= 0) { p = star + 1; n = ++mark; }
    else return false;
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

/** The spans whose name matches the pattern and whose attributes hold every filter value exactly. */
export function matchingSpans(spans: readonly EvalSpan[], pattern = "*", attributes?: SpanAttributeFilter): EvalSpan[] {
  const filters = Object.entries(attributes ?? {});
  return spans.filter(span => globMatches(span.name, pattern) && filters.every(([key, value]) => span.attributes !== undefined && Object.prototype.hasOwnProperty.call(span.attributes, key) && span.attributes[key] === value));
}

/** A span is an error when its status is ERROR, it carries an OpenTelemetry error.type or exception.type, or an HTTP status of 500 or more. */
export function isErrorSpan(span: EvalSpan): boolean {
  if (span.status === "error") return true;
  const attrs = span.attributes ?? {};
  if (attrs["error.type"] !== undefined || attrs["exception.type"] !== undefined || attrs["error"] === true) return true;
  const http = Number(attrs["http.response.status_code"] ?? attrs["http.status_code"]);
  return Number.isFinite(http) && http >= 500;
}

const durationMs = (span: EvalSpan): number | undefined => (span.startMs !== undefined && span.endMs !== undefined && span.endMs >= span.startMs ? span.endMs - span.startMs : undefined);
const filterText = (attributes?: SpanAttributeFilter): string => { const keys = Object.keys(attributes ?? {}); return keys.length ? ` with ${keys.slice(0, 5).map(k => oneLine(k, 40)).join(", ")} as given` : ""; };
const names = (spans: readonly EvalSpan[]): string => { const list = [...new Set(spans.map(s => oneLine(s.name, 40)))]; return list.slice(0, 5).join(", ") + (list.length > 5 ? ", ..." : ""); };

/** Count the operations, excluding unrelated spans and counting a tool with model metadata once. */
export function trajectoryStepCountOutcome(a: { min?: number; max?: number }, spans: readonly EvalSpan[] | undefined): LocalOutcome {
  if (!spans) return out("inconclusive", NO_SPANS);
  if (spans.length > SPAN_LIMITS.spans) return out("inconclusive", `more than ${SPAN_LIMITS.spans} spans for this cell`);
  let models = 0;
  let tools = 0;
  for (const span of spans) {
    const kind = trajectoryStepKind(span.attributes ?? {});
    if (kind === "model") models++;
    if (kind === "tool") tools++;
  }
  const total = models + tools;
  const ok = total >= (a.min ?? 0) && total <= (a.max ?? SPAN_LIMITS.spans);
  return out(ok ? "pass" : "fail", `${total} trajectory steps (models: ${models}, tools: ${tools}), expected ${a.min ?? 0} to ${a.max ?? "any"}`);
}

/** `trace-span-count`: between min and max spans match. */
export function spanCountOutcome(a: { pattern: string; min?: number; max?: number; attributes?: SpanAttributeFilter }, spans: readonly EvalSpan[] | undefined): LocalOutcome {
  if (!spans) return out("inconclusive", NO_SPANS);
  const found = matchingSpans(spans, a.pattern, a.attributes);
  const what = `${found.length} span${found.length === 1 ? "" : "s"} match "${oneLine(a.pattern)}"${filterText(a.attributes)}`;
  const range = `expected ${a.min ?? 0} to ${a.max ?? "any"}`;
  const ok = (a.min === undefined || found.length >= a.min) && (a.max === undefined || found.length <= a.max);
  return out(ok ? "pass" : "fail", `${what}, ${range}${found.length ? ` (${names(found)})` : ""}`);
}

/** The nearest-rank percentile of a list of numbers (p from 0 to 100). */
function percentileOf(values: readonly number[], p: number): number {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

/** `trace-span-duration`: every matching span (or the percentile-th) took at most max milliseconds. Inconclusive when none match or have times. */
export function spanDurationOutcome(a: { pattern?: string; max: number; percentile?: number; attributes?: SpanAttributeFilter }, spans: readonly EvalSpan[] | undefined): LocalOutcome {
  if (!spans) return out("inconclusive", NO_SPANS);
  const pattern = a.pattern ?? "*";
  const found = matchingSpans(spans, pattern, a.attributes);
  const timed = found.map(span => ({ span, ms: durationMs(span) })).filter((t): t is { span: EvalSpan; ms: number } => t.ms !== undefined);
  if (!timed.length) return out("inconclusive", found.length ? `none of the ${found.length} spans matching "${oneLine(pattern)}" has a start and end time` : `no span matches "${oneLine(pattern)}"${filterText(a.attributes)}`);
  if (a.percentile !== undefined) {
    const value = percentileOf(timed.map(t => t.ms), a.percentile);
    return out(value <= a.max ? "pass" : "fail", `the ${a.percentile}th percentile of ${timed.length} matching span${timed.length === 1 ? "" : "s"} took ${Math.round(value)} ms, limit ${a.max} ms`);
  }
  const slow = timed.filter(t => t.ms > a.max).sort((x, y) => y.ms - x.ms);
  if (!slow.length) return out("pass", `all ${timed.length} matching span${timed.length === 1 ? "" : "s"} took at most ${a.max} ms (longest ${Math.round(Math.max(...timed.map(t => t.ms)))} ms)`);
  return out("fail", `${slow.length} of ${timed.length} matching spans took longer than ${a.max} ms (slowest ${oneLine(slow[0]!.span.name, 40)}: ${Math.round(slow[0]!.ms)} ms)`);
}

/** `trace-error-spans`: at most maxCount (default 0) error spans, or at most maxPercentage percent of the matching spans. */
export function errorSpansOutcome(a: { pattern?: string; maxCount?: number; maxPercentage?: number; attributes?: SpanAttributeFilter }, spans: readonly EvalSpan[] | undefined): LocalOutcome {
  if (!spans) return out("inconclusive", NO_SPANS);
  const pattern = a.pattern ?? "*";
  const found = matchingSpans(spans, pattern, a.attributes);
  if (!found.length) return out("inconclusive", `no span matches "${oneLine(pattern)}"${filterText(a.attributes)}`);
  const errors = found.filter(isErrorSpan);
  const share = (errors.length / found.length) * 100;
  const detail = `${errors.length} of ${found.length} matching spans are errors (${share.toFixed(1)}%)${errors.length ? `: ${names(errors)}` : ""}`;
  const countOk = a.maxCount !== undefined ? errors.length <= a.maxCount : a.maxPercentage !== undefined || errors.length === 0;
  const shareOk = a.maxPercentage === undefined || share <= a.maxPercentage;
  const limits = [...(a.maxCount !== undefined || a.maxPercentage === undefined ? [`at most ${a.maxCount ?? 0}`] : []), ...(a.maxPercentage !== undefined ? [`at most ${a.maxPercentage}%`] : [])].join(" and ");
  return out(countOk && shareOk ? "pass" : "fail", `${detail}; allowed ${limits}`);
}

/** An OTLP AnyValue as a plain value; arrays, maps and bytes are kept as short JSON text. */
function anyValue(value: unknown): string | number | boolean | undefined {
  if (!isObject(value)) return undefined;
  if (typeof value["stringValue"] === "string") return value["stringValue"].slice(0, SPAN_LIMITS.attributeText);
  if (typeof value["boolValue"] === "boolean") return value["boolValue"];
  if (value["intValue"] !== undefined) { const n = Number(value["intValue"]); return Number.isFinite(n) ? n : undefined; }
  if (typeof value["doubleValue"] === "number") return value["doubleValue"];
  for (const key of ["arrayValue", "kvlistValue", "bytesValue"]) if (value[key] !== undefined) return (JSON.stringify(value[key]) ?? "").slice(0, SPAN_LIMITS.attributeText);
  return undefined;
}

/** Nanoseconds since the epoch (OTLP JSON writes them as a decimal string) as milliseconds. */
function nanosToMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value / 1e6;
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value)) return undefined;
  // Split so the milliseconds keep their precision past 2^53 nanoseconds.
  const whole = value.length > 6 ? Number(value.slice(0, -6)) : 0;
  return whole + Number(value.slice(-6)) / 1e6;
}

/** Reads an OTLP/JSON export (`{ resourceSpans: [{ scopeSpans: [{ spans }] }] }`) into spans; undefined when the value has no resourceSpans. */
export function spansFromOtlp(body: unknown): EvalSpan[] | undefined {
  if (!isObject(body) || !Array.isArray(body["resourceSpans"])) return undefined;
  const spans: EvalSpan[] = [];
  for (const resource of body["resourceSpans"]) {
    const scopes = isObject(resource) && Array.isArray(resource["scopeSpans"]) ? resource["scopeSpans"] : [];
    for (const scope of scopes) {
      const list = isObject(scope) && Array.isArray(scope["spans"]) ? scope["spans"] : [];
      for (const raw of list) {
        if (spans.length >= SPAN_LIMITS.spans) return spans;
        if (!isObject(raw) || typeof raw["name"] !== "string") continue;
        const attributes: Record<string, string | number | boolean> = {};
        if (Array.isArray(raw["attributes"])) for (const attr of raw["attributes"].slice(0, SPAN_LIMITS.attributes)) {
          if (!isObject(attr) || typeof attr["key"] !== "string" || attr["key"] === "__proto__") continue;
          const value = anyValue(attr["value"]);
          if (value !== undefined) attributes[attr["key"]] = value;
        }
        const status = isObject(raw["status"]) ? raw["status"] : {};
        const code = status["code"];
        const startMs = nanosToMs(raw["startTimeUnixNano"]), endMs = nanosToMs(raw["endTimeUnixNano"]);
        spans.push({
          name: raw["name"].slice(0, SPAN_LIMITS.name),
          ...(startMs !== undefined ? { startMs } : {}), ...(endMs !== undefined ? { endMs } : {}),
          status: code === 2 || code === "STATUS_CODE_ERROR" ? "error" : code === 1 || code === "STATUS_CODE_OK" ? "ok" : "unset",
          ...(typeof status["message"] === "string" && status["message"] ? { statusMessage: status["message"].slice(0, SPAN_LIMITS.attributeText) } : {}),
          ...(Object.keys(attributes).length ? { attributes } : {}),
        });
      }
    }
  }
  return spans;
}
