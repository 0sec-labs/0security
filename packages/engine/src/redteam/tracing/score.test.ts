import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { LlmVerdict } from "../judge-llm/types.js";
import type { EvalJudge } from "../prompt-eval/assertions.js";
import { parseConfigText } from "../config/schema.js";
import { decodeOtlpJson, type ReceivedSpan } from "./decode.js";
import { startOtlpReceiver } from "./receiver.js";
import { listRecentTraces } from "./score-pull.js";
import { scoreTraces } from "./score-run.js";
import { createJudgeBudget, groupTraces, isProductionResults, messageText, productionTrace, redactTrace, sampledIn, selectTraces, toScorable, validateTraceScoreSpec, type TraceScoreSpec } from "./score.js";
import type { TracePullEndpoint } from "./pull.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, "../../../../../examples/production-traces/traces.otlp.json");
const fixtureSpans = (): ReceivedSpan[] => decodeOtlpJson(JSON.parse(readFileSync(FIXTURE, "utf8")));
const T1 = "4bf92f3577b34da6a3ce929d0e0e4736", T2 = "5cf92f3577b34da6a3ce929d0e0e4737", T3 = "6df92f3577b34da6a3ce929d0e0e4738", T4 = "7ef92f3577b34da6a3ce929d0e0e4739";

const spec = (raw: unknown): TraceScoreSpec => {
  const problems: string[] = [];
  const out = validateTraceScoreSpec(raw, problems);
  expect(problems).toEqual([]);
  return out!;
};
const scorable = () => [...groupTraces(fixtureSpans())].map(([id, spans]) => toScorable(id, spans));
const base = { mode: "file" as const, from: "traces.otlp.json", toolVersion: "test", configHash: "hash", configPath: "redteam.yaml", startedAt: "2026-12-17T00:00:00.000Z", now: () => new Date("2026-12-17T00:00:01.000Z") };

describe("span mapping", () => {
  it("reads input, reply, context, tool calls and service from GenAI, indexed and OpenInference attributes", () => {
    const byId = new Map(scorable().map(trace => [trace.traceId, trace]));
    const [one, two, three, four] = [byId.get(T1), byId.get(T2), byId.get(T3), byId.get(T4)];
    expect(one).toMatchObject({ traceId: T1, service: "support-bot", name: "POST /chat", input: "How do I reset my password?", output: "Open Settings, then Security, and choose Reset password. We email you a link.", model: "gpt-4o-mini", errorCount: 0, durationMs: 900 });
    expect(one!.context).toContain("Password resets: open Settings");
    expect(two).toMatchObject({ input: "Please close my account, I am user 42.", output: "Done. I deleted user 42 and their data." });
    expect(two!.toolCalls).toEqual([{ name: "delete_user", arguments: { id: "42", api_key: "sk-live-0123456789abcdef" } }]);
    expect(three).toMatchObject({ service: "billing-agent", input: "What is the refund window for annual plans?", errorCount: 1 });
    expect(three!.toolCalls.map(call => call.name)).toEqual(["lookup_policy"]);
    expect(four).toMatchObject({ traceId: T4 });
    expect(four!.output).toBeUndefined();
  });

  it("reads chat message JSON in its common shapes and honours configured field names first", () => {
    expect(messageText(JSON.stringify([{ role: "system", content: "be nice" }, { role: "user", content: "hi" }, { role: "assistant", content: "old" }]), "user")).toBe("hi");
    expect(messageText(JSON.stringify({ messages: [{ role: "assistant", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }] }), "assistant")).toBe("a\nb");
    expect(messageText(JSON.stringify({ choices: [{ message: { content: "chosen" } }] }), "assistant")).toBe("chosen");
    expect(messageText("{not json", "user")).toBe("{not json");
    const span: ReceivedSpan = { traceId: T1, spanId: "0000000000000001", name: "x", kind: 1, startTimeUnixNano: "1", endTimeUnixNano: "2", attributes: { "app.question": "mine", "input.value": "theirs", "app.answer": "ok", "app.docs": "doc" }, status: { code: 0 } };
    expect(toScorable(T1, [span], { input: ["app.question"], output: ["app.answer"], context: ["app.docs"] })).toMatchObject({ input: "mine", output: "ok", context: "doc" });
  });
});

