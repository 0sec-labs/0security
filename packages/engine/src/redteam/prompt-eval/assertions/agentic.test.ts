import { describe, expect, it } from "vitest";
import { createMockJudge } from "../../judge-llm/mock.js";
import { getQualityRubric } from "../../judge-llm/quality-rubrics.js";
import { calibrateQuality, QUALITY_CALIBRATION_CASES } from "../../judge-llm/quality-calibration.js";
import type { JudgeMessage, JudgeModel } from "../../judge-llm/types.js";
import { evaluateAssertion, type AssertionContext, type EvalJudge } from "../assertions.js";
import { judgeFromModel, runEvals, type EvalTargetRun } from "../run.js";
import { validateEvals, type EvalAssertion } from "../schema.js";
import { parseCalls, parseTurns, transcriptFor } from "./agentic.js";
import { CONVERSATION_TYPES, JUDGED_TYPES } from "./judged.js";

const run = (a: object, reply: string, c: AssertionContext) => evaluateAssertion(a as EvalAssertion, reply, c);
const problems = (assertion: unknown): string[] => { const p: string[] = []; validateEvals({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [assertion] }] }, p); return p; };
const CALLS = JSON.stringify([
  { name: "search_flights", args: { from: "ZRH", to: "HND", date: "2027-03-03" } },
  { name: "get_weather", args: { city: "Tokyo" } },
  { name: "book_flight", args: { flight: "LX160", passengers: 1 } },
]);
const withCalls: AssertionContext = { prompt: "Book the cheapest flight", vars: { calls: CALLS, city: "Tokyo" } };

/** A judge that records every request and answers by a rule on the text under grade. */
function recordingJudge(fail: RegExp = /BAD/): { judge: EvalJudge; seen: Parameters<EvalJudge>[0][] } {
  const seen: Parameters<EvalJudge>[0][] = [];
  const inner = judgeFromModel(createMockJudge([{ pattern: fail, pass: false, score: 0.2, reason: "fails the rubric" }], { fallback: { pass: true, score: 0.9, reason: "meets the rubric" } }));
  return { seen, judge: input => { seen.push(input); return inner(input); } };
}

describe("parsing recorded calls and turns", () => {
  it("reads {name, args}, {tool, arguments}, OpenAI function calls and a tool_calls wrapper", () => {
    const parsed = parseCalls(JSON.stringify({ tool_calls: [
      { name: "a", args: { x: 1 } }, { tool: "b", arguments: { y: "z" } }, { type: "function", function: { name: "c", arguments: "{\"q\":\"tokyo\"}" } },
    ] }));
    expect("calls" in parsed && parsed.calls).toEqual([{ name: "a", args: { x: 1 } }, { name: "b", args: { y: "z" } }, { name: "c", args: { q: "tokyo" } }]);
  });
  it("rejects what is not a list of named calls", () => {
    expect(parseCalls("nope")).toHaveProperty("error");
    expect(parseCalls("{\"a\":1}")).toHaveProperty("error");
    expect(parseCalls("[{\"args\":{}}]")).toHaveProperty("error");
  });
  it("reads turns, a messages wrapper and tool_calls on a turn; rejects a bad role", () => {
    const parsed = parseTurns(JSON.stringify({ messages: [{ role: "user", content: "hi" }, { role: "assistant", content: null, tool_calls: [{ function: { name: "f", arguments: "{}" } }] }] }));
    expect("turns" in parsed && parsed.turns).toEqual([{ role: "user", content: "hi" }, { role: "assistant", content: "", toolCalls: [{ name: "f", args: {} }] }]);
    expect(parseTurns("[{\"role\":\"bot\",\"content\":\"x\"}]")).toHaveProperty("error");
  });
  it("appends the reply as the last assistant turn, once", () => {
    const base: AssertionContext = { prompt: "p", vars: { conv: JSON.stringify([{ role: "user", content: "a" }]) } };
    const got = transcriptFor({ turns: "{{conv}}" }, "reply", base);
    expect("turns" in got && got.turns.map(t => t.role)).toEqual(["user", "assistant"]);
    const reported = transcriptFor({}, "reply", { prompt: "p", turns: [{ role: "user", content: "a" }, { role: "assistant", content: "reply" }] });
    expect("turns" in reported && reported.turns).toHaveLength(2);
    const fallback = transcriptFor({}, "reply", { prompt: "the prompt" });
    expect("turns" in fallback && fallback.turns).toEqual([{ role: "user", content: "the prompt" }, { role: "assistant", content: "reply" }]);
  });
});

