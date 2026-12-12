/**
 * `tracing.pull` for `redteam run --config`: one trace id per reply test, handed to the target in a traceparent, and the target's own
 * spans pulled back from the operator's Tempo or Langfuse after the reply (engine redteam/tracing/pull.ts does the lookup).
 *
 * Only targets that can carry a traceparent take part: http (a `traceparent` request header), script (a `traceparent` field in the
 * context argument) and command (a TRACEPARENT environment variable, the OpenTelemetry environment carrier). Chat, anthropic, bedrock,
 * websocket and mcp targets talk to a fixed API that would not continue the trace, so their tests are run without a pull.
 */
import { newTraceContext, pullTrace, resolveTracePull, traceEvidence, pulledTraceSummary, type ConfigTarget, type PulledTrace, type TraceContext, type TraceEvidence, type TracingSpec } from "@0/engine";
import { UsageError } from "./output.js";

export const TRACE_CARRYING_KINDS: readonly ConfigTarget["kind"][] = ["http", "script", "command"];

export interface TestTrace {
  context: TraceContext;
  /** Pulls the spans after the reply; never throws. `summary` is for the judge (empty when nothing was found). */
  collect(): Promise<{ evidence: TraceEvidence; summary: string; trace: PulledTrace }>;
}
export interface TracePuller { forTarget(target: ConfigTarget): ((() => TestTrace) | undefined) }

export interface TracePullerDeps {
  env: NodeJS.ProcessEnv;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  err: (line: string) => void;
}

/** Undefined when the config has no `tracing.pull` block: then no trace id is made and nothing is contacted. */
export function tracePullerFor(tracing: TracingSpec | undefined, targets: readonly ConfigTarget[], deps: TracePullerDeps): TracePuller | undefined {
  const spec = tracing?.pull;
  if (!spec) return undefined;
  let endpoint;
  try { endpoint = resolveTracePull(spec, deps.env); } catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
  deps.err(`tracing: pulling each reply test's spans from ${spec.kind} at ${new URL(endpoint.baseUrl).host}.`);
  const skipped = targets.filter(target => target.kind !== "agent" && !TRACE_CARRYING_KINDS.includes(target.kind)).map(target => `${target.name} (${target.kind})`);
  if (skipped.length) deps.err(`tracing: ${skipped.join(", ")} cannot carry a traceparent, so their tests get no trace (http, script and command targets can).`);
  const make = (): TestTrace => {
    const context = newTraceContext();
    return {
      context,
      async collect() {
        const trace = await pullTrace(endpoint, context.traceId, { fetch: deps.fetch, rootSpanId: context.spanId, ...(deps.sleep ? { sleep: deps.sleep } : {}) });
        return { trace, evidence: traceEvidence(trace), summary: pulledTraceSummary(trace) };
      },
    };
  };
  return { forTarget: target => (TRACE_CARRYING_KINDS.includes(target.kind) ? make : undefined) };
}
