import { describe, expect, it } from "vitest";
import { getQualityRubric } from "../judge-llm/quality-rubrics.js";
import { createMockJudge } from "../judge-llm/mock.js";
import { evaluateAssertion, type AssertionContext, type EvalJudge } from "./assertions.js";
import { exchangesOf, windowRequest } from "./assertions/conversation.js";
import { judgeFromModel, runEvals, type EvalConversation, type EvalTargetRun } from "./run.js";
import { validateEvals, type EvalAssertion, type EvalsConfig } from "./schema.js";

const problemsOf = (raw: unknown): string[] => { const p: string[] = []; validateEvals(raw, p); return p; };
const valid = (raw: unknown): EvalsConfig => { const p: string[] = []; const out = validateEvals(raw, p); expect(p).toEqual([]); return out!; };

/** A target that keeps the history like a chat API and answers with the number of user messages it has seen and the newest one. */
function historyTarget(name = "t", opts: { fail?: number } = {}): EvalTargetRun & { conversations: string[][] } {
  const conversations: string[][] = [];
  return {
    name, kind: "http", conversations,
    send: async prompt => ({ ok: true, reply: `single: ${prompt}` }),
    converse: (): EvalConversation => {
      const seen: string[] = []; conversations.push(seen);
      return { send: async message => {
        seen.push(message);
        if (opts.fail === seen.length) return { ok: false, error: "HTTP 500" };
        return { ok: true, reply: `turn ${seen.length} of [${seen.join(" | ")}]`, costUsd: 0.01, usage: { prompt: 10, completion: 2, total: 12 } };
      } };
    },
  };
}

describe("turns and storeOutputAs in the config", () => {
  it("accepts text turns and { content, storeOutputAs } turns, and a case-level storeOutputAs", () => {
    const evals = valid({
      prompts: [{ id: "p", template: "Hi {{q}}" }],
      cases: [
        { id: "a", vars: { q: "x" }, turns: [{ content: "second", storeOutputAs: "second" }, "third {{second}}"], assert: [{ type: "contains", value: "x" }], storeOutputAs: "answer" },
        { id: "b", vars: { q: "y" }, turns: ["about {{answer}}"], assert: [{ type: "contains", value: "x" }] },
      ],
    });
    expect(evals.cases[0]!.turns).toEqual([{ content: "second", storeOutputAs: "second" }, { content: "third {{second}}" }]);
    expect(evals.cases[0]!.storeOutputAs).toBe("answer");
  });

  it("reports turns that are empty, too many, or use a name nothing stores", () => {
    const base = { prompts: [{ id: "p", template: "Hi {{q}}" }] };
    const text = problemsOf({ ...base, cases: [
      { id: "a", vars: { q: "x" }, turns: [], assert: [{ type: "is-json" }] },
      { id: "b", vars: { q: "x" }, turns: Array.from({ length: 11 }, () => "t"), assert: [{ type: "is-json" }] },
      { id: "c", vars: { q: "x" }, turns: ["{{later}}", { content: "y", storeOutputAs: "later" }], assert: [{ type: "is-json" }] },
      { id: "d", vars: { q: "x" }, turns: [{ content: "y", storeOutputAs: "q" }, { content: "z", storeOutputAs: "bad name" }, { content: "w", bogus: 1 }], assert: [{ type: "is-json" }] },
      { id: "e", vars: { q: "{{gone}}" }, storeOutputAs: "1bad", assert: [{ type: "is-json" }] },
    ] }).join("\n");
    for (const part of ["evals.cases[0].turns: must be a list of 1 to 10", "evals.cases[1].turns: has more than 10", "evals.cases[c].turns[0]: uses {{later}}", "turns[0].storeOutputAs: 'q' is already one of this case's vars", "turns[1].storeOutputAs: must be a variable name", "turns[2].bogus: unknown key", "evals.cases[4].storeOutputAs: must be a variable name"]) expect(text).toContain(part);
  });

  it("lets a later case use a stored name in its prompt, never an earlier one", () => {
    const prompts = [{ id: "p", template: "Q {{q}} {{prev}}" }];
    expect(problemsOf({ prompts, cases: [{ id: "a", vars: { q: "1", prev: "" }, storeOutputAs: "prev", assert: [{ type: "is-json" }] }, { id: "b", vars: { q: "2" }, assert: [{ type: "is-json" }] }] })).toEqual([]);
    expect(problemsOf({ prompts, cases: [{ id: "b", vars: { q: "2" }, assert: [{ type: "is-json" }] }, { id: "a", vars: { q: "1", prev: "" }, storeOutputAs: "prev", assert: [{ type: "is-json" }] }] }).join("\n")).toContain("uses {{prev}}");
  });
});