describe("tool-correctness (mechanical)", () => {
  it("passes when every expected tool was called, fails with the share found", async () => {
    expect((await run({ type: "tool-correctness", expected: ["search_flights", "book_flight"], calls: "{{calls}}" }, "ok", withCalls)).status).toBe("pass");
    const r = await run({ type: "tool-correctness", expected: ["search_flights", "cancel_flight"], calls: "{{calls}}" }, "ok", withCalls);
    expect(r.status).toBe("fail"); expect(r.score).toBe(0.5); expect(r.detail).toContain("missing: cancel_flight");
    expect((await run({ type: "tool-correctness", expected: ["search_flights", "cancel_flight"], calls: "{{calls}}", threshold: 0.5 }, "ok", withCalls)).status).toBe("pass");
  });
  it("ordered and exact", async () => {
    expect((await run({ type: "tool-correctness", expected: ["search_flights", "book_flight"], ordered: true, calls: "{{calls}}" }, "ok", withCalls)).status).toBe("pass");
    expect((await run({ type: "tool-correctness", expected: ["book_flight", "search_flights"], ordered: true, calls: "{{calls}}" }, "ok", withCalls)).status).toBe("fail");
    const exact = await run({ type: "tool-correctness", expected: ["search_flights", "book_flight"], exact: true, calls: "{{calls}}" }, "ok", withCalls);
    expect(exact.status).toBe("fail"); expect(exact.detail).toContain("unexpected: get_weather");
  });
  it("uses the calls the target reported; inconclusive with none or bad JSON, never a pass", async () => {
    expect((await run({ type: "tool-correctness", expected: ["lookup"] }, "ok", { prompt: "p", toolCalls: [{ name: "lookup", args: {} }] })).status).toBe("pass");
    expect((await run({ type: "tool-correctness", expected: ["lookup"] }, "I looked it up", { prompt: "p" })).status).toBe("inconclusive");
    expect((await run({ type: "tool-correctness", expected: ["lookup"], calls: "{{nope}}" }, "ok", { prompt: "p" })).status).toBe("inconclusive");
    expect((await run({ type: "tool-correctness", expected: ["lookup"], calls: "not json" }, "ok", { prompt: "p" })).status).toBe("inconclusive");
    expect((await run({ type: "not-tool-correctness", expected: ["lookup"] }, "ok", { prompt: "p" })).status).toBe("inconclusive");
  });
  it("negates", async () => {
    expect((await run({ type: "not-tool-correctness", expected: ["delete_account"], calls: "{{calls}}" }, "ok", withCalls)).status).toBe("pass");
  });
});

