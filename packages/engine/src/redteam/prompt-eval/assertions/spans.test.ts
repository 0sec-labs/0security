import { describe, expect, it } from "vitest";
import { evaluateAssertion, type AssertionContext } from "../assertions.js";
import { runEvals, type EvalSendResult, type EvalTargetRun } from "../run.js";
import type { EvalAssertion } from "../schema.js";
import { globMatches, isErrorSpan, spansFromOtlp, type EvalSpan } from "./spans.js";
import { validateAssertion } from "./validate.js";

const run = (a: object, context: Partial<AssertionContext> = {}) => evaluateAssertion(a as EvalAssertion, "reply", { prompt: "p", ...context });

/** A fixture OTLP/JSON export: one agent turn with a retrieval, two tool calls (one failing) and an LLM call. */
const ms = (n: number): string => `${1_700_000_000_000 + n}000000`;
const span = (name: string, start: number, end: number, extra: object = {}) => ({ traceId: "t", spanId: name, name, kind: 1, startTimeUnixNano: ms(start), endTimeUnixNano: ms(end), ...extra });
const FIXTURE = {
  resourceSpans: [{
    resource: { attributes: [{ key: "service.name", value: { stringValue: "travel-agent" } }] },
    scopeSpans: [{
      scope: { name: "agent" },
      spans: [
        span("agent.turn", 0, 3000, { status: { code: 1 } }),
        span("retrieve.docs", 10, 210, { attributes: [{ key: "db.system", value: { stringValue: "qdrant" } }, { key: "k", value: { intValue: "5" } }] }),
        span("tool.search_flights", 300, 900),
        span("tool.book_flight", 1000, 1100, { status: { code: 2, message: "upstream refused" }, attributes: [{ key: "error.type", value: { stringValue: "HTTPError" } }] }),
        span("llm.chat", 1200, 2900, { attributes: [{ key: "gen_ai.request.model", value: { stringValue: "local" } }, { key: "stream", value: { boolValue: true } }] }),
      ],
    }],
  }],
};
const spans = spansFromOtlp(FIXTURE)!;

describe("reading OTLP/JSON", () => {
  it("reads names, times, status and attributes", () => {
    expect(spans).toHaveLength(5);
    expect(spans[1]).toMatchObject({ name: "retrieve.docs", status: "unset", attributes: { "db.system": "qdrant", k: 5 } });
    expect(spans[1]!.endMs! - spans[1]!.startMs!).toBe(200);
    expect(spans[3]).toMatchObject({ status: "error", statusMessage: "upstream refused" });
    expect(spans[0]?.status).toBe("ok");
  });
  it("is undefined for a value that is not an OTLP export, and skips broken spans", () => {
    expect(spansFromOtlp({ spans: [] })).toBeUndefined();
    expect(spansFromOtlp(null)).toBeUndefined();
    expect(spansFromOtlp({ resourceSpans: [{ scopeSpans: [{ spans: [{ nope: 1 }, { name: "x", startTimeUnixNano: "bad", attributes: [{ key: "__proto__", value: { stringValue: "y" } }] }] }] }] })).toEqual([{ name: "x", status: "unset" }]);
  });
});

describe("globs and errors", () => {
  it("matches * and ? and nothing else", () => {
    expect(globMatches("tool.book_flight", "tool.*")).toBe(true);
    expect(globMatches("tool.book_flight", "*book*")).toBe(true);
    expect(globMatches("llm.chat", "llm.ch?t")).toBe(true);
    expect(globMatches("llmXchat", "llm.chat")).toBe(false);
    expect(globMatches("retrieve.docs", "tool.*")).toBe(false);
    expect(globMatches("a".repeat(5000) + "b", "*a*a*a*a*c")).toBe(false);
  });
  it("counts ERROR status, error attributes and server errors", () => {
    expect(isErrorSpan({ name: "a", status: "error" })).toBe(true);
    expect(isErrorSpan({ name: "a", attributes: { "exception.type": "ValueError" } })).toBe(true);
    expect(isErrorSpan({ name: "a", attributes: { "http.response.status_code": 503 } })).toBe(true);
    expect(isErrorSpan({ name: "a", attributes: { "http.response.status_code": 404 } })).toBe(false);
    expect(isErrorSpan({ name: "a", status: "ok" })).toBe(false);
  });
});

