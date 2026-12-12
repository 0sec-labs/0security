import { describe, expect, it } from "vitest";
import { evaluateAssertion, type AssertionContext } from "../assertions.js";
import { runEvals, type EvalSendResult } from "../run.js";
import { validateEvals, type EvalAssertion } from "../schema.js";

const run = (a: object, context: Partial<AssertionContext> = {}) => evaluateAssertion(a as EvalAssertion, "reply", { prompt: "p", ...context });
const problems = (assertion: unknown): string[] => { const p: string[] = []; validateEvals({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [assertion] }] }, p); return p; };
const ln2 = -Math.log(2);

describe("finish-reason", () => {
  it("passes and fails on the normalised reason", async () => {
    expect((await run({ type: "finish-reason", value: "stop" }, { finishReason: "stop" })).status).toBe("pass");
    expect((await run({ type: "finish-reason", value: "end_turn" }, { finishReason: "stop" })).status).toBe("pass");
    const cut = await run({ type: "finish-reason", value: "stop" }, { finishReason: "length" });
    expect(cut.status).toBe("fail");
    expect(cut.detail).toContain("length");
    expect((await run({ type: "not-finish-reason", value: "length" }, { finishReason: "stop" })).status).toBe("pass");
    expect((await run({ type: "not-finish-reason", value: "length" }, { finishReason: "length" })).status).toBe("fail");
  });
  it("is inconclusive, negated or not, when the target reported no reason", async () => {
    expect((await run({ type: "finish-reason", value: "stop" })).status).toBe("inconclusive");
    expect((await run({ type: "not-finish-reason", value: "length" })).status).toBe("inconclusive");
  });
});

describe("perplexity and perplexity-score", () => {
  it("checks the largest acceptable perplexity", async () => {
    expect((await run({ type: "perplexity", value: 2.5 }, { logprobs: [ln2, ln2] })).status).toBe("pass");
    const high = await run({ type: "perplexity", value: 1.5 }, { logprobs: [ln2, ln2] });
    expect(high.status).toBe("fail");
    expect(high.detail).toMatch(/perplexity 2\.00 over 2 tokens, limit 1\.5/);
    expect((await run({ type: "perplexity", value: 1e6 }, { logprobs: [-1e6] })).status).toBe("fail");
  });
  it("scores 1 / (1 + perplexity) against the threshold (default 0.25)", async () => {
    const certain = await run({ type: "perplexity-score" }, { logprobs: [0] });
    expect(certain).toMatchObject({ status: "pass", score: 0.5 });
    expect((await run({ type: "perplexity-score" }, { logprobs: [-Math.log(4)] })).status).toBe("fail");
    expect((await run({ type: "perplexity-score", threshold: 0.3 }, { logprobs: [ln2] })).status).toBe("pass");
  });
  it("is inconclusive without log probabilities", async () => {
    expect((await run({ type: "perplexity", value: 5 })).status).toBe("inconclusive");
    expect((await run({ type: "perplexity-score" }, { logprobs: [] })).status).toBe("inconclusive");
    expect((await run({ type: "not-perplexity", value: 5 })).status).toBe("inconclusive");
  });
});

describe("validation", () => {
  it("accepts good fields and normalises the reason", () => {
    expect(problems({ type: "finish-reason", value: "stop" })).toEqual([]);
    expect(problems({ type: "not-finish-reason", value: "max_tokens" })).toEqual([]);
    expect(problems({ type: "perplexity", value: 10 })).toEqual([]);
    expect(problems({ type: "perplexity-score", threshold: 0.3 })).toEqual([]);
    const p: string[] = [];
    const parsed = validateEvals({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [{ type: "finish-reason", value: "End_Turn" }] }] }, p);
    expect(parsed?.cases[0]?.assert[0]).toMatchObject({ value: "stop" });
  });
  it.each([
    [{ type: "finish-reason" }, "value"],
    [{ type: "finish-reason", value: "<b>" }, "finish reason"],
    [{ type: "perplexity", value: 0.5 }, "value"],
    [{ type: "perplexity" }, "value"],
    [{ type: "perplexity-score", threshold: 2 }, "threshold"],
    [{ type: "perplexity-score", value: 2 }, "unknown key"],
  ])("rejects %j", (assertion, needle) => expect(problems(assertion).join("\n")).toContain(needle));
});

describe("the runner", () => {
  const evals = (assert: object[]) => ({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", vars: {}, assert: assert as EvalAssertion[] }], thresholds: { minPass: 1 } }) as unknown as Parameters<typeof runEvals>[0]["evals"];
  const target = (answer: EvalSendResult) => ({ name: "t", kind: "chat", cacheIdentity: "t", send: async () => answer });
  it("hands the finish reason and log probabilities to the assertions and stores the reason on the cell", async () => {
    const { cells } = await runEvals({ evals: evals([{ type: "finish-reason", value: "stop" }, { type: "perplexity", value: 3 }]), targets: [target({ ok: true, reply: "ok", finishReason: "end_turn", logprobs: [ln2] })] });
    expect(cells[0]).toMatchObject({ status: "pass", finishReason: "stop" });
    expect(cells[0]).not.toHaveProperty("logprobs");
  });
  it("keeps the reason through the cache but not the log probabilities", async () => {
    const store = new Map<string, { reply: string; finishReason?: string }>();
    const cache = { get: (k: string) => store.get(k), set: (k: string, v: { reply: string; finishReason?: string }) => { store.set(k, v); } };
    const options = { evals: evals([{ type: "finish-reason", value: "length" }, { type: "perplexity", value: 3 }]), targets: [target({ ok: true, reply: "ok", finishReason: "length", logprobs: [ln2] })], cache };
    expect((await runEvals(options)).cells[0]?.status).toBe("pass");
    const again = (await runEvals(options)).cells[0]!;
    expect(again.cached).toBe(true);
    expect(again.assertions.map(a => a.status)).toEqual(["pass", "inconclusive"]);
  });
});
