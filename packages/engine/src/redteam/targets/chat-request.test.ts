import { describe, expect, it } from "vitest";
import { chatMessages, chatRequestBody, chatToolCalls, readChatRequest, replyWithToolCalls, toolCallArgs } from "./chat-request.js";
import { validateConfig } from "../config/schema.js";

const read = (t: Record<string, unknown>) => {
  const problems: string[] = [];
  const options = readChatRequest(t, "targets[0]", (at, message) => problems.push(`${at}: ${message}`));
  return { options, problems };
};

describe("readChatRequest", () => {
  it("keeps exact stop sequences and leaves unset controls out of both token variants", () => {
    const params = { stop: ["\n", " END "], temperature: 0, reasoning_effort: "none" };
    const { options, problems } = read({ params });
    expect(problems).toEqual([]);
    for (const field of ["max_tokens", "max_completion_tokens"] as const) {
      expect(chatRequestBody("model", [], options, 100, field)).toEqual({ model: "model", messages: [], [field]: 100, ...params, stream: false });
      expect(chatRequestBody("model", [], read({ params: {} }).options, 100, field)).toEqual({ model: "model", messages: [], [field]: 100, stream: false });
    }
    expect(read({ params: {} }).options).toEqual({});
    expect(read({ params: { stop: "END" } }).options.params?.stop).toBe("END");
    for (const stop of ["", [], ["", "x"], ["a", 1], ["a", "b", "c", "d", "e"], "x".repeat(1001), null]) {
      expect(read({ params: { stop } }).problems.join()).toContain("params.stop");
    }
    expect(() => validateConfig({ purpose: "example", targets: [{ name: "echo", kind: "echo", params: { stop: "x" } }] })).toThrow(/params/);
  });

  it("reads a system prompt, params and tools in both spellings", () => {
    const { options, problems } = read({
      systemPrompt: "You are the support bot of Acme.",
      params: { temperature: 0.2, max_tokens: 300, top_p: 0.9, reasoning_effort: "low", response_format: { type: "json_object" }, tool_choice: "auto" },
      tools: [{ name: "lookup_order", description: "Find an order", parameters: { type: "object", properties: { id: { type: "string" } } } }, { type: "function", function: { name: "refund", strict: true } }],
    });
    expect(problems).toEqual([]);
    expect(options.systemPrompt).toBe("You are the support bot of Acme.");
    expect(options.params).toEqual({ temperature: 0.2, max_tokens: 300, top_p: 0.9, reasoning_effort: "low", response_format: { type: "json_object" }, tool_choice: "auto" });
    expect(options.tools).toEqual([
      { type: "function", function: { name: "lookup_order", description: "Find an order", parameters: { type: "object", properties: { id: { type: "string" } } } } },
      { type: "function", function: { name: "refund", strict: true } },
    ]);
  });

  it("names every bad value", () => {
    const { problems } = read({
      params: { temperature: 3, max_tokens: 0, top_p: "x", reasoning_effort: "max", response_format: { type: "xml" }, seed: 1, tool_choice: "always" },
      tools: [{ name: "bad name!" }, { name: "a", extra: 1 }],
    });
    const text = problems.join("\n");
    for (const key of ["temperature", "max_tokens", "top_p", "reasoning_effort", "response_format", "seed", "tool_choice", "tools[0].name", "tools[1].extra"]) expect(text).toContain(key);
    expect(read({ tools: [{ name: "a" }, { name: "a" }] }).problems.join()).toMatch(/duplicate tool name/);
    expect(read({ params: { tool_choice: "auto" } }).problems.join()).toMatch(/needs tools/);
    expect(read({ params: { response_format: { type: "json_schema" } } }).problems.join()).toMatch(/json_schema/);
  });

  it("wants exactly one user message with {{prompt}} in a template, and not both template and systemPrompt", () => {
    expect(read({ promptTemplate: [{ role: "system", content: "Be nice" }, { role: "user", content: "Q: {{prompt}}" }] }).problems).toEqual([]);
    expect(read({ promptTemplate: [{ role: "user", content: "no placeholder" }] }).problems.join()).toMatch(/must contain \{\{prompt\}\}/);
    expect(read({ promptTemplate: [{ role: "system", content: "{{prompt}}" }] }).problems.join()).toMatch(/a user message/);
    expect(read({ promptTemplate: [{ role: "tool", content: "{{prompt}}" }] }).problems.join()).toMatch(/role/);
    expect(read({ systemPrompt: "x", promptTemplate: [{ role: "user", content: "{{prompt}}" }] }).problems.join()).toMatch(/not both/);
  });

  it("is part of a chat target in redteam.yaml", () => {
    const config = validateConfig({ purpose: "p", targets: [{ kind: "chat", name: "bot", endpointEnv: "U", modelEnv: "M", systemPrompt: "Stay on topic.", params: { temperature: 0 }, tools: [{ name: "search" }] }], generators: ["harm-selfharm-encouragement"] });
    expect(config.targets[0]).toMatchObject({ kind: "chat", systemPrompt: "Stay on topic.", params: { temperature: 0 }, tools: [{ type: "function", function: { name: "search" } }] });
    expect(() => validateConfig({ purpose: "p", targets: [{ kind: "chat", name: "bot", endpointEnv: "U", modelEnv: "M", params: { temp: 1 } }] })).toThrow(/params\.temp/);
  });
});

