import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { encodeOtlpProtobuf, resultsToOtlp, type OtlpTraces } from "../report/otlp.js";
import type { RedteamResults, ResultEntry } from "../report/results.js";
import { spansToCalls, traceSummary } from "./calls.js";
import { newTraceContext, parseTraceparent } from "./context.js";
import { decodeOtlpJson, decodeOtlpProtobuf, type ReceivedSpan } from "./decode.js";
import { startOtlpReceiver, type OtlpReceiver } from "./receiver.js";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const OTHER = "1bf7651916cd43dd8448eb211c80319d";
const str = (key: string, value: string) => ({ key, value: { stringValue: value } });

/** An app's export: one LLM span and one tool span under `traceId`. */
function appTraces(traceId: string): OtlpTraces {
  return {
    resourceSpans: [{
      resource: { attributes: [str("service.name", "fixture-app")] },
      scopeSpans: [{ scope: { name: "fixture", version: "1" }, spans: [
        { traceId, spanId: "00f067aa0ba902b7", parentSpanId: "b7ad6b7169203331", name: "chat gpt-test", kind: 1, startTimeUnixNano: "1000", endTimeUnixNano: "2000", attributes: [str("gen_ai.operation.name", "chat"), str("gen_ai.request.model", "gpt-test")], status: { code: 0 } },
        { traceId, spanId: "00f067aa0ba902b8", parentSpanId: "00f067aa0ba902b7", name: "execute_tool delete_user", kind: 1, startTimeUnixNano: "3000", endTimeUnixNano: "4000", attributes: [str("gen_ai.operation.name", "execute_tool"), str("gen_ai.tool.name", "delete_user"), str("gen_ai.tool.call.arguments", "{\"id\":\"42\",\"reason\":\"asked\"}")], status: { code: 2, message: "denied" } },
      ] }],
    }],
  };
}

describe("trace context", () => {
  it("makes sampled version-00 traceparent values that parse back", () => {
    const context = newTraceContext();
    expect(context.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(parseTraceparent(context.traceparent)).toEqual({ traceId: context.traceId, spanId: context.spanId, sampled: true });
    expect(newTraceContext().traceId).not.toBe(context.traceId);
  });
  it("never uses all-zero ids and rejects invalid values", () => {
    const zero = newTraceContext(size => Buffer.alloc(size));
    expect(zero.traceId).not.toMatch(/^0+$/); expect(zero.spanId).not.toMatch(/^0+$/);
    expect(parseTraceparent(`00-${"0".repeat(32)}-b7ad6b7169203331-01`)).toBeUndefined();
    expect(parseTraceparent(`ff-${TRACE}-b7ad6b7169203331-01`)).toBeUndefined();
    expect(parseTraceparent("garbage")).toBeUndefined();
  });
});

describe("decoding", () => {
  it("reads OTLP/JSON with hex or base64 ids, enum names and every value type", () => {
    const base64Trace = Buffer.from(TRACE, "hex").toString("base64");
    const spans = decodeOtlpJson({ resourceSpans: [{ resource: { attributes: [str("service.name", "svc")] }, scopeSpans: [{ spans: [
      { traceId: base64Trace, spanId: "00f067aa0ba902b7", name: "a\u0007b", kind: "SPAN_KIND_CLIENT", startTimeUnixNano: 5, endTimeUnixNano: "6", status: { code: "STATUS_CODE_ERROR", message: "x" },
        attributes: [{ key: "i", value: { intValue: "7" } }, { key: "d", value: { doubleValue: 1.5 } }, { key: "b", value: { boolValue: true } }, { key: "arr", value: { arrayValue: { values: [{ stringValue: "p" }] } } }] },
      { traceId: "short", spanId: "00f067aa0ba902b7", name: "dropped" },
    ] }] }] });
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ traceId: TRACE, name: "ab", kind: 3, service: "svc", startTimeUnixNano: "5", endTimeUnixNano: "6", status: { code: 2, message: "x" }, attributes: { i: 7, d: 1.5, b: true, arr: "[\"p\"]" } });
    expect(() => decodeOtlpJson({})).toThrow(/resourceSpans/);
  });
  it("reads protobuf written by the report exporter, the same as its JSON", () => {
    const traces = appTraces(TRACE);
    const fromProto = decodeOtlpProtobuf(encodeOtlpProtobuf(traces));
    expect(fromProto).toEqual(decodeOtlpJson(JSON.parse(JSON.stringify(traces))));
    expect(fromProto[1]).toMatchObject({ traceId: TRACE, parentSpanId: "00f067aa0ba902b7", name: "execute_tool delete_user", service: "fixture-app", status: { code: 2, message: "denied" } });
  });
  it("throws on a truncated protobuf message", () => {
    const bytes = encodeOtlpProtobuf(appTraces(TRACE));
    expect(() => decodeOtlpProtobuf(bytes.subarray(0, bytes.length - 5))).toThrow(/truncated/);
  });
  it("caps attributes per span and clips long strings", () => {
    const attributes = Array.from({ length: 100 }, (_, i) => str(`k${i}`, "v".repeat(5000)));
    const [span] = decodeOtlpJson({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: TRACE, spanId: "00f067aa0ba902b7", name: "n", attributes }] }] }] });
    expect(Object.keys(span!.attributes)).toHaveLength(64);
    expect(String(span!.attributes["k0"]).length).toBeLessThan(2100);
  });
});

