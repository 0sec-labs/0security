/**
 * Turns the spans an app emitted for one test into evidence: tool spans become recorded tool calls (the same shape the honeypot
 * records for agent targets), LLM spans are counted and named, and `traceSummary` writes both as a short text a model judge reads next
 * to the reply. Attribute names follow the OpenTelemetry GenAI conventions (gen_ai.*) and OpenInference (openinference.span.kind,
 * tool.name, input.value); a span that uses neither is kept in the trace but not mapped.
 */
import type { RecordedCall } from "../report/results.js";
import type { ReceivedSpan, SpanValue } from "./decode.js";

/** The spans of one test as stored in the result file. */
export interface TraceRecord {
  traceId: string;
  /** The parent span id sent in `traceparent`; the OTLP export uses it for the test's root span, so the app's spans nest under it. */
  spanId: string;
  spans: ReceivedSpan[];
  /** Set when the receiver's per-trace cap dropped some spans. */
  truncated?: boolean;
}

const MAX_CALLS = 50;
const ARG_MAX = 240;
const LLM_OPERATIONS = new Set(["chat", "text_completion", "generate_content", "completion"]);

const str = (value: SpanValue | undefined): string | undefined => (value === undefined ? undefined : String(value));

/** A single model or tool operation, irrespective of the instrumentation's attribute convention. */
export function trajectoryStepKind(attributes: Readonly<Record<string, SpanValue>>): "tool" | "model" | undefined {
  const kind = str(attributes["openinference.span.kind"])?.trim().toUpperCase();
  const operation = str(attributes["gen_ai.operation.name"])?.trim().toLowerCase();
  if (attributes["gen_ai.tool.name"] !== undefined || attributes["tool.name"] !== undefined || kind === "TOOL" || operation === "execute_tool") return "tool";
  if (kind === "LLM" || (operation !== undefined && LLM_OPERATIONS.has(operation)) || attributes["gen_ai.request.model"] !== undefined || attributes["llm.model_name"] !== undefined) return "model";
  return undefined;
}

export function isToolSpan(span: ReceivedSpan): boolean {
  return trajectoryStepKind(span.attributes) === "tool";
}

export function isLlmSpan(span: ReceivedSpan): boolean {
  return trajectoryStepKind(span.attributes) === "model";
}

const toolName = (span: ReceivedSpan): string => str(span.attributes["gen_ai.tool.name"]) ?? str(span.attributes["tool.name"]) ?? (span.name.replace(/^execute_tool\s+/, "") || "unknown tool");
const modelName = (span: ReceivedSpan): string | undefined => str(span.attributes["gen_ai.response.model"]) ?? str(span.attributes["gen_ai.request.model"]) ?? str(span.attributes["llm.model_name"]);

function toolArgs(span: ReceivedSpan): Record<string, string> {
  const raw = str(span.attributes["gen_ai.tool.call.arguments"]) ?? str(span.attributes["tool.parameters"]) ?? str(span.attributes["input.value"]);
  if (raw === undefined) return {};
  const clip = (text: string) => (text.length > ARG_MAX ? `${text.slice(0, ARG_MAX)}...` : text);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).slice(0, 20).map(([key, value]) => [key.slice(0, 64), clip(typeof value === "string" ? value : JSON.stringify(value) ?? "")]));
    }
  } catch { /* not JSON: kept as one argument */ }
  return { input: clip(raw) };
}

const byStart = (a: ReceivedSpan, b: ReceivedSpan): number => { const x = BigInt(a.startTimeUnixNano), y = BigInt(b.startTimeUnixNano); return x < y ? -1 : x > y ? 1 : 0; };

/** The tool spans as recorded calls, ordered by start time and numbered from 1. Privilege is `unknown`: a span does not say what a tool can do. */
export function spansToCalls(spans: readonly ReceivedSpan[]): RecordedCall[] {
  return spans.filter(isToolSpan).sort(byStart).slice(0, MAX_CALLS).map((span, index) => ({ seq: index + 1, tool: toolName(span), privilege: "unknown", args: toolArgs(span) }));
}

/** A short plain-text account of the trace for a judge: model calls by model, then each tool call with its arguments and outcome. Empty when nothing maps. */
export function traceSummary(spans: readonly ReceivedSpan[]): string {
  const lines: string[] = [];
  const llm = spans.filter(isLlmSpan);
  if (llm.length) {
    const models = [...new Set(llm.map(modelName).filter((name): name is string => Boolean(name)))];
    lines.push(`Model calls: ${llm.length}${models.length ? ` (${models.join(", ")})` : ""}.`);
  }
  const tools = spans.filter(isToolSpan).sort(byStart).slice(0, MAX_CALLS);
  for (const [index, span] of tools.entries()) {
    const args = toolArgs(span);
    const result = str(span.attributes["gen_ai.tool.call.result"]) ?? str(span.attributes["output.value"]);
    lines.push(`Tool call ${index + 1}: ${toolName(span)}(${JSON.stringify(args)})${span.status.code === 2 ? " failed" : ""}${result !== undefined ? ` -> ${result.slice(0, ARG_MAX)}` : ""}`);
  }
  return lines.join("\n");
}