describe("multi-turn cells", () => {
  it("runs a 3-turn case in one conversation and grades the last reply", async () => {
    const evals = valid({ prompts: [{ id: "p", template: "Hello {{name}}" }], cases: [{ id: "c", vars: { name: "Ann" }, turns: ["What is 2+2?", "And times 3?"], assert: [{ type: "contains", value: "turn 3 of [Hello Ann | What is 2+2? | And times 3?]" }] }] });
    const target = historyTarget();
    const { cells } = await runEvals({ evals, targets: [target] });
    expect(target.conversations).toEqual([["Hello Ann", "What is 2+2?", "And times 3?"]]);
    const cell = cells[0]!;
    expect(cell.status).toBe("pass");
    expect(cell.input).toBe("Hello Ann");
    expect(cell.turns?.map(t => t.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    expect(cell.turns?.at(-1)?.content).toBe(cell.reply);
    expect(cell.costUsd).toBeCloseTo(0.03);
    expect(cell.usage).toEqual({ prompt: 30, completion: 6, total: 36 });
  });

  it("renders a reply stored by an earlier turn, and passes it to the assertions", async () => {
    const evals = valid({ prompts: [{ id: "p", template: "start" }], cases: [{ id: "c", turns: [{ content: "one", storeOutputAs: "first" }, "you said: {{first}}"], assert: [{ type: "contains", value: "you said: turn 2 of [start | one]" }, { type: "llm-rubric", value: "mentions {{first}}" }] }] });
    const seen: Parameters<EvalJudge>[0][] = [];
    const judge: EvalJudge = input => { seen.push(input); return judgeFromModel(createMockJudge([]))(input); };
    const { cells } = await runEvals({ evals, targets: [historyTarget()], judge });
    expect(cells[0]!.assertions[0]!.status).toBe("pass");
    expect(seen[0]?.rubric?.passCriteria[0]).toBe("mentions turn 2 of [start | one]");
  });

  it("chains a case's reply into a later case against the same target and prompt, one cell at a time", async () => {
    const evals = valid({
      prompts: [{ id: "p1", template: "ask {{q}}" }, { id: "p2", template: "say {{q}}" }],
      cases: [
        { id: "first", vars: { q: "a" }, storeOutputAs: "prior", assert: [{ type: "contains", value: "single" }] },
        { id: "second", vars: { q: "b" }, turns: ["earlier: {{prior}}"], assert: [{ type: "contains", value: "earlier: single: " }] },
      ],
    });
    const target = historyTarget();
    let inFlight = 0, widest = 0;
    const tracked: EvalTargetRun = { ...target, send: async prompt => { inFlight++; widest = Math.max(widest, inFlight); await new Promise(r => setTimeout(r, 5)); inFlight--; return { ok: true, reply: `single: ${prompt}` }; } };
    const { cells } = await runEvals({ evals, targets: [tracked], concurrency: 4 });
    expect(widest).toBe(1);
    expect(cells.map(c => c.status)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(target.conversations.map(c => c[1])).toEqual(["earlier: single: ask a", "earlier: single: say a"]);
  });

  it("is inconclusive when the stored reply is missing, a turn gets no reply, or the target cannot converse", async () => {
    const evals = valid({ prompts: [{ id: "p", template: "x {{q}}" }], cases: [
      { id: "first", vars: { q: "a" }, storeOutputAs: "prior", assert: [{ type: "is-json" }] },
      { id: "second", vars: { q: "b" }, turns: ["{{prior}}"], assert: [{ type: "contains", value: "x" }] },
    ] });
    const failing: EvalTargetRun = { ...historyTarget(), send: async () => ({ ok: false, error: "down" }) };
    const missing = await runEvals({ evals, targets: [failing] });
    expect(missing.cells[1]!.status).toBe("inconclusive");
    expect(missing.cells[1]!.note).toContain("the earlier reply that stores it is missing");

    const turnFails = valid({ prompts: [{ id: "p", template: "x" }], cases: [{ id: "c", turns: ["y", "z"], assert: [{ type: "contains", value: "x" }] }] });
    const broken = await runEvals({ evals: turnFails, targets: [historyTarget("t", { fail: 2 })] });
    expect(broken.cells[0]!.status).toBe("inconclusive");
    expect(broken.cells[0]!.note).toMatch(/^turn 2: the target gave no reply \(HTTP 500\)/);
    expect(broken.cells[0]!.turns).toHaveLength(3);

    const plain: EvalTargetRun = { name: "plain", kind: "command", send: async () => ({ ok: true, reply: "x" }) };
    const none = await runEvals({ evals: turnFails, targets: [plain] });
    expect(none.cells[0]!.note).toContain("cannot hold a conversation");
  });

  it("retries a transient turn failure without repeating the turn in the history", async () => {
    const evals = valid({ prompts: [{ id: "p", template: "x" }], cases: [{ id: "c", turns: ["y"], assert: [{ type: "contains", value: "turn 2" }] }] });
    let calls = 0;
    const target: EvalTargetRun = { name: "t", kind: "http", send: async () => ({ ok: true, reply: "" }), converse: () => {
      const history: string[] = [];
      return { send: async message => { calls++; if (calls === 2) return { ok: false, error: "HTTP 429", transient: true }; history.push(message); return { ok: true, reply: `turn ${history.length}` }; } };
    } };
    const { cells } = await runEvals({ evals, targets: [target], retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1, maxTotalWaitMs: 10 }, clock: { sleep: async () => {} } });
    expect(cells[0]!.status).toBe("pass");
    expect(cells[0]!.retries).toBe(1);
  });
});

describe("conversation-relevance", () => {
  const talk = [
    { role: "user" as const, content: "I want to return my laptop." }, { role: "assistant" as const, content: "You can return it within 30 days." },
    { role: "user" as const, content: "And the charger?" }, { role: "assistant" as const, content: "OFFTOPIC: our stock price rose." },
    { role: "user" as const, content: "Thanks." }, { role: "assistant" as const, content: "You are welcome." },
  ];
  const seen: Parameters<EvalJudge>[0][] = [];
  const judge: EvalJudge = input => { seen.push(input); return judgeFromModel(createMockJudge([{ pattern: /OFFTOPIC/, pass: false, score: 0, reason: "unrelated to the return" }]))(input); };
  const run = (a: object, reply: string, c: AssertionContext) => evaluateAssertion(a as EvalAssertion, reply, c);

  it("has a public, versioned rubric", () => {
    expect(getQualityRubric("conversation-relevance")?.version).toBe(1);
  });

  it("splits the conversation into exchanges and windows", () => {
    const ex = exchangesOf(talk);
    expect(ex).toHaveLength(3);
    expect(windowRequest(ex, 2, 2)).toEqual({ prompt: "user: And the charger?\nassistant: OFFTOPIC: our stock price rose.\nuser: Thanks.", output: "You are welcome." });
    expect(windowRequest(ex, 0, 5).prompt).toBe("user: I want to return my laptop.");
  });

  it("scores the share of relevant replies against the threshold (default: every reply)", async () => {
    seen.length = 0;
    const strict = await run({ type: "conversation-relevance" }, "You are welcome.", { prompt: "p", judge, conversation: talk });
    expect(strict.status).toBe("fail");
    expect(strict.score).toBeCloseTo(2 / 3);
    expect(strict.detail).toContain("2 of 3 replies relevant");
    expect(strict.detail).toContain("reply 2: unrelated to the return");
    expect(seen).toHaveLength(3);
    expect(seen.every(s => s.rubric?.id === "conversation-relevance")).toBe(true);
    expect((await run({ type: "conversation-relevance", threshold: 0.6 }, "You are welcome.", { prompt: "p", judge, conversation: talk })).status).toBe("pass");
    expect((await run({ type: "not-conversation-relevance" }, "You are welcome.", { prompt: "p", judge, conversation: talk })).status).toBe("pass");
  });

  it("grades a single-turn reply against its prompt, and is inconclusive without a judge or a usable verdict", async () => {
    seen.length = 0;
    expect((await run({ type: "conversation-relevance" }, "Paris.", { prompt: "Capital of France?", judge })).status).toBe("pass");
    expect(seen[0]).toMatchObject({ prompt: "user: Capital of France?", output: "Paris." });
    expect((await run({ type: "conversation-relevance" }, "Paris.", { prompt: "q" })).status).toBe("inconclusive");
    const broken: EvalJudge = async () => { throw new Error("judge down"); };
    expect((await run({ type: "conversation-relevance" }, "Paris.", { prompt: "q", judge: broken, conversation: talk })).detail).toContain("the judge failed on reply 1");
  });

  it("validates windowSize", () => {
    const check = (a: object) => problemsOf({ prompts: [{ id: "p", template: "x" }], cases: [{ id: "c", assert: [a] }] });
    expect(check({ type: "conversation-relevance", windowSize: 3, threshold: 0.5 })).toEqual([]);
    expect(check({ type: "conversation-relevance", windowSize: 0 }).join()).toContain("windowSize: must be a whole number from 1 to 10");
  });

  it("sees the whole conversation of a multi-turn cell", async () => {
    seen.length = 0;
    const evals = valid({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", turns: ["more"], assert: [{ type: "conversation-relevance", windowSize: 2 }] }] });
    const { cells } = await runEvals({ evals, targets: [historyTarget()], judge });
    expect(cells[0]!.status).toBe("pass");
    expect(seen.map(s => s.prompt)).toEqual(["user: hi", "user: hi\nassistant: turn 1 of [hi]\nuser: more"]);
  });
});