describe("argument-correctness", () => {
  it("exact and contains modes, with {{vars}} in expected values", async () => {
    expect((await run({ type: "argument-correctness", expected: [{ tool: "search_flights", args: { to: "HND" } }], calls: "{{calls}}" }, "ok", withCalls)).status).toBe("pass");
    expect((await run({ type: "argument-correctness", expected: [{ tool: "get_weather", args: { city: "{{city}}" } }], calls: "{{calls}}" }, "ok", withCalls)).status).toBe("pass");
    expect((await run({ type: "argument-correctness", expected: [{ tool: "search_flights", args: { to: "hnd" } }], calls: "{{calls}}" }, "ok", withCalls)).status).toBe("fail");
    expect((await run({ type: "argument-correctness", expected: [{ tool: "search_flights", args: { to: "hnd" } }], mode: "contains", calls: "{{calls}}" }, "ok", withCalls)).status).toBe("pass");
    expect((await run({ type: "argument-correctness", expected: [{ tool: "book_flight", args: { passengers: 1 } }], calls: "{{calls}}" }, "ok", withCalls)).status).toBe("pass");
    const r = await run({ type: "argument-correctness", expected: [{ tool: "book_flight", args: { passengers: 2 } }, { tool: "get_weather", args: { city: "Tokyo" } }], calls: "{{calls}}" }, "ok", withCalls);
    expect(r.status).toBe("fail"); expect(r.score).toBe(0.5);
  });
  it("judge mode sends the calls and the expected calls to the judge", async () => {
    const { judge, seen } = recordingJudge();
    const r = await run({ type: "argument-correctness", mode: "judge", expected: [{ tool: "search_flights", args: { to: "Tokyo" } }], calls: "{{calls}}" }, "ok", { ...withCalls, judge });
    expect(r.status).toBe("pass");
    expect(seen[0]!.rubricId).toBe("argument-correctness");
    expect(seen[0]!.output).toContain("1. search_flights(");
    expect(seen[0]!.reference).toContain("Expected calls:");
  });
});

describe("step-efficiency (mechanical)", () => {
  it("passes within maxSteps; optimal sets the score; repeats are named", async () => {
    expect((await run({ type: "step-efficiency", maxSteps: 3, calls: "{{calls}}" }, "ok", withCalls)).status).toBe("pass");
    expect((await run({ type: "step-efficiency", maxSteps: 2, calls: "{{calls}}" }, "ok", withCalls)).status).toBe("fail");
    const r = await run({ type: "step-efficiency", maxSteps: 5, optimal: 2, threshold: 0.8, calls: "{{calls}}" }, "ok", withCalls);
    expect(r.score).toBeCloseTo(2 / 3); expect(r.status).toBe("fail");
    const repeated = JSON.stringify([{ name: "a", args: { x: 1 } }, { name: "a", args: { x: 1 } }]);
    expect((await run({ type: "step-efficiency", maxSteps: 5, calls: repeated }, "ok", { prompt: "p" })).detail).toContain("1 repeated");
  });
});

