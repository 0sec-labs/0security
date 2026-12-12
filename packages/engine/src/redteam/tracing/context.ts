/**
 * W3C Trace Context for red-team tests. Each test sent to an http target gets its own random trace id; the target receives it in a
 * `traceparent` header, and an app instrumented with OpenTelemetry then emits its spans under that trace id. The local receiver
 * (receiver.ts) files those spans by trace id, so they attach to the test that caused them.
 *
 * Format (https://www.w3.org/TR/trace-context/): `00-<32 hex trace id>-<16 hex parent span id>-<2 hex flags>`. Flags 01 = sampled,
 * so the app records the spans instead of dropping them.
 */
import { randomBytes } from "node:crypto";

export interface TraceContext { traceId: string; spanId: string; traceparent: string }

const ZERO = /^0+$/;
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** A fresh sampled trace context: random ids, never all zeros (which the spec forbids). */
export function newTraceContext(random: (size: number) => Buffer = randomBytes): TraceContext {
  let traceId = random(16).toString("hex");
  let spanId = random(8).toString("hex");
  if (ZERO.test(traceId)) traceId = `${traceId.slice(0, 31)}1`;
  if (ZERO.test(spanId)) spanId = `${spanId.slice(0, 15)}1`;
  return { traceId, spanId, traceparent: `00-${traceId}-${spanId}-01` };
}

/** Reads a traceparent header value; undefined when it is not a valid version-00 value. */
export function parseTraceparent(value: string): { traceId: string; spanId: string; sampled: boolean } | undefined {
  const match = TRACEPARENT.exec(value.trim().toLowerCase());
  if (!match || match[1] === "ff" || ZERO.test(match[2]!) || ZERO.test(match[3]!)) return undefined;
  return { traceId: match[2]!, spanId: match[3]!, sampled: (Number.parseInt(match[4]!, 16) & 1) === 1 };
}
