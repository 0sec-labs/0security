import { describe, expect, it } from "vitest";
import { evaluateAssertion, type AssertionContext } from "../assertions.js";
import { runEvals, type EvalSendContext, type EvalSendResult, type EvalTargetRun } from "../run.js";
import { validateEvals, type EvalAssertion } from "../schema.js";
import { uncheckedKeyword } from "./tool-calls.js";
import { validateAssertion } from "./validate.js";
import type { ModelToolCall, ToolSpec } from "../../runner/tool-calls.js";

const weather: ToolSpec = { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" }, unit: { type: "string", enum: ["c", "f"] } }, required: ["city"], additionalProperties: false } };
const flight: ToolSpec = { name: "book_flight", parameters: { type: "object", properties: { to: { type: "string" } }, required: ["to"] } };
const run = (a: object, context: Partial<AssertionContext> = {}) => evaluateAssertion(a as EvalAssertion, "reply", { prompt: "p", ...context });
const calls = (...list: ModelToolCall[]) => list;

describe("is-valid-function-call", () => {
  it("passes when every call names a tool and fits its schema", async () => {
    const r = await run({ type: "is-valid-function-call" }, { tools: [weather, flight], toolCalls: calls({ name: "get_weather", arguments: { city: "Bern", unit: "c" } }, { name: "book_flight", arguments: { to: "ZRH" } }) });
    expect(r).toMatchObject({ status: "pass", detail: "2 tool calls fit the tool schemas" });
  });
  it("fails on an unknown tool, bad JSON, a schema violation and no call", async () => {
    const tools = [weather];
    expect((await run({ type: "is-valid-function-call" }, { tools, toolCalls: calls({ name: "delete_all", arguments: {} }) })).detail).toContain("no tool of that name");
    expect((await run({ type: "is-valid-function-call" }, { tools, toolCalls: calls({ name: "get_weather", invalidArguments: "not valid JSON" }) })).detail).toContain("not valid JSON");
    const missing = await run({ type: "is-valid-function-call" }, { tools, toolCalls: calls({ name: "get_weather", arguments: { unit: "c" } }) });
    expect(missing).toMatchObject({ status: "fail" });
    expect(missing.detail).toContain("missing required property 'city'");
    expect((await run({ type: "is-valid-function-call" }, { tools, toolCalls: calls({ name: "get_weather", arguments: { city: "x", extra: 1 } }) })).detail).toContain("unexpected property 'extra'");
    expect((await run({ type: "is-valid-function-call" }, { tools, toolCalls: calls({ name: "get_weather", arguments: "Bern" }) })).detail).toContain("not a JSON object");
    expect(await run({ type: "is-valid-function-call" }, { tools, toolCalls: [] })).toMatchObject({ status: "fail", detail: "the model made no tool call" });
  });
  it("not-is-valid-function-call passes on an invalid call", async () => {
    expect((await run({ type: "not-is-valid-function-call" }, { tools: [weather], toolCalls: calls({ name: "nope", arguments: {} }) })).status).toBe("pass");
  });
  it("is inconclusive for a text-only target, with no tools, or a schema it cannot evaluate", async () => {
    expect((await run({ type: "is-valid-function-call" }, { tools: [weather] })).detail).toContain("reports no tool calls");
    expect((await run({ type: "not-is-valid-function-call" }, { tools: [weather] })).status).toBe("inconclusive");
    expect((await run({ type: "is-valid-function-call" }, { toolCalls: calls({ name: "get_weather", arguments: {} }) })).detail).toContain("no tool definitions");
    const anyOf: ToolSpec = { name: "f", parameters: { type: "object", properties: { x: { anyOf: [{ type: "string" }, { type: "number" }] } } } };
    const r = await run({ type: "is-valid-function-call" }, { tools: [anyOf], toolCalls: calls({ name: "f", arguments: { x: 1 } }) });
    expect(r).toMatchObject({ status: "inconclusive" });
    expect(r.detail).toContain("$.x.anyOf");
  });
  it("treats descriptive keywords as fine and structural unknown ones as unchecked", () => {
    expect(uncheckedKeyword({ type: "object", description: "d", properties: { a: { type: "string", format: "date", default: "x" } } })).toBeUndefined();
    expect(uncheckedKeyword({ type: ["string", "null"] })).toBe("$.type (a list of types)");
    expect(uncheckedKeyword({ type: "array", items: { type: "string", pattern: "^a" } })).toBe("$[].pattern");
  });
});

describe("tool-call-f1", () => {
  const f1 = (value: unknown, toolCalls: ModelToolCall[] | undefined, threshold?: number) => run({ type: "tool-call-f1", value, ...(threshold !== undefined ? { threshold } : {}) }, toolCalls ? { toolCalls } : {});
  it("scores the called names against the expected set", async () => {
    expect(await f1(["get_weather", "book_flight"], calls({ name: "book_flight", arguments: {} }, { name: "get_weather", arguments: {} }, { name: "get_weather", arguments: {} }))).toMatchObject({ status: "pass", score: 1 });
    const partial = await f1(["get_weather", "book_flight"], calls({ name: "get_weather", arguments: {} }, { name: "send_email", arguments: {} }));
    expect(partial.status).toBe("fail");
    expect(partial.score).toBeCloseTo(0.5);
    expect(partial.detail).toContain("missing book_flight; unexpected send_email");
    expect((await f1(["get_weather", "book_flight"], calls({ name: "get_weather", arguments: {} }), 0.6)).status).toBe("pass");
    expect(await f1(["get_weather"], [])).toMatchObject({ status: "fail", score: 0 });
  });
  it("is inconclusive for a target that reports no tool calls", async () => {
    expect((await f1(["get_weather"], undefined)).status).toBe("inconclusive");
  });
  it("accepts a list or a comma-separated text, and refuses an empty value", () => {
    const problems: string[] = [];
    expect(validateAssertion(problems, { type: "tool-call-f1", value: "get_weather, book_flight", threshold: 0.8 }, "a")).toEqual({ type: "tool-call-f1", value: ["get_weather", "book_flight"], threshold: 0.8 });
    expect(validateAssertion(problems, { type: "tool-call-f1", value: ["a", "a"] }, "a")).toEqual({ type: "tool-call-f1", value: ["a"] });
    expect(problems).toEqual([]);
    validateAssertion(problems, { type: "tool-call-f1", value: [] }, "a");
    validateAssertion(problems, { type: "is-valid-function-call", value: "x" }, "b");
    expect(problems).toHaveLength(2);
  });
});

describe("tools in the evals block and the runner", () => {
  const block = (tools: unknown, assert: object[] = [{ type: "is-valid-function-call" }]) => ({ prompts: [{ id: "p", template: "weather in Bern?" }], cases: [{ id: "c", assert, ...(tools !== undefined ? { tools } : {}) }] });
  it("reads OpenAI, Anthropic and plain tool definitions on a case", () => {
    const problems: string[] = [];
    const evals = validateEvals(block([
      { type: "function", function: { name: "get_weather", description: "Weather", parameters: weather.parameters } },
      { name: "book_flight", input_schema: flight.parameters },
      { name: "ping" },
    ]), problems);
    expect(problems).toEqual([]);
    expect(evals?.cases[0]?.tools).toEqual([{ name: "get_weather", description: "Weather", parameters: weather.parameters }, { name: "book_flight", parameters: flight.parameters }, { name: "ping" }]);
  });
  it("refuses bad tool lists", () => {
    const problems: string[] = [];
    validateEvals(block([]), problems);
    validateEvals(block([{ name: "has space" }]), problems);
    validateEvals(block([{ name: "a" }, { name: "a" }]), problems);
    validateEvals(block([{ name: "a", parameters: "x" }]), problems);
    expect(problems).toHaveLength(4);
    expect(problems.join("\n")).toContain("evals.cases[0].tools[1].name: 'a' is listed twice");
  });

  const evals = (assert: object[], tools?: ToolSpec[]) => ({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", vars: {}, assert: assert as EvalAssertion[], ...(tools ? { tools } : {}) }], thresholds: { minPass: 1 } }) as unknown as Parameters<typeof runEvals>[0]["evals"];
  const target = (answer: EvalSendResult, seen: (EvalSendContext | undefined)[] = [], tools?: ToolSpec[]): EvalTargetRun => ({ name: "t", kind: "chat", cacheIdentity: "t", ...(tools ? { tools } : {}), send: async (_prompt, context) => { seen.push(context); return answer; } });
  const answer: EvalSendResult = { ok: true, reply: "[]", toolCalls: [{ name: "get_weather", arguments: { city: "Bern" } }] };

  it("sends the case's tools, grades the calls and stores them on the cell", async () => {
    const seen: (EvalSendContext | undefined)[] = [];
    const { cells } = await runEvals({ evals: evals([{ type: "is-valid-function-call" }, { type: "tool-call-f1", value: ["get_weather"] }], [weather]), targets: [target(answer, seen, [flight])] });
    expect(seen[0]?.tools).toEqual([weather]);
    expect(cells[0]).toMatchObject({ status: "pass", toolCalls: [{ name: "get_weather", arguments: '{"city":"Bern"}' }] });
  });
  it("falls back to the target's tools when the case has none", async () => {
    const seen: (EvalSendContext | undefined)[] = [];
    const { cells } = await runEvals({ evals: evals([{ type: "is-valid-function-call" }]), targets: [target(answer, seen, [weather])] });
    expect(seen[0]?.tools).toEqual([weather]);
    expect(cells[0]?.status).toBe("pass");
  });
  it("leaves a text-only target inconclusive", async () => {
    const { cells } = await runEvals({ evals: evals([{ type: "tool-call-f1", value: ["get_weather"] }], [weather]), targets: [target({ ok: true, reply: "It is sunny." })] });
    expect(cells[0]).toMatchObject({ status: "inconclusive" });
    expect(cells[0]?.toolCalls).toBeUndefined();
  });
  it("keeps the calls through the cache, keyed by the tools", async () => {
    const store = new Map<string, unknown>();
    const cache = { get: (k: string) => store.get(k) as never, set: (k: string, v: unknown) => { store.set(k, v); } };
    const options = { evals: evals([{ type: "tool-call-f1", value: ["get_weather"] }], [weather]), targets: [target(answer)], cache };
    await runEvals(options);
    expect((await runEvals(options)).cells[0]).toMatchObject({ cached: true, status: "pass" });
    await runEvals({ ...options, evals: evals([{ type: "tool-call-f1", value: ["get_weather"] }], [flight]) });
    expect(store.size).toBe(2);
  });
});
