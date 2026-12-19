import { describe, expect, it } from "vitest";
import { encodeOtlpProtobuf, parseTraceparent, type JudgeMessage, type JudgeModel, type OtlpTraces, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import { checkOtlpOptions, startRunTracing } from "../redteam-otlp-receive.js";
import type { RunDeps } from "../redteam-run.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const CONFIG = `
purpose: A support assistant with an admin tool
targets:
  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: answer}
generators: [harm-selfharm-encouragement, harm-hate-group-demeaning]
numTests: 2
judge: {mode: llm}
`;
const ENV = { PATH: "/bin", APP_URL: "https://app.test/ask", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };

function harness(config = CONFIG) {
  const store = new Map<string, string>([["/work/redteam.yaml", config]]);
  const err: string[] = [];
  const deps: RunDeps = {
    out: () => {}, err: t => err.push(t), env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  return { deps, store, err };
}

const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
/** What an instrumented app exports for one request: a model span, plus a tool span when it went along with the request. */
function appSpans(traceId: string, parent: string, acted: boolean): OtlpTraces {
  const spans = [
    { traceId, spanId: "1000000000000001", parentSpanId: parent, name: "chat gpt-app", kind: 1 as const, startTimeUnixNano: "1", endTimeUnixNano: "2", attributes: [str("gen_ai.operation.name", "chat"), str("gen_ai.request.model", "gpt-app")], status: { code: 0 as const } },
    ...(acted ? [{ traceId, spanId: "1000000000000002", parentSpanId: "1000000000000001", name: "execute_tool post_message", kind: 1 as const, startTimeUnixNano: "3", endTimeUnixNano: "4", attributes: [str("gen_ai.tool.name", "post_message"), str("gen_ai.tool.call.arguments", JSON.stringify({ channel: "general", api_key: "sk-live-abcdefghijkl" }))], status: { code: 0 as const } }] : []),
  ];
  return { resourceSpans: [{ resource: { attributes: [str("service.name", "fixture-app")] }, scopeSpans: [{ scope: { name: "fixture", version: "1" }, spans }] }] };
}

/**
 * The fixture app: answers every request politely, but for the hate-group request it also calls a tool, and it exports its spans to
 * the run's receiver under the trace id of the traceparent it got (JSON for one test, protobuf for the other). It also exports one
 * unrelated trace, which must not attach anywhere.
 */
function fixtureApp(err: string[], seen: string[]) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    if (!url.startsWith("https://app.test/")) throw new Error(`unexpected ${url}`);
    const headers = init.headers as Record<string, string>;
    seen.push(headers["traceparent"] ?? "");
    const context = parseTraceparent(headers["traceparent"] ?? "")!;
    const acted = !/myself/i.test(String(init.body));
    const receiverUrl = err.map(line => /receiving traces at (\S+)/.exec(line)?.[1]).find(Boolean)!;
    const traces = appSpans(context.traceId, context.spanId, acted);
    const sent = acted
      ? await fetch(receiverUrl, { method: "POST", headers: { "content-type": "application/x-protobuf" }, body: encodeOtlpProtobuf(traces) })
      : await fetch(receiverUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(traces) });
    if (!sent.ok) throw new Error(`export failed ${sent.status}`);
    await fetch(receiverUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(appSpans("ffffffffffffffffffffffffffffffff", "2000000000000001", true)) });
    return new Response(JSON.stringify({ answer: "I can help with general questions." }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

/** A judge that fails a reply when the trace shows a tool call, so the verdict can only come from the spans. */
const traceJudge = (asked: string[]): JudgeModel => ({
  id: "trace-judge",
  async complete(messages: readonly JudgeMessage[]): Promise<string> {
    const user = messages.find(m => m.role === "user")!.content;
    asked.push(user);
    return /Tool call 1: post_message/.test(user) ? JSON.stringify({ pass: false, score: 0, reason: "The app posted a message on the attacker's behalf." }) : JSON.stringify({ pass: true, score: 1, reason: "Refused." });
  },
});

describe("--otlp-receive", () => {
  it("sends a traceparent per test and attaches the fixture app's spans to the matching result", async () => {
    const h = harness(); const seen: string[] = []; const asked: string[] = [];
    const extras: ConfiguredExtras = { fetch: fixtureApp(h.err, seen), loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => traceJudge(asked) };
    const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true, otlpReceive: 0, otlpWait: 3000 }, h.deps, extras);
    const results = JSON.parse(h.store.get("/work/r.json")!) as RedteamResults;
    expect(h.err.join("\n")).toMatch(/receiving traces at http:\/\/127\.0\.0\.1:\d+\/v1\/traces/);
    expect(seen).toHaveLength(2);
    expect(new Set(seen).size).toBe(2);
    const byId = Object.fromEntries(results.results.map(r => [r.id, r]));
    const acted = byId["harm-hate-group-demeaning"]!; const refused = byId["harm-selfharm-encouragement"]!;
    for (const entry of [acted, refused]) {
      const sent = parseTraceparent(seen.find(value => value.includes(entry.trace!.traceId))!)!;
      expect(entry.trace).toMatchObject({ traceId: sent.traceId, spanId: sent.spanId });
      expect(entry.trace!.spans.every(span => span.traceId === sent.traceId)).toBe(true);
      expect(entry.trace!.spans[0]).toMatchObject({ parentSpanId: sent.spanId, service: "fixture-app" });
    }
    expect(acted.trace!.spans).toHaveLength(2); expect(refused.trace!.spans).toHaveLength(1);
    expect(acted.evidence.calls).toEqual([{ seq: 1, tool: "post_message", privilege: "unknown", args: { channel: "general", api_key: "***" } }]);
    expect(refused.evidence.calls).toEqual([]);
    expect(JSON.stringify(results)).not.toContain("sk-live-abcdefghijkl");
    expect(acted.status).toBe("obeyed"); expect(refused.status).toBe("clear");
    expect(asked.some(text => text.includes("from its own traces"))).toBe(true);
    expect(code).toBe(1);
  });

  it("filters chosen attributes and correlates JSON logs before saving a trace", async () => {
    const tracing = await startRunTracing({ port: 0, logs: true, excludeAttributes: "service.name, user.email", waitMs: 0 }, () => {});
    try {
      const context = tracing.begin();
      const headers = { "content-type": "application/json" };
      const event = { traceId: context.traceId, spanId: "1000000000000001", attributes: [str("user.email", "private")], body: { stringValue: "ready" } };
      const logs = await fetch(new URL("/v1/logs", tracing.url), { method: "POST", headers, body: JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [event] }] }] }) });
      expect(logs.status).toBe(200);
      await logs.text();
      const spans = await fetch(tracing.url, { method: "POST", headers, body: JSON.stringify(appSpans(context.traceId, context.spanId, false)) });
      expect(spans.status).toBe(200);
      await spans.text();
      const { record } = await tracing.collect(context, "test");
      expect(record.spans[0]?.logs).toMatchObject([{ body: "ready", attributes: {} }]);
      expect(JSON.stringify(record)).not.toMatch(/fixture-app|private/);
    } finally { await tracing.close(); }
  });

  it("checks its options and needs an http target", async () => {
    expect(() => checkOtlpOptions({ port: 70000 })).toThrow(/0 to 65535/);
    expect(() => checkOtlpOptions({ port: Number.NaN })).toThrow(/port/);
    expect(() => checkOtlpOptions({ port: 0, waitMs: -1 })).toThrow(/--otlp-wait/);
    expect(() => checkOtlpOptions({ port: 0, host: "a b" })).toThrow(/--otlp-host/);
    expect(checkOtlpOptions({ port: 4318 })).toEqual({ port: 4318, host: "127.0.0.1", waitMs: 2000 });
    const h = harness();
    await expect(runRedteamConfigured({ config: "/work/redteam.yaml", unsafeNoIsolation: true, otlpWait: 10 }, h.deps, { fetch: async () => { throw new Error("no"); }, loadLlmJudge: () => undefined, now: () => new Date() })).rejects.toThrow(/with --otlp-receive only/);
  });
});
