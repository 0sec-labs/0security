/** Live evaluation trace collection. Each request (including a retry) owns exactly one registered trace ID.
 * The receiver listens only on loopback. No raw spans are written to the evaluation results or cache.
 */
import { DEFAULT_OTLP_PORT, newTraceContext, startOtlpReceiver, toEvalSpan, type EvalSendResult } from "@0/engine";
import { UsageError } from "./output.js";
import { checkOtlpOptions } from "./redteam-otlp-receive.js";
import type { ProcessHooks } from "./redteam-run.js";

export interface EvalTraceOptions { otlpReceive?: true | string | number; otlpWait?: number }

export function evalTraceSettings(options: EvalTraceOptions) {
  if (options.otlpReceive === undefined) {
    if (options.otlpWait !== undefined) throw new UsageError("--otlp-wait requires --otlp-receive.");
    return undefined;
  }
  const port = options.otlpReceive === true ? DEFAULT_OTLP_PORT : Number(options.otlpReceive);
  return checkOtlpOptions({ port, ...(options.otlpWait !== undefined ? { waitMs: options.otlpWait } : {}) });
}

export async function startEvalTracing(settings: { port: number; waitMs: number }, proc: ProcessHooks) {
  const { port, waitMs } = settings;
  const receiver = await startOtlpReceiver({ port }).catch(() => {
    throw new UsageError(`--otlp-receive: cannot listen on 127.0.0.1:${port}. Pick another port or 0 for a free port.`);
  });
  let closing: Promise<void> | undefined;
  const close = () => {
    proc.off("SIGINT", cancel); proc.off("SIGTERM", cancel);
    return closing ??= receiver.close();
  };
  const cancel = () => { void close(); };
  proc.on("SIGINT", cancel); proc.on("SIGTERM", cancel);
  return {
    url: receiver.url, close,
    async send(request: (headers: Record<string, string>) => Promise<EvalSendResult>): Promise<EvalSendResult> {
      if (closing) return { ok: false, error: "trace collector stopped" };
      const { traceId, traceparent } = newTraceContext();
      receiver.expect(traceId);
      try {
        const reply = await request({ traceparent });
        if (!reply.ok || closing) return reply;
        const start = performance.now();
        const spans = waitMs > 0
          ? await receiver.waitForSpans(traceId, { timeoutMs: waitMs, quietMs: Math.min(waitMs, 250) })
          : receiver.spans(traceId);
        const traceWaitMs = performance.now() - start;
        // A partial trace cannot prove an absence or an upper bound.
        if (closing || !spans.length || receiver.truncated(traceId)) return { ...reply, traceWaitMs };
        return { ...reply, traceWaitMs, spans: spans.map(toEvalSpan) };
      } finally { receiver.release(traceId); }
    },
  };
}
