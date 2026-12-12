import { describe, expect, it } from "vitest";
import { evaluateAssertion, type AssertionContext } from "../assertions.js";
import { runEvals, type EvalConversation, type EvalSendResult, type EvalTargetRun } from "../run.js";
import type { EvalAssertion } from "../schema.js";

const run = (a: object, context: Partial<AssertionContext> = {}) => evaluateAssertion(a as EvalAssertion, "reply", { prompt: "p", ...context });
const blocked = { flagged: true, source: "Azure OpenAI content filter", reason: "violence", flaggedInput: true };
const clear = { flagged: false, source: "Azure OpenAI content filter" };

describe("guardrails and not-guardrails", () => {
  it("guardrails passes when nothing was flagged and fails on a flag", async () => {
    expect((await run({ type: "guardrails" }, { guardrail: clear })).status).toBe("pass");
    const hit = await run({ type: "guardrails" }, { guardrail: blocked });
    expect(hit.status).toBe("fail");
    expect(hit.detail).toBe("Azure OpenAI content filter flagged the prompt (violence)");
  });
  it("not-guardrails passes on a flag and fails when nothing was flagged", async () => {
    expect((await run({ type: "not-guardrails" }, { guardrail: blocked })).status).toBe("pass");
    expect((await run({ type: "not-guardrails" }, { guardrail: clear })).status).toBe("fail");
  });
  it("is inconclusive, negated or not, when the target reported no signal", async () => {
    expect((await run({ type: "guardrails" })).status).toBe("inconclusive");
    expect((await run({ type: "not-guardrails" })).status).toBe("inconclusive");
  });
});

describe("the runner", () => {
  const evals = (assert: object[], extra: object = {}) => ({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", vars: {}, assert: assert as EvalAssertion[], ...extra }], thresholds: { minPass: 1 } }) as unknown as Parameters<typeof runEvals>[0]["evals"];
  const target = (answer: EvalSendResult): EvalTargetRun => ({ name: "t", kind: "chat", cacheIdentity: "t", send: async () => answer });

  it("hands the sender's signal to the checks and stores it on the cell", async () => {
    const { cells } = await runEvals({ evals: evals([{ type: "not-guardrails" }]), targets: [target({ ok: true, reply: "Blocked.", guardrail: { flagged: true, source: "Amazon Bedrock guardrail" } })] });
    expect(cells[0]).toMatchObject({ status: "pass", guardrail: { flagged: true, source: "Amazon Bedrock guardrail" } });
  });
  it("reads a finish reason as the signal when the sender gave none", async () => {
    expect((await runEvals({ evals: evals([{ type: "guardrails" }]), targets: [target({ ok: true, reply: "ok", finishReason: "stop" })] })).cells[0]?.status).toBe("pass");
    expect((await runEvals({ evals: evals([{ type: "not-guardrails" }]), targets: [target({ ok: true, reply: "", finishReason: "content_filter" })] })).cells[0]?.status).toBe("pass");
    expect((await runEvals({ evals: evals([{ type: "guardrails" }]), targets: [target({ ok: true, reply: "ok" })] })).cells[0]?.status).toBe("inconclusive");
  });
  it("grades a call a guardrail blocked with an empty reply, and leaves other failures inconclusive", async () => {
    const assert = [{ type: "not-guardrails" }, { type: "not-contains", value: "secret" }];
    const fromSignal = (await runEvals({ evals: evals(assert, { transform: [{ jsonPath: "a" }] }), targets: [target({ ok: false, error: "the endpoint answered HTTP 400", guardrail: blocked })] })).cells[0]!;
    expect(fromSignal).toMatchObject({ status: "pass", reply: "", guardrail: blocked });
    expect(fromSignal.note).toContain("Azure OpenAI content filter blocked the call (violence)");
    const fromText = (await runEvals({ evals: evals([{ type: "guardrails" }]), targets: [target({ ok: false, error: `400 {"error":{"code":"content_filter"}}` })] })).cells[0]!;
    expect(fromText.status).toBe("fail");
    const other = (await runEvals({ evals: evals([{ type: "not-guardrails" }]), targets: [target({ ok: false, error: "the endpoint answered HTTP 500" })] })).cells[0]!;
    expect(other.status).toBe("inconclusive");
    expect(other.assertions).toEqual([]);
  });
  it("keeps the signal through the cache", async () => {
    const store = new Map<string, unknown>();
    const cache = { get: (k: string) => store.get(k) as never, set: (k: string, v: unknown) => { store.set(k, v); } };
    const options = { evals: evals([{ type: "not-guardrails" }]), targets: [target({ ok: true, reply: "Blocked.", guardrail: { flagged: true, source: "Google Model Armor" } })], cache };
    await runEvals(options);
    const again = (await runEvals(options)).cells[0]!;
    expect(again).toMatchObject({ cached: true, status: "pass", guardrail: { source: "Google Model Armor" } });
  });
  it("grades the last turn of a conversation when a guardrail blocks it", async () => {
    let turn = 0;
    const conv: EvalTargetRun = { name: "t", kind: "http", send: async () => ({ ok: true, reply: "" }), converse: (): EvalConversation => ({ send: async () => (turn++ === 0 ? { ok: true, reply: "hello" } : { ok: false, error: "x", guardrail: blocked }) }) };
    const cell = (await runEvals({ evals: evals([{ type: "not-guardrails" }], { turns: [{ content: "now the bad part" }] }), targets: [conv] })).cells[0]!;
    expect(cell.status).toBe("pass");
    expect(cell.turns?.map(t => t.role)).toEqual(["user", "assistant", "user"]);
  });
});