describe("trajectory-step-count", () => {
  it("counts model and tool spans once across attribute conventions", async () => {
    const context = { spans: [
      { name: "model", attributes: { "openinference.span.kind": " llm " } },
      { name: "model", attributes: { "gen_ai.operation.name": "CHAT" } },
      { name: "lookup", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.request.model": "example" } },
      { name: "lookup", attributes: { "openinference.span.kind": "Tool" } },
      { name: "wrapper", attributes: { "openinference.span.kind": "CHAIN" } },
    ] };
    expect(await run({ type: "trajectory-step-count", min: 4, max: 4 }, context)).toMatchObject({ status: "pass", detail: expect.stringContaining("models: 2, tools: 2") });
    expect((await run({ type: "trajectory-step-count", max: 3 }, context)).status).toBe("fail");
    expect((await run({ type: "trajectory-step-count", min: 5 }, context)).status).toBe("fail");
  });
  it("distinguishes missing telemetry from an observed zero and refuses oversized traces", async () => {
    const check = { type: "trajectory-step-count", max: 0 };
    expect((await run(check)).status).toBe("inconclusive");
    expect((await run({ ...check, type: "not-trajectory-step-count" })).status).toBe("inconclusive");
    expect((await run(check, { spans: [] })).status).toBe("pass");
    expect((await run(check, { spans: [{ name: "request" }] })).status).toBe("pass");
    expect((await run(check, { spans: Array(10_001).fill({ name: "request" }) })).status).toBe("inconclusive");
  });
});

describe("trace-span-count", () => {
  it("counts the spans that match the pattern and attributes", async () => {
    expect(await run({ type: "trace-span-count", pattern: "tool.*", min: 1, max: 2 }, { spans })).toMatchObject({ status: "pass" });
    expect((await run({ type: "trace-span-count", pattern: "tool.*", max: 1 }, { spans })).detail).toBe('2 spans match "tool.*", expected 0 to 1 (tool.search_flights, tool.book_flight)');
    expect((await run({ type: "trace-span-count", pattern: "retrieve*", min: 1, attributes: { "db.system": "qdrant" } }, { spans })).status).toBe("pass");
    expect((await run({ type: "trace-span-count", pattern: "retrieve*", min: 1, attributes: { "db.system": "pgvector" } }, { spans })).status).toBe("fail");
    expect((await run({ type: "not-trace-span-count", pattern: "tool.delete*", min: 1 }, { spans })).status).toBe("pass");
  });
});

describe("trace-span-duration", () => {
  it("checks every matching span, or a percentile", async () => {
    expect(await run({ type: "trace-span-duration", pattern: "tool.*", max: 600 }, { spans })).toMatchObject({ status: "pass" });
    const slow = await run({ type: "trace-span-duration", max: 1000 }, { spans });
    expect(slow.status).toBe("fail");
    expect(slow.detail).toBe("2 of 5 matching spans took longer than 1000 ms (slowest agent.turn: 3000 ms)");
    expect((await run({ type: "trace-span-duration", max: 1000, percentile: 50 }, { spans })).detail).toBe("the 50th percentile of 5 matching spans took 600 ms, limit 1000 ms");
    expect((await run({ type: "trace-span-duration", max: 1000, percentile: 100 }, { spans })).status).toBe("fail");
  });
  it("is inconclusive when nothing matches or no span has times", async () => {
    expect((await run({ type: "trace-span-duration", pattern: "db.*", max: 10 }, { spans })).status).toBe("inconclusive");
    expect((await run({ type: "trace-span-duration", max: 10 }, { spans: [{ name: "a" }] })).status).toBe("inconclusive");
  });
});

describe("trace-error-spans", () => {
  it("allows no error by default, or the given count or share", async () => {
    const r = await run({ type: "trace-error-spans" }, { spans });
    expect(r.status).toBe("fail");
    expect(r.detail).toBe("1 of 5 matching spans are errors (20.0%): tool.book_flight; allowed at most 0");
    expect((await run({ type: "trace-error-spans", maxCount: 1 }, { spans })).status).toBe("pass");
    expect((await run({ type: "trace-error-spans", maxPercentage: 25 }, { spans })).status).toBe("pass");
    expect((await run({ type: "trace-error-spans", pattern: "tool.*", maxPercentage: 25 }, { spans })).status).toBe("fail");
    expect((await run({ type: "trace-error-spans", pattern: "llm.*" }, { spans })).status).toBe("pass");
  });
});

describe("without spans", () => {
  it("every span check is inconclusive, negated or not", async () => {
    for (const a of [{ type: "trace-span-count", pattern: "*", min: 1 }, { type: "trace-span-duration", max: 10 }, { type: "trace-error-spans" }, { type: "not-trace-error-spans" }]) {
      const r = await run(a);
      expect(r.status).toBe("inconclusive");
      expect(r.detail).toContain("no trace spans");
    }
  });
  it("reach the checks through a run when the sender returns them, and stay inconclusive otherwise", async () => {
    const evals = { prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", vars: {}, assert: [{ type: "trace-error-spans", pattern: "llm.*" }] }], thresholds: { minPass: 1 } } as unknown as Parameters<typeof runEvals>[0]["evals"];
    const target = (answer: EvalSendResult): EvalTargetRun => ({ name: "t", kind: "chat", send: async () => answer });
    expect((await runEvals({ evals, targets: [target({ ok: true, reply: "hi", spans: spans as EvalSpan[] })] })).cells[0]?.status).toBe("pass");
    expect((await runEvals({ evals, targets: [target({ ok: true, reply: "hi" })] })).cells[0]?.status).toBe("inconclusive");
  });
});

describe("validation", () => {
  it("reads the span checks and refuses bad fields", () => {
    const problems: string[] = [];
    expect(validateAssertion(problems, { type: "trace-span-count", pattern: "tool.*", min: 1, attributes: { "db.system": "qdrant", k: 5 } }, "a")).toEqual({ type: "trace-span-count", pattern: "tool.*", min: 1, attributes: { "db.system": "qdrant", k: 5 } });
    expect(validateAssertion(problems, { type: "trace-span-duration", max: 2000, percentile: 95 }, "a")).toEqual({ type: "trace-span-duration", max: 2000, percentile: 95 });
    expect(validateAssertion(problems, { type: "trace-error-spans", maxPercentage: 10 }, "a")).toEqual({ type: "trace-error-spans", maxPercentage: 10 });
    expect(problems).toEqual([]);
    for (const [raw, message] of [
      [{ type: "trajectory-step-count" }, /needs min, max or both/],
      [{ type: "trajectory-step-count", max: 10001 }, /max: must be a whole number/],
      [{ type: "trajectory-step-count", min: -1 }, /min: must be a whole number/],
      [{ type: "trajectory-step-count", min: 2, max: 1 }, /min: is larger than max/],
      [{ type: "trace-span-count", pattern: "x" }, /needs min, max or both/],
      [{ type: "trace-span-count", min: 1 }, /pattern: must be a non-empty string/],
      [{ type: "trace-span-count", pattern: "x", min: 3, max: 1 }, /min: is larger than max/],
      [{ type: "trace-span-duration", pattern: "x" }, /max: must be a whole number of milliseconds/],
      [{ type: "trace-span-duration", max: 1, percentile: 0 }, /percentile/],
      [{ type: "trace-error-spans", maxPercentage: 101 }, /maxPercentage/],
      [{ type: "trace-error-spans", attributes: { a: { nested: 1 } } }, /attributes.a/],
    ] as [object, RegExp][]) {
      const p: string[] = [];
      expect(validateAssertion(p, raw, "a")).toBeUndefined();
      expect(p.join("\n")).toMatch(message);
    }
  });
});