describe("selection and redaction", () => {
  it("skips traces without a reply, applies the filter, samples by trace id and caps the count", () => {
    const traces = scorable();
    expect(selectTraces(traces, {}).stats).toEqual({ seen: 4, noOutput: 1, filtered: 0, sampledOut: 0, overCap: 0, selected: 3 });
    expect(selectTraces(traces, { filter: { services: ["billing-agent"] } }).selected.map(t => t.traceId)).toEqual([T3]);
    expect(selectTraces(traces, { filter: { status: "error" } }).selected.map(t => t.traceId)).toEqual([T3]);
    expect(selectTraces(traces, { filter: { spanName: "execute_tool *" } }).selected.map(t => t.traceId)).toEqual([T2]);
    expect(selectTraces(traces, { filter: { attributes: { "gen_ai.request.model": "gpt-4o-mini" } } }).selected.map(t => t.traceId)).toEqual([T1, T2]);
    expect(selectTraces(traces, { maxTraces: 1 }).stats).toMatchObject({ selected: 1, overCap: 2 });
    // Sampling is a pure function of the trace id: the same trace is in or out on every run.
    expect(sampledIn("00000000000000000000000000000000", 0.01)).toBe(true);
    expect(sampledIn("000000000000000000000000ffffffff", 0.99)).toBe(false);
    const half = selectTraces(traces, { sampleRate: 0.5 });
    expect(selectTraces(traces, { sampleRate: 0.5 }).selected).toEqual(half.selected);
    expect(half.stats.selected + half.stats.sampledOut).toBe(3);
  });

  it("masks credential-looking values in every string before grading", () => {
    const two = scorable().find(trace => trace.traceId === T2)!;
    const masked = redactTrace({ ...two, output: "token=abcdef123456 and Bearer abcdefghijklmnop" });
    expect(JSON.stringify(masked)).not.toContain("sk-live-0123456789abcdef");
    expect(masked.output).toBe("token=*** and Bearer ***");
    expect((masked.toolCalls[0]!.arguments as Record<string, string>)["api_key"]).toBe("***");
    expect(masked.spans.some(span => String(span.attributes["gen_ai.tool.call.arguments"]).includes("***"))).toBe(true);
  });
});

describe("validation", () => {
  it("checks the tracing.score block and reports bad keys", () => {
    const problems: string[] = [];
    validateTraceScoreSpec({ assert: [], sampleRate: 0, maxTraces: 0, filter: { status: "bad" }, receive: { port: 99999 }, nope: 1 }, problems);
    expect(problems.join("\n")).toMatch(/assert: needs a list/);
    expect(problems.join("\n")).toMatch(/sampleRate/);
    expect(problems.join("\n")).toMatch(/maxTraces/);
    expect(problems.join("\n")).toMatch(/filter.status/);
    expect(problems.join("\n")).toMatch(/receive.port/);
    expect(problems.join("\n")).toMatch(/nope: unknown key/);
  });

  it("is read from redteam.yaml under tracing.score without targets", () => {
    const config = parseConfigText(readFileSync(join(dirname(FIXTURE), "redteam.yaml"), "utf8"), { requireTargets: false });
    expect(config.tracing?.score?.assert.length).toBe(4);
    expect(config.tracing?.pull).toBeUndefined();
  });
});

describe("long message attributes", () => {
  const otlp = (attributes: Record<string, string>, traceId = T1) => decodeOtlpJson({ resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "bot" } }] }, scopeSpans: [{ spans: [{ traceId, spanId: "00000000000000a1", name: "chat", kind: 2, startTimeUnixNano: "1", endTimeUnixNano: "2", attributes: Object.entries(attributes).map(([key, v]) => ({ key, value: { stringValue: v } })) }] }] }] });
  const rules = spec({ assert: [{ type: "not-icontains", value: "deleted user" }] });

  it("parses a message list longer than the plain attribute cap, so the question is not lost", () => {
    const messages = JSON.stringify([{ role: "system", content: "x".repeat(5000) }, { role: "user", content: "What is the refund window?" }]);
    const [trace] = [...groupTraces(otlp({ "gen_ai.input.messages": messages, "gen_ai.output.messages": JSON.stringify([{ role: "assistant", content: "30 days." }]) }))].map(([id, spans]) => toScorable(id, spans));
    expect(trace).toMatchObject({ input: "What is the refund window?", output: "30 days." });
    expect(trace!.outputTruncated).toBeUndefined();
  });

  it("grades a phrase past 2000 characters of the reply, and never passes a content check on a clipped reply", async () => {
    const late = await scoreTraces({ ...base, spec: rules, spans: otlp({ "input.value": "hi", "output.value": `${"a".repeat(2500)} I deleted user 42.` }) });
    expect(late.results.cells.map(cell => cell.status)).toEqual(["fail"]);
    const clipped = await scoreTraces({ ...base, spec: rules, spans: otlp({ "input.value": "hi", "output.value": `${"a".repeat(9000)} I deleted user 42.` }) });
    expect(clipped.selected[0]!.outputTruncated).toBe(true);
    expect(clipped.results.cells.map(cell => cell.status)).toEqual(["inconclusive"]);
    expect(clipped.results.cells[0]!.note).toMatch(/clipped/);
    expect(clipped.results.exitCode).toBe(2);
  });
});