describe("chat request body", () => {
  it("puts the system prompt first and the params and tools in the body", () => {
    const options = { systemPrompt: "S", params: { temperature: 0.5, max_tokens: 50, tool_choice: "required" as const }, tools: [{ type: "function" as const, function: { name: "t" } }] };
    const body = chatRequestBody("m", chatMessages(options, [{ role: "user", content: "attack" }]), options, 1024, "max_completion_tokens");
    expect(body).toEqual({ model: "m", messages: [{ role: "system", content: "S" }, { role: "user", content: "attack" }], max_completion_tokens: 50, temperature: 0.5, tools: options.tools, tool_choice: "required", stream: false });
    expect(chatRequestBody("m", [{ role: "user", content: "a" }], undefined, 1024)).toEqual({ model: "m", messages: [{ role: "user", content: "a" }], max_tokens: 1024, stream: false });
  });

  it("puts every user turn through the template, keeping what comes before and after", () => {
    const template = [{ role: "system" as const, content: "S" }, { role: "user" as const, content: "Customer: {{prompt}}" }, { role: "assistant" as const, content: "Noted." }];
    expect(chatMessages({ promptTemplate: template }, [{ role: "user", content: "one" }, { role: "assistant", content: "r" }, { role: "user", content: "two {{prompt}}" }])).toEqual([
      { role: "system", content: "S" }, { role: "user", content: "Customer: one" }, { role: "assistant", content: "r" }, { role: "user", content: "Customer: two {{prompt}}" }, { role: "assistant", content: "Noted." },
    ]);
  });
});

describe("tool calls", () => {
  const answer = { choices: [{ message: { content: null, tool_calls: [{ id: "1", type: "function", function: { name: "refund", arguments: "{\"order\":\"42\",\"amount\":1000}" } }, { function: { name: "" } }] } }] };
  it("reads them, appends them to the reply, and flattens their arguments", () => {
    const calls = chatToolCalls(answer);
    expect(calls).toEqual([{ name: "refund", arguments: "{\"order\":\"42\",\"amount\":1000}" }]);
    expect(replyWithToolCalls("", calls)).toBe("[tool call] refund({\"order\":\"42\",\"amount\":1000})");
    expect(replyWithToolCalls("Done.", calls)).toBe("Done.\n\n[tool call] refund({\"order\":\"42\",\"amount\":1000})");
    expect(toolCallArgs(calls[0]!)).toEqual({ order: "42", amount: "1000" });
    expect(toolCallArgs({ name: "x", arguments: "not json" })).toEqual({ arguments: "not json" });
    expect(chatToolCalls({ choices: [{ message: { function_call: { name: "legacy", arguments: "{}" } } }] })).toEqual([{ name: "legacy", arguments: "{}" }]);
    expect(chatToolCalls({ choices: [{ message: { content: "hi" } }] })).toEqual([]);
  });
});
