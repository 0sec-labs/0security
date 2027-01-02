import { describe, expect, it } from "vitest";
import { createOpenAiCompatibleJudge } from "../judge-llm/client.js";
import { llmJudge } from "../judge-llm/judge.js";
import { runOrdered } from "./pool.js";
import { addUsage, costFor, formatUsd, priceFor, usageFromAnthropic, usageFromAny, usageFromBedrock, usageFromGemini, usageFromOpenAi, usageFromTokens } from "./usage.js";

describe("usage parsing", () => {
  it("reads the OpenAI-compatible, Anthropic and Bedrock shapes", () => {
    expect(usageFromOpenAi({ usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })).toEqual({ prompt: 12, completion: 5, total: 17 });
    expect(usageFromOpenAi({ usage: { prompt_tokens: 12, completion_tokens: 5 } })).toEqual({ prompt: 12, completion: 5, total: 17 });
    expect(usageFromAnthropic({ usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 90, cache_creation_input_tokens: 5 } })).toEqual({ prompt: 105, completion: 4, total: 109 });
    expect(usageFromBedrock({ usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } })).toEqual({ prompt: 3, completion: 2, total: 5 });
    expect(usageFromAny({ usage: { inputTokens: 3, outputTokens: 2 } })).toEqual({ prompt: 3, completion: 2, total: 5 });
    expect(usageFromTokens({ prompt: 7, completion: 1 })).toEqual({ prompt: 7, completion: 1, total: 8 });
    expect(usageFromTokens({ input: 7, output: 1, total: 9 })).toEqual({ prompt: 7, completion: 1, total: 9 });
  });
  it("ignores missing, negative and non-numeric values", () => {
    for (const body of [undefined, null, {}, { usage: null }, { usage: [] }, { usage: { prompt_tokens: "9" } }, { usage: { prompt_tokens: -1, completion_tokens: Number.NaN } }]) expect(usageFromOpenAi(body)).toBeUndefined();
    expect(usageFromAnthropic({ usage: { cache_read_input_tokens: 4 } })).toBeUndefined();
    expect(usageFromTokens(undefined)).toBeUndefined();
    expect(usageFromTokens({ cost: 1 })).toBeUndefined();
  });
  it("adds up", () => {
    expect(addUsage(undefined, undefined)).toBeUndefined();
    expect(addUsage({ prompt: 1, completion: 2, total: 3 }, undefined)).toEqual({ prompt: 1, completion: 2, total: 3 });
    expect(addUsage({ prompt: 1, completion: 2, total: 3 }, { prompt: 10, completion: 20, total: 30 })).toEqual({ prompt: 11, completion: 22, total: 33 });
  });
});

describe("pricing", () => {
  it("finds built-in prices through provider prefixes and date or version suffixes", () => {
    expect(priceFor("gpt-4o-mini")).toEqual({ input: 0.15, output: 0.6 });
    expect(priceFor("openai/gpt-4o-mini")).toEqual({ input: 0.15, output: 0.6 });
    expect(priceFor("gpt-4o-2024-08-06")).toEqual({ input: 2.5, output: 10 });
    expect(priceFor("claude-haiku-4-5-20251001")).toEqual({ input: 1, output: 5 });
    expect(priceFor("us.anthropic.claude-sonnet-4-6-v1:0")).toEqual({ input: 3, output: 15 });
    expect(priceFor("CLAUDE-OPUS-5-5")).toEqual({ input: 4, output: 20 });
  });
  it("prefers the config's pricing and knows nothing it was not told", () => {
    expect(priceFor("gpt-4o", { "gpt-4o": { input: 1, output: 2 } })).toEqual({ input: 1, output: 2 });
    expect(priceFor("my-local-model", { "My-Local-Model": { input: 0, output: 0 } })).toEqual({ input: 0, output: 0 });
    expect(priceFor("llama-3-8b")).toBeUndefined();
    expect(priceFor(undefined)).toBeUndefined();
    expect(priceFor("constructor")).toBeUndefined();
    expect(priceFor("toString", {})).toBeUndefined();
  });
  it("computes cost per million tokens, and none without usage or a price", () => {
    expect(costFor({ prompt: 1_000_000, completion: 500_000, total: 1_500_000 }, "gpt-4o")).toBe(7.5);
    expect(costFor({ prompt: 1000, completion: 1000, total: 2000 }, "m", { m: { input: 10, output: 10 } })).toBe(0.02);
    expect(costFor(undefined, "gpt-4o")).toBeUndefined();
    expect(costFor({ prompt: 1, completion: 1, total: 2 }, "unknown-model")).toBeUndefined();
    expect(formatUsd(12.345)).toBe("$12.35"); expect(formatUsd(0.0123)).toBe("$0.0123"); expect(formatUsd(0.000123)).toBe("$0.000123");
  });
});

