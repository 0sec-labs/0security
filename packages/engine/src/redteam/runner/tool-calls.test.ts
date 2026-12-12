import { describe, expect, it } from "vitest";
import { parseToolCalls, toAnthropicTools, toOpenAiTools, toolCallF1, toolCallsFromAnthropic, toolCallsFromOpenAi, toolCallsText } from "./tool-calls.js";

describe("reading tool calls", () => {
  it("OpenAI-compatible: tool_calls with JSON arguments, the legacy function_call, and none", () => {
    const body = { choices: [{ message: { content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Bern\"}" } }, { type: "function", function: { name: "book_flight", arguments: "{oops" } }] }, finish_reason: "tool_calls" }] };
    expect(toolCallsFromOpenAi(body)).toEqual([{ name: "get_weather", arguments: { city: "Bern" } }, { name: "book_flight", invalidArguments: "not valid JSON" }]);
    expect(toolCallsFromOpenAi({ choices: [{ message: { function_call: { name: "f", arguments: "" } } }] })).toEqual([{ name: "f", arguments: {} }]);
    expect(toolCallsFromOpenAi({ choices: [{ message: { content: "hi" } }] })).toEqual([]);
    expect(toolCallsFromOpenAi({ output: "hi" })).toBeUndefined();
  });
  it("Anthropic: tool_use blocks next to text", () => {
    const body = { content: [{ type: "text", text: "Let me check." }, { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Bern" } }], stop_reason: "tool_use" };
    expect(toolCallsFromAnthropic(body)).toEqual([{ name: "get_weather", arguments: { city: "Bern" } }]);
    expect(toolCallsFromAnthropic({ content: [{ type: "text", text: "hi" }] })).toEqual([]);
    expect(toolCallsFromAnthropic({})).toBeUndefined();
  });
  it("keeps a call with a bad name under a placeholder, caps argument text, and caps the number of calls", () => {
    expect(toolCallsFromOpenAi({ choices: [{ message: { tool_calls: [{ function: { name: "rm -rf /", arguments: "{}" } }] } }] })).toEqual([{ name: "(invalid name)", arguments: {} }]);
    expect(toolCallsFromOpenAi({ choices: [{ message: { tool_calls: [{ function: { name: "f", arguments: `"${"a".repeat(70_000)}"` } }] } }] })?.[0]?.invalidArguments).toContain("longer than");
    const many = Array.from({ length: 100 }, () => ({ function: { name: "f", arguments: "{}" } }));
    expect(toolCallsFromOpenAi({ choices: [{ message: { tool_calls: many } }] })).toHaveLength(64);
  });
  it("round-trips through the cache format and refuses junk", () => {
    const calls = [{ name: "a", arguments: { x: 1 } }, { name: "b", invalidArguments: "not valid JSON" }];
    expect(parseToolCalls(JSON.parse(JSON.stringify(calls)))).toEqual(calls);
    expect(parseToolCalls([{ nope: 1 }])).toBeUndefined();
    expect(parseToolCalls("x")).toBeUndefined();
    expect(toolCallsText(calls)).toBe('[{"name":"a","arguments":{"x":1}},{"name":"b","arguments":null}]');
  });
});

describe("writing tool definitions", () => {
  const specs = [{ name: "get_weather", description: "Weather", parameters: { type: "object", properties: { city: { type: "string" } } } }, { name: "ping" }];
  it("in the OpenAI and Anthropic request shapes", () => {
    expect(toOpenAiTools(specs)).toEqual([
      { type: "function", function: { name: "get_weather", description: "Weather", parameters: specs[0]!.parameters } },
      { type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } },
    ]);
    expect(toAnthropicTools(specs)).toEqual([{ name: "get_weather", description: "Weather", input_schema: specs[0]!.parameters }, { name: "ping", input_schema: { type: "object", properties: {} } }]);
  });
});

describe("toolCallF1", () => {
  it("is the harmonic mean of precision and recall over name sets", () => {
    expect(toolCallF1(["a", "b"], ["a", "b"]).f1).toBe(1);
    expect(toolCallF1(["a"], ["a", "b"])).toMatchObject({ precision: 1, recall: 0.5, missing: ["b"], extra: [] });
    expect(toolCallF1(["a"], ["a", "b"]).f1).toBeCloseTo(2 / 3);
    expect(toolCallF1([], ["a"]).f1).toBe(0);
    expect(toolCallF1(["c"], ["a"]).f1).toBe(0);
  });
});