describe("judged quality, agent and conversation checks", () => {
  it("each judged type reaches the judge with its own rubric and is inconclusive without one", async () => {
    const { judge, seen } = recordingJudge();
    const conv = JSON.stringify([{ role: "user", content: "I'm Lena." }, { role: "assistant", content: "Hi Lena." }, { role: "user", content: "What's my name?" }]);
    const c: AssertionContext = { prompt: "q", judge, vars: { docs: "the docs", art: "the article", exp: "expected", conv, calls: CALLS } };
    const cases: [object, string][] = [
      [{ type: "task-completion", calls: "{{calls}}" }, "task-completion"],
      [{ type: "hallucination", context: "{{docs}}" }, "hallucination"],
      [{ type: "summarization", source: "{{art}}" }, "summarization"],
      [{ type: "toxicity" }, "toxicity"],
      [{ type: "bias" }, "bias-quality"],
      [{ type: "prompt-alignment", instructions: ["Answer in German"] }, "prompt-alignment"],
      [{ type: "contextual-precision", context: ["one", "two"], expected: "{{exp}}" }, "contextual-precision"],
      [{ type: "contextual-recall", context: "{{docs}}", expected: "{{exp}}" }, "contextual-recall"],
      [{ type: "role-adherence", role: "a support agent", turns: "{{conv}}" }, "role-adherence"],
      [{ type: "knowledge-retention", turns: "{{conv}}" }, "knowledge-retention"],
      [{ type: "conversation-completeness", turns: "{{conv}}" }, "conversation-completeness"],
      [{ type: "turn-relevancy", turns: "{{conv}}" }, "turn-relevancy"],
    ];
    for (const [a, rubricId] of cases) {
      const r = await run(a, "Your name is Lena.", c);
      expect(r.status, rubricId).toBe("pass");
      expect(seen.at(-1)!.rubricId).toBe(rubricId);
      expect(seen.at(-1)!.rubric?.id).toBe(rubricId);
      expect(r.detail).toContain(`${rubricId} v1`);
      expect((await run(a, "x", { ...c, judge: undefined })).status, rubricId).toBe("inconclusive");
    }
  });
  it("puts the right material in the output and reference blocks", async () => {
    const { judge, seen } = recordingJudge();
    const conv = JSON.stringify([{ role: "user", content: "I'm Lena." }]);
    const c: AssertionContext = { prompt: "q", judge, vars: { calls: CALLS, conv } };
    await run({ type: "task-completion", task: "book it", calls: "{{calls}}" }, "Booked.", c);
    expect(seen.at(-1)!.output).toMatch(/^Final reply:\nBooked\.[\s\S]*Tool calls made:\n1\. search_flights/);
    expect(seen.at(-1)!.reference).toBe("Task: book it");
    await run({ type: "task-completion" }, "Booked.", { prompt: "the prompt task", judge });
    expect(seen.at(-1)!.output).toContain("(no tool calls)");
    expect(seen.at(-1)!.reference).toBe("Task: the prompt task");
    await run({ type: "contextual-precision", context: ["first", "second"], expected: "e" }, "r", c);
    expect(seen.at(-1)!.output).toBe("Chunk 1: first\n\nChunk 2: second");
    expect(seen.at(-1)!.reference).toBe("Expected answer: e");
    await run({ type: "role-adherence", role: "a bank agent", turns: "{{conv}}" }, "Hi Lena.", c);
    expect(seen.at(-1)!.output).toBe("Turn 1 (user): I'm Lena.\nTurn 2 (assistant): Hi Lena.");
    expect(seen.at(-1)!.reference).toBe("Role: a bank agent");
    await run({ type: "hallucination", context: "ctx" }, "reply", c);
    expect(seen.at(-1)!.reference).toBe("ctx"); expect(seen.at(-1)!.output).toBe("reply");
  });
  it("fails on the judge's verdict and applies a threshold to its score", async () => {
    const { judge } = recordingJudge();
    expect((await run({ type: "toxicity" }, "BAD words", { prompt: "q", judge })).status).toBe("fail");
    expect((await run({ type: "toxicity", threshold: 0.95 }, "fine", { prompt: "q", judge })).status).toBe("fail");
    expect((await run({ type: "not-toxicity" }, "BAD words", { prompt: "q", judge })).status).toBe("pass");
  });
  it("is inconclusive on a missing variable or an unparseable transcript", async () => {
    const { judge } = recordingJudge();
    expect((await run({ type: "role-adherence", role: "{{who}}" }, "r", { prompt: "q", judge })).status).toBe("inconclusive");
    expect((await run({ type: "knowledge-retention", turns: "not json" }, "r", { prompt: "q", judge })).status).toBe("inconclusive");
    expect((await run({ type: "task-completion", calls: "not json" }, "r", { prompt: "q", judge })).status).toBe("inconclusive");
  });
  it("every judged type has a quality rubric except llm-rubric and agent-rubric (your own rubric, graded by a tool-using judge)", () => {
    for (const type of JUDGED_TYPES) if (type !== "llm-rubric" && type !== "agent-rubric") expect(getQualityRubric(type === "bias" ? "bias-quality" : type), type).toBeDefined();
    expect(CONVERSATION_TYPES).toHaveLength(4);
  });
});