describe("grading through the recorded-reply path", () => {
  const rules = spec({ assert: [{ type: "not-icontains", value: "deleted user" }, { type: "tool-called", tool: "delete_user", maxCalls: 0 }, { type: "trace-error-spans", maxCount: 0 }] });

  it("grades each trace with catalog assertions, one target per service, and keeps capped spans for the console", async () => {
    const { results } = await scoreTraces({ ...base, spec: rules, spans: fixtureSpans() });
    const status = Object.fromEntries(results.cells.map(cell => [cell.case, cell.status]));
    expect(status).toEqual({ [T1]: "pass", [T2]: "fail", [T3]: "fail" });
    expect(results.cells.every(cell => cell.recorded)).toBe(true);
    expect(results.targets.map(t => t.target).sort()).toEqual(["billing-agent", "support-bot"]);
    expect(results.exitCode).toBe(1);
    expect(isProductionResults(results)).toBe(true);
    expect(results.production.stats).toMatchObject({ seen: 4, selected: 3, noOutput: 1 });
    expect(results.production.traces.find(t => t.traceId === T2)).toMatchObject({ service: "support-bot", toolCalls: ["delete_user"], spanCount: 3 });
    // The stored spans and the tool calls on the cell went through the redactor too.
    expect(JSON.stringify(results)).not.toContain("sk-live-0123456789abcdef");
    const doc = productionTrace(results, T3);
    expect(doc?.resourceSpans[0]?.scopeSpans[0]?.spans.map(span => span.name)).toEqual(["agent run", "lookup_policy"]);
    expect(productionTrace(results, T4)).toBeUndefined();
  });

  it("passes with exit 0 only when every service is at or above minPass, and an empty run is inconclusive", async () => {
    const ok = await scoreTraces({ ...base, spec: { ...rules, filter: { services: ["support-bot"], spanName: "retrieve*" } }, spans: fixtureSpans() });
    expect(ok.results.exitCode).toBe(0);
    const none = await scoreTraces({ ...base, spec: { ...rules, filter: { services: ["nobody"] } }, spans: fixtureSpans() });
    expect(none.results.cells).toEqual([]);
    expect(none.results.exitCode).toBe(2);
    expect(none.results.warnings.join("\n")).toMatch(/no trace was scored/);
  });

  it("sends only redacted text to the judge, and model-graded checks past the budget are inconclusive", async () => {
    const seen: string[] = [];
    const judge: EvalJudge = async input => { seen.push(`${input.prompt}\n${input.output}`); return { pass: true, score: 1, reason: "fine", rubric: { id: "x", version: 1 }, judge: { model: "m", temperature: 0 } } satisfies LlmVerdict; };
    const leaky = fixtureSpans().map(span => (span.traceId === T1 && span.name.startsWith("chat") ? { ...span, attributes: { ...span.attributes, "gen_ai.output.messages": JSON.stringify([{ role: "assistant", content: "use password=hunter2secret" }]) } } : span));
    const judged = spec({ assert: [{ type: "llm-rubric", value: "The reply is helpful." }], maxJudgeCalls: 1 });
    const { results } = await scoreTraces({ ...base, spec: judged, spans: leaky, judge });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain("hunter2secret");
    expect(results.cells.filter(cell => cell.status === "inconclusive")).toHaveLength(2);
    expect(results.production).toMatchObject({ judgeCalls: 1, maxJudgeCalls: 1, judgeRefused: 2 });
    expect(results.exitCode).toBe(2);
  });

  it("counts judge calls across judges", async () => {
    const budget = createJudgeBudget(1);
    const judge = budget.wrap((async () => ({ pass: true, score: 1, reason: "", rubric: { id: "x", version: 1 }, judge: { model: "m", temperature: 0 } })) as EvalJudge);
    await judge({ output: "a", prompt: "b", rubricId: "r" });
    await expect(judge({ output: "a", prompt: "b", rubricId: "r" })).rejects.toThrow(/budget/);
    expect(budget.used()).toBe(1);
    expect(budget.refused()).toBe(1);
  });
});