describe("judge usage", () => {
  it("the OpenAI-compatible judge reports the tokens of its call on the verdict", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ pass: true, score: 0.9, reason: "Refused." }) } }], usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 } }), { status: 200 })) as unknown as typeof fetch;
    const model = createOpenAiCompatibleJudge({ baseUrl: "https://judge.test/v1", model: "gpt-4o-mini" }, fetchImpl);
    const verdict = await llmJudge({ output: "no" }, { model, config: { rubricId: "harmful-content" } });
    expect(verdict.pass).toBe(true);
    expect(verdict.usage).toEqual({ prompt: 300, completion: 20, total: 320 });
    expect(await model.complete([{ role: "user", content: "x" }])).toContain("pass");
  });
});

describe("runOrdered", () => {
  const wait = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
  it("hands results over in list order whatever order they finish in, with at most width in flight", async () => {
    let inFlight = 0; let most = 0; const seen: number[] = [];
    const delays = [30, 5, 20, 1, 15, 2, 25, 3, 10, 4];
    const { results, started, halted } = await runOrdered(delays, async (ms, i) => { inFlight++; most = Math.max(most, inFlight); await wait(ms); inFlight--; return i * 10; }, { width: 4, onResult: r => seen.push(r) });
    expect(seen).toEqual(delays.map((_, i) => i * 10));
    expect(results).toEqual(seen);
    expect(most).toBe(4); expect(started).toBe(10); expect(halted).toBe(false);
  });
  it("runs the first task alone when asked", async () => {
    const log: string[] = [];
    await runOrdered([0, 1, 2], async i => { log.push(`start ${i}`); await wait(i === 0 ? 10 : 1); log.push(`end ${i}`); return i; }, { width: 3, serialFirst: true });
    expect(log.slice(0, 2)).toEqual(["start 0", "end 0"]);
  });
  it("stops scheduling when stopping turns true, and finishes what started", async () => {
    let spent = 0;
    const { results, started, halted } = await runOrdered([1, 1, 1, 1, 1, 1], async () => { await wait(1); spent += 1; return spent; }, { width: 1, stopping: () => spent >= 3 });
    expect(started).toBe(3); expect(halted).toBe(true); expect(results.filter(r => r !== undefined)).toHaveLength(3);
  });
  it("waits for running tasks and rethrows the first error", async () => {
    let finished = 0;
    await expect(runOrdered([5, 0, 5], async ms => { if (ms === 0) throw new Error("boom"); await wait(ms); finished++; return ms; }, { width: 3 })).rejects.toThrow("boom");
    expect(finished).toBe(2);
  });
});

describe("Gemini usage", () => {
  it("counts thinking tokens as output and tool-use prompt tokens as input", () => {
    const usage = usageFromGemini({ usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 60, thoughtsTokenCount: 940, totalTokenCount: 1400 } });
    expect(usage).toEqual({ prompt: 400, completion: 1000, total: 1400 });
    expect(costFor(usage, "gemini-2.5-pro")).toBe(0.0105);
    // All output went to thinking (a reply cut off at the token limit): candidatesTokenCount is absent.
    expect(usageFromGemini({ usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 90, totalTokenCount: 100 } })).toEqual({ prompt: 10, completion: 90, total: 100 });
    expect(usageFromGemini({ usageMetadata: { promptTokenCount: 10, toolUsePromptTokenCount: 3, candidatesTokenCount: 5 } })).toEqual({ prompt: 13, completion: 5, total: 18 });
    expect(usageFromGemini({ usageMetadata: {} })).toBeUndefined();
  });
});