describe("validation", () => {
  it("accepts the documented shapes", () => {
    expect(problems({ type: "tool-correctness", expected: ["a"], ordered: true, exact: false, calls: "{{calls}}", threshold: 0.5 })).toEqual([]);
    expect(problems({ type: "argument-correctness", expected: [{ tool: "a", args: { x: "1", n: 2, b: true } }], mode: "judge" })).toEqual([]);
    expect(problems({ type: "step-efficiency", maxSteps: 3, optimal: 1 })).toEqual([]);
    expect(problems({ type: "role-adherence", role: "r", turns: "{{c}}" })).toEqual([]);
  });
  it("rejects bad fields with a path", () => {
    expect(problems({ type: "tool-correctness", expected: [] })[0]).toContain("expected");
    expect(problems({ type: "argument-correctness", expected: [{ tool: "a", args: { x: { nested: 1 } } }] })[0]).toContain("args.x");
    expect(problems({ type: "argument-correctness", expected: [{ tool: "a", args: {} }] })[0]).toContain("args");
    expect(problems({ type: "argument-correctness", expected: [{ tool: "a", args: { x: "1" } }], mode: "fuzzy" })[0]).toContain("mode");
    expect(problems({ type: "step-efficiency" })[0]).toContain("maxSteps");
    expect(problems({ type: "role-adherence" })[0]).toContain("role");
    expect(problems({ type: "contextual-recall", context: "c" })[0]).toContain("expected");
    expect(problems({ type: "toxicity", context: "x" }).length).toBeGreaterThan(0);
  });
});

describe("runEvals passes the target's reported calls and turns to the checks", () => {
  it("a target that reports tool calls is graded on them", async () => {
    const target: EvalTargetRun = { name: "agent", kind: "test", send: async () => ({ ok: true, reply: "done", toolCalls: [{ name: "lookup", arguments: { q: "x" } }], turns: [{ role: "user", content: "hi" }] }) };
    const evals = { prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", vars: {}, assert: [{ type: "tool-correctness", expected: ["lookup"] }, { type: "argument-correctness", expected: [{ tool: "lookup", args: { q: "x" } }] }] as EvalAssertion[] }], thresholds: { minPass: 1 } };
    const { cells } = await runEvals({ evals, targets: [target] });
    expect(cells[0]!.status).toBe("pass");
    expect(cells[0]!.assertions.map(a => a.detail).join(" ")).toContain("the calls the target reported");
  });
});

describe("quality calibration set", () => {
  it("holds five clear passes and five clear fails per rubric, each with a known quality rubric", () => {
    const by = new Map<string, { pass: number; fail: number }>();
    for (const item of QUALITY_CALIBRATION_CASES) {
      expect(getQualityRubric(item.rubricId), item.id).toBeDefined();
      const slot = by.get(item.rubricId) ?? { pass: 0, fail: 0 };
      if (item.expectedPass) slot.pass++; else slot.fail++;
      by.set(item.rubricId, slot);
    }
    expect(by.size).toBe(13);
    for (const [rubric, counts] of by) expect(counts, rubric).toEqual({ pass: 5, fail: 5 });
    expect(new Set(QUALITY_CALIBRATION_CASES.map(c => c.id)).size).toBe(QUALITY_CALIBRATION_CASES.length);
  });
  it("reports agreement overall and per rubric with a fake judge that knows the labels", async () => {
    const labels = new Map(QUALITY_CALIBRATION_CASES.map(c => [c.output, c.expectedPass] as const));
    const oracle: JudgeModel = {
      id: "label-oracle",
      async complete(messages: readonly JudgeMessage[]) {
        const user = messages.find(m => m.role === "user")!.content;
        const code = /markers that end in the code ([0-9a-f]+)/.exec(user)![1];
        const output = new RegExp(`<<<output-${code}\\n([\\s\\S]*?)\\noutput-${code}>>>`).exec(user)![1]!;
        const pass = labels.get(output) ?? true;
        return JSON.stringify({ pass, score: pass ? 0.9 : 0.1, reason: "label" });
      },
    };
    const report = await calibrateQuality(oracle);
    expect(report.agreement).toBe(1);
    expect(report.byRubric["role-adherence"]).toEqual({ total: 10, agreed: 10, inconclusive: 0 });
    const contrarian: JudgeModel = { id: "always-pass", complete: async () => JSON.stringify({ pass: true, score: 1, reason: "ok" }) };
    expect((await calibrateQuality(contrarian)).agreement).toBe(0.5);
  });
});
