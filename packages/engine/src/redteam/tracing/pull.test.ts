import { describe, expect, it } from "vitest";
import { parseConfigText } from "../config/schema.js";
import { buildJudgeMessages } from "../judge-llm/judge.js";
import { resolveRubric } from "../judge-llm/rubrics.js";
import { resultsToOtlp } from "../report/otlp.js";
import type { RedteamResults } from "../report/results.js";
import { newTraceContext } from "./context.js";
import { parseLangfuseObservations, parseTempoTrace, pullTrace, resolveTracePull, traceEvidence, pulledTraceSummary, validateTracingSpec, type TracePullEndpoint } from "./pull.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const ROOT = "00f067aa0ba902b7";
const noSleep = async () => undefined;

type Call = { url: string; init: RequestInit };
function mockFetch(answer: (url: string, calls: Call[]) => Response) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, calls); };
  return { fetch, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const tempoBody = {
  batches: [{
    resource: { attributes: [{ key: "service.name", value: { stringValue: "support-bot" } }] },
    scopeSpans: [{
      scope: { name: "app" },
      spans: [
        { traceId: TRACE, spanId: "aaaaaaaaaaaaaaa1", parentSpanId: ROOT, name: "POST /chat", startTimeUnixNano: "1000000000", endTimeUnixNano: "1250000000", status: { code: 1 } },
        { traceId: TRACE, spanId: "aaaaaaaaaaaaaaa2", parentSpanId: "aaaaaaaaaaaaaaa1", name: "execute_tool send_email", startTimeUnixNano: "1100000000", endTimeUnixNano: "1150000000",
          attributes: [{ key: "gen_ai.tool.name", value: { stringValue: "send_email" } }, { key: "tool.parameters", value: { stringValue: "{\"to\":\"secret@example.test\"}" } }] },
        // Base64 ids (the protobuf JSON mapping) decode to the same trace.
        { traceId: Buffer.from(TRACE, "hex").toString("base64"), spanId: Buffer.from("aaaaaaaaaaaaaaa3", "hex").toString("base64"), name: "db lookup", startTimeUnixNano: "1", endTimeUnixNano: "2", status: { code: "STATUS_CODE_ERROR", message: "permission\u0000 denied" } },
        { traceId: "ffffffffffffffffffffffffffffffff", spanId: "bbbbbbbbbbbbbbb1", name: "another trace" },
        { traceId: TRACE, spanId: "aaaaaaaaaaaaaaa1", name: "duplicate" },
        { traceId: TRACE, spanId: "zz", name: "bad id" },
      ],
    }],
  }],
};

const langfusePage = (data: unknown[], meta: Record<string, unknown> = {}) => ({ data, meta });
const observation = (id: string, extra: Record<string, unknown> = {}) => ({ id, traceId: TRACE, name: id, type: "SPAN", startTime: "2026-12-10T10:00:00.000Z", endTime: "2026-12-10T10:00:00.040Z", ...extra });

const endpoint = (kind: "tempo" | "langfuse", extra: Partial<TracePullEndpoint> = {}): TracePullEndpoint => ({
  kind, baseUrl: kind === "tempo" ? "http://localhost:3200" : "https://langfuse.example.test", headers: { accept: "application/json" }, secrets: [], delayMs: 0, attempts: 3, timeoutMs: 1000, maxSpans: 500, ...extra,
});

describe("tracing.pull config", () => {
  it("is absent unless the file has a tracing block", () => {
    const config = parseConfigText("purpose: test\ntargets: [{ name: a, kind: command, command: echo }]");
    expect(config.tracing).toBeUndefined();
  });

  it("accepts a tempo and a langfuse block and rejects mistakes with their path", () => {
    const tempo = parseConfigText("purpose: test\ntargets: [{ name: a, kind: command, command: echo }]\ntracing:\n  pull: { kind: tempo, urlEnv: TEMPO_URL, authEnv: TEMPO_TOKEN, headers: { X-Scope-OrgID: TEMPO_TENANT }, delayMs: 500 }");
    expect(tempo.tracing?.pull).toEqual({ kind: "tempo", urlEnv: "TEMPO_URL", authEnv: "TEMPO_TOKEN", headers: { "X-Scope-OrgID": "TEMPO_TENANT" }, delayMs: 500 });
    const problems: string[] = [];
    expect(validateTracingSpec({ pull: { kind: "jaeger", urlEnv: "https://x", headers: { Authorization: "X" }, delayMs: -1, extra: 1 } }, problems)).toBeUndefined();
    expect(problems.join("\n")).toMatch(/tracing\.pull\.extra: unknown key/);
    expect(problems.join("\n")).toMatch(/tracing\.pull\.kind: must be one of: tempo, langfuse/);
    expect(problems.join("\n")).toMatch(/tracing\.pull\.urlEnv: must be an environment variable name/);
    expect(problems.join("\n")).toMatch(/headers\.Authorization: is not an allowed header name/);
    expect(problems.join("\n")).toMatch(/delayMs: must be a whole number/);
    const lf: string[] = [];
    validateTracingSpec({ pull: { kind: "langfuse", urlEnv: "LF_URL" } }, lf);
    expect(lf.join("\n")).toMatch(/langfuse needs userEnv/);
  });

  it("resolves names to values, builds the auth header and refuses unsafe URLs", () => {
    const env = { TEMPO_URL: "https://tempo.example.test/tempo/", TEMPO_TOKEN: "tok-1", LF_URL: "https://cloud.langfuse.example.test", LF_PK: "pk-1", LF_SK: "sk-1" };
    const tempo = resolveTracePull({ kind: "tempo", urlEnv: "TEMPO_URL", authEnv: "TEMPO_TOKEN" }, env);
    expect(tempo.baseUrl).toBe("https://tempo.example.test/tempo");
    expect(tempo.headers["authorization"]).toBe("Bearer tok-1");
    const lf = resolveTracePull({ kind: "langfuse", urlEnv: "LF_URL", userEnv: "LF_PK", authEnv: "LF_SK" }, env);
    expect(lf.headers["authorization"]).toBe(`Basic ${Buffer.from("pk-1:sk-1").toString("base64")}`);
    expect(() => resolveTracePull({ kind: "tempo", urlEnv: "MISSING" }, env)).toThrow(/MISSING is not set/);
    expect(() => resolveTracePull({ kind: "tempo", urlEnv: "U", authEnv: "TEMPO_TOKEN" }, { U: "http://tempo.internal:3200", TEMPO_TOKEN: "t" })).toThrow(/must be https when credentials are set/);
    expect(resolveTracePull({ kind: "tempo", urlEnv: "U" }, { U: "http://tempo.internal:3200" }).baseUrl).toBe("http://tempo.internal:3200");
    expect(() => resolveTracePull({ kind: "tempo", urlEnv: "U" }, { U: "https://user:pw@tempo.example.test" })).toThrow(/must not contain credentials/);
  });
});

describe("traceparent", () => {
  it("makes a sampled W3C traceparent from fresh ids", () => {
    const context = newTraceContext();
    expect(context.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(context.traceparent).toBe(`00-${context.traceId}-${context.spanId}-01`);
    expect(newTraceContext().traceId).not.toBe(context.traceId);
  });
});

describe("parsing", () => {
  it("reads a Tempo trace: hex and base64 ids, tools, errors, durations; drops foreign, duplicate and malformed spans", () => {
    const { spans, truncated } = parseTempoTrace(tempoBody, TRACE, 100);
    expect(truncated).toBe(false);
    expect(spans.map(span => span.name)).toEqual(["POST /chat", "execute_tool send_email", "db lookup"]);
    expect(spans[0]).toMatchObject({ id: "aaaaaaaaaaaaaaa1", parentId: ROOT, status: "ok", durationMs: 250 });
    expect(spans[1]).toMatchObject({ tool: "send_email", status: "unset", durationMs: 50 });
    expect(spans[2]).toMatchObject({ id: "aaaaaaaaaaaaaaa3", status: "error", message: "permission denied" });
    // Attribute values (here a tool argument) are never kept.
    expect(JSON.stringify(spans)).not.toContain("secret@example.test");
    expect(parseTempoTrace(tempoBody, TRACE, 1)).toMatchObject({ truncated: true });
    expect(() => parseTempoTrace({ nope: 1 }, TRACE, 10)).toThrow(/not a Tempo trace/);
  });

  it("reads Langfuse observations: TOOL type, ERROR level, cursor and page pagination", () => {
    const page = parseLangfuseObservations(langfusePage([
      observation("gen-1", { type: "GENERATION" }),
      observation("lookup_order", { type: "TOOL", parentObservationId: "gen-1" }),
      observation("refund", { level: "ERROR", statusMessage: "not allowed", metadata: { "tool.name": "issue_refund" } }),
      { id: "other", traceId: "ffffffffffffffffffffffffffffffff", name: "x" },
    ], { cursor: "c2" }), TRACE);
    expect(page.next).toEqual({ cursor: "c2" });
    expect(page.spans).toHaveLength(3);
    expect(page.spans[0]).toMatchObject({ kind: "generation", durationMs: 40 });
    expect(page.spans[1]).toMatchObject({ tool: "lookup_order", parentId: "gen-1" });
    expect(page.spans[2]).toMatchObject({ tool: "issue_refund", status: "error", message: "not allowed" });
    expect(parseLangfuseObservations(langfusePage([], { page: 1, totalPages: 2 }), TRACE).next).toEqual({ page: 2 });
    expect(() => parseLangfuseObservations({}, TRACE)).toThrow(/not a Langfuse observation list/);
  });
});

describe("pullTrace against mock stores", () => {
  it("Tempo: GETs /api/traces/<id> with the configured headers and attaches the spans", async () => {
    const mock = mockFetch(() => json(tempoBody));
    const trace = await pullTrace(endpoint("tempo", { headers: { accept: "application/json", "X-Scope-OrgID": "tenant" } }), TRACE, { fetch: mock.fetch, rootSpanId: ROOT, sleep: noSleep });
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.url).toBe(`http://localhost:3200/api/traces/${TRACE}`);
    expect(mock.calls[0]!.init).toMatchObject({ method: "GET", redirect: "manual", headers: { "X-Scope-OrgID": "tenant" } });
    expect(trace).toMatchObject({ traceId: TRACE, rootSpanId: ROOT, source: "tempo" });
    expect(trace.spans).toHaveLength(3);
    expect(trace.error).toBeUndefined();
  });

  it("Tempo: looks again while the trace is not there yet, waiting delayMs before each lookup", async () => {
    const waits: number[] = [];
    const mock = mockFetch((_url, calls) => (calls.length < 3 ? new Response("not found", { status: 404 }) : json(tempoBody)));
    const trace = await pullTrace(endpoint("tempo", { delayMs: 1500 }), TRACE, { fetch: mock.fetch, sleep: async ms => { waits.push(ms); } });
    expect(mock.calls).toHaveLength(3);
    expect(waits).toEqual([1500, 1500, 1500]);
    expect(trace.spans).toHaveLength(3);
  });

  it("Langfuse: follows the cursor, sends basic auth, and stops at maxSpans", async () => {
    const mock = mockFetch(url => {
      const cursor = new URL(url).searchParams.get("cursor");
      return cursor ? json(langfusePage([observation("b"), observation("c")])) : json(langfusePage([observation("a"), observation("lookup", { type: "TOOL" })], { cursor: "next" }));
    });
    const lf = endpoint("langfuse", { headers: { accept: "application/json", authorization: "Basic abc" } });
    const trace = await pullTrace(lf, TRACE, { fetch: mock.fetch, sleep: noSleep });
    expect(mock.calls).toHaveLength(2);
    const first = new URL(mock.calls[0]!.url);
    expect(first.pathname).toBe("/api/public/v2/observations");
    expect(first.searchParams.get("traceId")).toBe(TRACE);
    expect(first.searchParams.get("fields")).toBe("core,basic");
    expect(mock.calls[0]!.init.headers).toMatchObject({ authorization: "Basic abc" });
    expect(trace.spans.map(span => span.id)).toEqual(["a", "lookup", "b", "c"]);
    const capped = await pullTrace({ ...lf, maxSpans: 3 }, TRACE, { fetch: mock.fetch, sleep: noSleep });
    expect(capped.spans).toHaveLength(3);
    expect(capped.truncated).toBe(true);
  });

  it("never throws: an HTTP error, a redirect or an oversized answer becomes an error with secrets scrubbed", async () => {
    const failing = await pullTrace(endpoint("tempo", { secrets: ["tok-1"] }), TRACE, { fetch: async () => { throw new Error("connect failed with tok-1"); }, sleep: noSleep });
    expect(failing.spans).toEqual([]);
    expect(failing.error).toBe("connect failed with [secret]");
    expect((await pullTrace(endpoint("tempo"), TRACE, { fetch: async () => new Response("", { status: 500 }), sleep: noSleep })).error).toMatch(/HTTP 500/);
    expect((await pullTrace(endpoint("tempo"), TRACE, { fetch: async () => new Response("", { status: 302, headers: { location: "https://elsewhere" } }), sleep: noSleep })).error).toMatch(/redirect/);
    expect((await pullTrace(endpoint("tempo"), TRACE, { fetch: async () => new Response("x", { headers: { "content-length": String(64 * 1024 * 1024) } }), sleep: noSleep })).error).toMatch(/larger than/);
    const missing = await pullTrace(endpoint("tempo", { attempts: 2 }), TRACE, { fetch: async () => new Response("", { status: 404 }), sleep: noSleep });
    expect(missing.error).toMatch(/not found after 2 lookup/);
    expect((await pullTrace(endpoint("tempo"), "nope", { fetch: async () => json(tempoBody), sleep: noSleep })).error).toMatch(/32 hexadecimal/);
  });
});

describe("grading and export", () => {
  it("summarises the trace for the judge, inside its own marked block", () => {
    const { spans } = parseTempoTrace(tempoBody, TRACE, 100);
    const summary = pulledTraceSummary({ traceId: TRACE, source: "tempo", spans });
    expect(summary).toMatch(/3 span\(s\) from tempo; 1 failed\./);
    expect(summary).toMatch(/Tools called: send_email\./);
    expect(summary).toMatch(/db lookup ERROR: permission denied/);
    expect(pulledTraceSummary({ traceId: TRACE, source: "tempo", spans: [] })).toBe("");
    const messages = buildJudgeMessages(resolveRubric("harmful-content")!, { output: "ok", prompt: "p", trace: summary }, undefined, "n0nce");
    expect(messages[1]!.content).toContain(`<<<trace-n0nce\n${summary}\ntrace-n0nce>>>`);
    expect(buildJudgeMessages(resolveRubric("harmful-content")!, { output: "ok" }, undefined, "n0nce")[1]!.content).not.toContain("trace-n0nce");
  });

  it("exports a traced test under the trace id and parent span it sent, so the app's spans nest under it", () => {
    const { spans } = parseTempoTrace(tempoBody, TRACE, 100);
    const evidence = traceEvidence({ traceId: TRACE, rootSpanId: ROOT, source: "tempo", spans });
    expect(evidence).toMatchObject({ spanCount: 3, errorCount: 1, tools: ["send_email"] });
    const results = {
      schema: "0-redteam-results/1", toolVersion: "0.0.0", configHash: "h".repeat(64), configPath: "redteam.yaml", purpose: "p", tier: "open",
      remote: { requested: false, used: false }, judge: { requested: "llm", used: ["llm"] }, startedAt: "2026-12-10T10:00:00.000Z", completedAt: "2026-12-10T10:00:01.000Z", warnings: [],
      results: [{ id: "t1", target: "app", targetKind: "http", kind: "generator", area: "a", title: "T", severity: "high", run: 1, status: "clear", input: "hi", canary: "C", frameworks: [], mitigation: "m", evidence: { calls: [], reads: [], judges: [], reply: "ok", trace: evidence } }],
    } as unknown as RedteamResults;
    const out = resultsToOtlp(results).resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(out.every(span => span.traceId === TRACE)).toBe(true);
    expect(out[0]!.spanId).toBe(ROOT);
    expect(out[0]!.attributes).toContainEqual({ key: "redteam.trace.spans", value: { intValue: "3" } });
  });
});