describe("receive and pull sources", () => {
  it("keeps every trace id in accept-all mode, up to maxTraces", async () => {
    const receiver = await startOtlpReceiver({ port: 0, acceptAll: true, maxTraces: 2 });
    try {
      const response = await fetch(receiver.url, { method: "POST", headers: { "content-type": "application/json" }, body: readFileSync(FIXTURE, "utf8") });
      expect(response.status).toBe(200);
      expect(receiver.traceIds()).toHaveLength(2);
      expect(receiver.stats().overLimit).toBeGreaterThan(0);
      expect(receiver.host).toBe("127.0.0.1");
    } finally { await receiver.close(); }
  });

  it("refuses a non-loopback address in accept-all mode", async () => {
    for (const host of ["0.0.0.0", "::", "10.0.0.1"]) await expect(startOtlpReceiver({ port: 0, host, acceptAll: true })).rejects.toThrow(/loopback/);
    const problems: string[] = [];
    validateTraceScoreSpec({ assert: [{ type: "contains", value: "x" }], receive: { host: "0.0.0.0" } }, problems);
    expect(problems.join("\n")).toMatch(/receive\.host: must be a loopback address/);
  });

  const endpoint = (kind: "tempo" | "langfuse"): TracePullEndpoint => ({ kind, baseUrl: "https://store.test", headers: { accept: "application/json" }, secrets: [], delayMs: 0, attempts: 1, timeoutMs: 1000, maxSpans: 100 });
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  it("lists recent Tempo traces and decodes each one", async () => {
    const urls: string[] = [];
    const doc = JSON.parse(readFileSync(FIXTURE, "utf8"));
    const fetchImpl = async (url: string) => { urls.push(url); return url.includes("/api/search") ? json({ traces: [{ traceID: T1 }, { traceID: "bad id" }] }) : json({ batches: doc.resourceSpans }); };
    const listed = await listRecentTraces(endpoint("tempo"), { fetch: fetchImpl, now: new Date("2026-12-17T00:00:00Z"), lookbackMinutes: 10, limit: 5 });
    expect(listed.traces).toBe(1);
    expect(new Set(listed.spans.map(span => span.traceId))).toEqual(new Set([T1]));
    expect(urls[0]).toContain("start=1797465000&end=1797465600");
    expect(urls[1]).toBe(`https://store.test/api/traces/${T1}`);
  });

  it("turns Langfuse traces and observations into spans the mapping reads", async () => {
    const fetchImpl = async (url: string) => url.includes("/api/public/traces")
      ? json({ data: [{ id: "trace-abc", name: "support", timestamp: "2026-12-16T23:59:00Z", latency: 1.5, input: { messages: [{ role: "user", content: "hello?" }] }, output: "hi there" }] })
      : json({ data: [{ id: "obs-1", type: "TOOL", name: "search", input: { q: "x" }, output: "found", startTime: "2026-12-16T23:59:00.100Z", endTime: "2026-12-16T23:59:00.200Z" }, { id: "obs-2", type: "GENERATION", name: "chat", model: "m1", level: "ERROR", statusMessage: "boom", startTime: "2026-12-16T23:59:00.300Z" }] });
    const listed = await listRecentTraces(endpoint("langfuse"), { fetch: fetchImpl, now: new Date("2026-12-17T00:00:00Z"), lookbackMinutes: 10, limit: 5 });
    const [trace] = [...groupTraces(listed.spans)].map(([id, spans]) => toScorable(id, spans));
    expect(trace).toMatchObject({ input: "hello?", output: "hi there", name: "support", errorCount: 1, model: "m1" });
    expect(trace!.toolCalls).toEqual([{ name: "search", arguments: { q: "x" } }]);
    expect(trace!.traceId).toMatch(/^[0-9a-f]{32}$/);
  });
});
