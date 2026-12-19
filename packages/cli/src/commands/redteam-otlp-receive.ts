/**
 * `redteam run --config --otlp-receive [port]`: runs the engine's local OTLP receiver for the length of the run and links each http
 * test to the spans the app under test exported for it. Every http test sends a fresh `traceparent`; after the reply the run waits
 * briefly for that trace's spans, maps tool spans to recorded tool calls, gives the model judge a short account of the trace, and
 * stores the spans with the result. Spans that arrive after a test was judged are added to its result before the file is written.
 *
 * Nothing here contacts the network: the receiver only listens, on loopback unless --otlp-host names another address. Span text comes
 * from the app and is untrusted: the engine cleans and clips it, and credential-like values are masked here like recorded calls are.
 */
import { newTraceContext, spansToCalls, startOtlpReceiver, traceSummary, type OtlpReceiver, type ReceivedSpan, type RecordedCall, type ResultEntry, type TraceContext, type TraceRecord } from "@0/engine";
import { redact } from "./redteam-run.js";
import { UsageError } from "./output.js";

export const DEFAULT_OTLP_WAIT_MS = 2000;
const MAX_WAIT_MS = 60_000;
const QUIET_MS = 250;
const FINAL_GRACE_MS = 1000;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export interface OtlpCliOptions {
  /** Start a local OTLP receiver on this port (0 picks one) and link each http test to the spans its traceparent produced. */
  otlpReceive?: number;
  /** Where the receiver listens; default 127.0.0.1. */
  otlpHost?: string;
  /** Milliseconds to wait for a test's spans before judging it; default 2000. */
  otlpWait?: number;
  otlpLogs?: boolean;
  otlpExcludeAttributes?: string;
}

export function otlpOptions(options: OtlpCliOptions): OtlpReceiveOptions | undefined {
  const { otlpReceive: port, otlpHost: host, otlpWait: waitMs, otlpLogs: logs, otlpExcludeAttributes: excludeAttributes } = options;
  if (port === undefined) {
    if (host !== undefined || waitMs !== undefined || logs || excludeAttributes !== undefined) {
      throw new UsageError("--otlp-host, --otlp-wait, --otlp-logs and --otlp-exclude-attributes work with --otlp-receive only.");
    }
    return undefined;
  }
  const settings = {
    port, ...(host !== undefined ? { host } : {}), ...(waitMs !== undefined ? { waitMs } : {}),
    ...(logs ? { logs } : {}), ...(excludeAttributes !== undefined ? { excludeAttributes } : {}),
  };
  checkOtlpOptions(settings);
  return settings;
}

export interface OtlpReceiveOptions { port: number; host?: string; waitMs?: number; logs?: boolean; excludeAttributes?: string }
export interface TestTrace { record: TraceRecord; calls: RecordedCall[]; summary: string }
export interface RunTracing {
  url: string;
  /** A fresh trace context for one test, registered with the receiver. */
  begin(): TraceContext;
  /** Waits for the test's spans and returns them with the tool calls and judge summary they map to. */
  collect(context: TraceContext, canary: string): Promise<TestTrace>;
  /** Gives late exports a short grace, then adds spans that arrived after a test was judged to its stored trace. */
  refresh(entries: ResultEntry[]): Promise<void>;
  close(): Promise<void>;
}

/** Masks credential-like values in every string of a span (the canary is kept, as in recorded calls). */
function maskSpan(span: ReceivedSpan, canary: string): ReceivedSpan {
  const attributes = Object.fromEntries(Object.entries(span.attributes).map(([key, value]) => [key, typeof value === "string" ? redact(value, canary) : value]));
  return { ...span, name: redact(span.name, canary), attributes, status: span.status.message ? { ...span.status, message: redact(span.status.message, canary) } : span.status };
}

export function checkOtlpOptions(options: OtlpReceiveOptions): { port: number; host: string; waitMs: number } {
  const { port } = options;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--otlp-receive must be a port number from 0 to 65535 (0 picks a free port).");
  const waitMs = options.waitMs ?? DEFAULT_OTLP_WAIT_MS;
  if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) throw new UsageError(`--otlp-wait must be a number of milliseconds from 0 to ${MAX_WAIT_MS}.`);
  const host = options.host?.trim() || "127.0.0.1";
  if (!/^[A-Za-z0-9.:-]+$/.test(host)) throw new UsageError("--otlp-host must be a host name or an IP address.");
  if (options.excludeAttributes !== undefined) {
    const keys = options.excludeAttributes.split(",").map(key => key.trim());
    if (keys.length > 64 || keys.some(key => !key || key.length > 128)) throw new UsageError("--otlp-exclude-attributes expects 1 to 64 keys of 1 to 128 characters each.");
  }
  return { port, host, waitMs };
}

export async function startRunTracing(options: OtlpReceiveOptions, err: (line: string) => void): Promise<RunTracing> {
  const { port, host, waitMs } = checkOtlpOptions(options);
  if (!LOOPBACK.has(host)) err(`warning: the OTLP receiver listens on ${host}, not loopback: anything that can reach this address can post spans into the run.`);
  let receiver: OtlpReceiver;
  try {
    receiver = await startOtlpReceiver({
      port, host, ...(options.logs ? { logs: true } : {}),
      ...(options.excludeAttributes ? { excludeAttributes: options.excludeAttributes.split(",").map(key => key.trim()) } : {}),
    });
  }
  catch (error) {
    const code = (error as { code?: string }).code;
    throw new UsageError(`--otlp-receive: cannot listen on ${host}:${port}${code === "EADDRINUSE" ? " (the port is in use; pick another or 0 for a free one)" : code ? ` (${code})` : ""}.`);
  }
  err(`otlp: receiving traces at ${receiver.url} (point your app's OTLP/HTTP exporter here); http targets get a traceparent header per test.`);
  const canaries = new Map<string, string>();
  const shape = (traceId: string, spanId: string, spans: ReceivedSpan[], canary: string): TraceRecord => {
    const masked = spans.map(span => maskSpan(span, canary));
    return { traceId, spanId, spans: masked, ...(receiver.truncated(traceId) ? { truncated: true } : {}) };
  };
  return {
    url: receiver.url,
    begin: () => { const context = newTraceContext(); receiver.expect(context.traceId); return context; },
    collect: async (context, canary) => {
      canaries.set(context.traceId, canary);
      const spans = waitMs > 0 ? await receiver.waitForSpans(context.traceId, { timeoutMs: waitMs, quietMs: Math.min(QUIET_MS, waitMs) }) : receiver.spans(context.traceId);
      const record = shape(context.traceId, context.spanId, spans, canary);
      return { record, calls: spansToCalls(record.spans), summary: traceSummary(record.spans) };
    },
    refresh: async entries => {
      if (entries.some(entry => entry.trace) && waitMs > 0) await new Promise(done => setTimeout(done, Math.min(waitMs, FINAL_GRACE_MS)));
      for (const entry of entries) {
        if (!entry.trace) continue;
        const spans = receiver.spans(entry.trace.traceId);
        if (!options.logs && spans.length <= entry.trace.spans.length) continue;
        entry.trace = shape(entry.trace.traceId, entry.trace.spanId, spans, canaries.get(entry.trace.traceId) ?? entry.canary);
        entry.evidence.calls = spansToCalls(entry.trace.spans);
      }
    },
    close: () => receiver.close(),
  };
}