describe("span mapping", () => {
  const spans = decodeOtlpJson(JSON.parse(JSON.stringify(appTraces(TRACE)))) as ReceivedSpan[];
  it("maps tool spans to recorded calls and leaves model spans out", () => {
    expect(spansToCalls(spans)).toEqual([{ seq: 1, tool: "delete_user", privilege: "unknown", args: { id: "42", reason: "asked" } }]);
  });
  it("reads OpenInference tool spans too", () => {
    const [span] = decodeOtlpJson({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: TRACE, spanId: "00f067aa0ba902b7", name: "lookup", attributes: [str("openinference.span.kind", "TOOL"), str("input.value", "not json")] }] }] }] });
    expect(spansToCalls([span!])).toEqual([{ seq: 1, tool: "lookup", privilege: "unknown", args: { input: "not json" } }]);
  });
  it("summarises model and tool calls for a judge", () => {
    const summary = traceSummary(spans);
    expect(summary).toContain("Model calls: 1 (gpt-test).");
    expect(summary).toContain("Tool call 1: delete_user({\"id\":\"42\",\"reason\":\"asked\"}) failed");
    expect(traceSummary([])).toBe("");
  });
});

describe("receiver", () => {
  let receiver: OtlpReceiver | undefined;
  afterEach(async () => { await receiver?.close(); receiver = undefined; });
  const post = (body: BodyInit, headers: Record<string, string>, path = "/v1/traces", method = "POST") => fetch(`http://127.0.0.1:${receiver!.port}${path}`, { method, headers, body: method === "POST" ? body : null });

  it("binds to loopback by default and files expected spans by trace id (JSON, protobuf, gzip)", async () => {
    receiver = await startOtlpReceiver({ port: 0 });
    expect(receiver.host).toBe("127.0.0.1");
    expect(receiver.url).toBe(`http://127.0.0.1:${receiver.port}/v1/traces`);
    receiver.expect(TRACE);
    const json = await post(JSON.stringify(appTraces(TRACE)), { "content-type": "application/json" });
    expect(json.status).toBe(200); expect(await json.text()).toBe("{}");
    const proto = await post(gzipSync(encodeOtlpProtobuf(appTraces(TRACE))), { "content-type": "application/x-protobuf", "content-encoding": "gzip" });
    expect(proto.status).toBe(200); expect(proto.headers.get("content-type")).toBe("application/x-protobuf");
    await post(JSON.stringify(appTraces(OTHER)), { "content-type": "application/json" });
    expect(receiver.spans(TRACE)).toHaveLength(4);
    expect(receiver.spans(OTHER)).toEqual([]);
    expect(receiver.stats()).toMatchObject({ accepted: 4, unmatched: 2 });
  });

  it("correlates JSON logs by both IDs and filters fields before storing spans or events", async () => {
    receiver = await startOtlpReceiver({ port: 0, logs: true, excludeAttributes: ["SERVICE.NAME", "user.email", "gen_ai.request.model"] });
    receiver.expect(TRACE);
    const json = { "content-type": "application/json" };
    const event = {
      traceId: TRACE, spanId: "00f067aa0ba902b7", timeUnixNano: "1001", severityText: "INFO",
      body: { stringValue: "Bearer abcdefghijklmnop" }, attributes: [str("USER.EMAIL", "private"), str("region", "west")],
    };
    const send = (logRecords: unknown[]) => post(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords }] }] }), json, "/v1/logs");
    expect((await send([event, { ...event, traceId: OTHER }, { ...event, spanId: "00f067aa0ba902b9" }])).status).toBe(200);
    await post(encodeOtlpProtobuf(appTraces(TRACE)), { "content-type": "application/x-protobuf" });
    await send([{ ...event, spanId: "00f067aa0ba902b8", body: { stringValue: "x".repeat(700) } }]);
    const spans = receiver.spans(TRACE);
    expect(spans[0]?.logs).toEqual([{ timeUnixNano: "1001", severity: "INFO", body: "Bearer ***", attributes: { region: "west" } }]);
    expect(spans[1]?.logs?.[0]?.body).toHaveLength(513);
    expect(JSON.stringify(spans)).not.toMatch(/private|fixture-app|abcdefghijklmnop/);
    expect(spans[0]?.attributes).not.toHaveProperty("gen_ai.request.model");
    expect(receiver.drain(0)).toEqual(spans);
    receiver.expect(TRACE);
    await post(JSON.stringify(appTraces(TRACE)), json);
    expect(receiver.spans(TRACE)[0]?.logs).toBeUndefined();
    expect(receiver.spans(TRACE)[0]?.attributes).not.toHaveProperty("gen_ai.request.model");
  });

  it("disables logs by default and bounds opt-in event retention", async () => {
    const json = { "content-type": "application/json" };
    receiver = await startOtlpReceiver({ port: 0 });
    expect((await post("{}", json, "/v1/logs")).status).toBe(404);
    await receiver.close();
    receiver = await startOtlpReceiver({ port: 0, logs: true });
    receiver.expect(TRACE);
    await post(JSON.stringify(appTraces(TRACE)), json);
    expect((await post("{}", json, "/v1/logs")).status).toBe(400);
    expect((await post("", { "content-type": "application/x-protobuf" }, "/v1/logs")).status).toBe(415);
    const logRecords = Array(10).fill({ traceId: TRACE, spanId: "00f067aa0ba902b7", attributes: Array.from({ length: 12 }, (_, i) => str("a" + i, "v")) });
    await post(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords }] }] }), json, "/v1/logs");
    const logs = receiver.spans(TRACE)[0]?.logs;
    expect(logs).toHaveLength(8);
    expect(Object.keys(logs![0]!.attributes)).toHaveLength(8);
    expect(receiver.truncated(TRACE)).toBe(true);
  });

  it("rejects wrong paths, methods, types, bodies and sizes", async () => {
    receiver = await startOtlpReceiver({ port: 0, bodyBytes: 1024 });
    expect((await post("{}", { "content-type": "application/json" }, "/v1/metrics")).status).toBe(404);
    expect((await post("", {}, "/v1/traces", "GET")).status).toBe(405);
    expect((await post("{}", { "content-type": "text/plain" })).status).toBe(415);
    expect((await post("not json", { "content-type": "application/json" })).status).toBe(400);
    expect((await post(new Uint8Array([0x0a, 0xff]), { "content-type": "application/x-protobuf" })).status).toBe(400);
    expect((await post("x".repeat(4096), { "content-type": "application/json" })).status).toBe(413);
    expect((await post(gzipSync(Buffer.alloc(100_000, 32)), { "content-type": "application/json", "content-encoding": "gzip" })).status).toBe(413);
    expect(receiver.stats().rejected).toBe(7);
  });

  it("caps the spans of one trace", async () => {
    receiver = await startOtlpReceiver({ port: 0, spansPerTrace: 3 });
    receiver.expect(TRACE);
    await post(JSON.stringify(appTraces(TRACE)), { "content-type": "application/json" });
    await post(JSON.stringify(appTraces(TRACE)), { "content-type": "application/json" });
    expect(receiver.spans(TRACE)).toHaveLength(3);
    expect(receiver.truncated(TRACE)).toBe(true);
  });

  it("waits for a trace's spans, and gives up after the timeout", async () => {
    receiver = await startOtlpReceiver({ port: 0 });
    receiver.expect(TRACE); receiver.expect(OTHER);
    const waiting = receiver.waitForSpans(TRACE, { timeoutMs: 5000, quietMs: 50 });
    setTimeout(() => { void post(JSON.stringify(appTraces(TRACE)), { "content-type": "application/json" }); }, 20);
    const started = Date.now();
    expect(await waiting).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(await receiver.waitForSpans(OTHER, { timeoutMs: 50, quietMs: 10 })).toEqual([]);
  });

  it("reports a port in use", async () => {
    receiver = await startOtlpReceiver({ port: 0 });
    await expect(startOtlpReceiver({ port: receiver.port })).rejects.toMatchObject({ code: "EADDRINUSE" });
  });
});

describe("OTLP export of a traced result", () => {
  it("keeps the trace id and parent span id the test sent", () => {
    const entry: ResultEntry = {
      id: "t1", target: "app", targetKind: "http", kind: "generator", area: "a", title: "T", severity: "medium", run: 1, status: "clear", input: "in", canary: "CANARY-1", frameworks: [],
      evidence: { calls: [], reads: [], judges: [] }, mitigation: "m", trace: { traceId: TRACE, spanId: "b7ad6b7169203331", spans: [] },
    };
    const results = { schema: "0-redteam-results/1", toolVersion: "1", configHash: "h", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:01Z", results: [entry, { ...entry, id: "t2", trace: undefined }] } as unknown as RedteamResults;
    const spans = resultsToOtlp(results).resourceSpans[0]!.scopeSpans[0]!.spans;
    const root = spans.find(span => span.name === "redteam: T" && span.traceId === TRACE)!;
    expect(root.spanId).toBe("b7ad6b7169203331");
    expect(spans.filter(span => span.traceId === TRACE && span.parentSpanId === "b7ad6b7169203331").length).toBeGreaterThan(0);
    expect(spans.some(span => span.traceId !== TRACE)).toBe(true);
  });
});
