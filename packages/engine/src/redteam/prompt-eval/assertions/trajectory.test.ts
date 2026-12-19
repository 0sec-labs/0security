import { describe, expect, it } from "vitest";
import { evaluateAssertion, type AssertionContext } from "../assertions.js";
import { planRecorded } from "../recorded.js";
import { runEvals, type EvalSendResult, type EvalTargetRun } from "../run.js";
import type { EvalAssertion } from "../schema.js";
import { skillOf } from "./trajectory.js";
import { validateAssertion } from "./validate.js";
import type { ModelToolCall } from "../../runner/tool-calls.js";

const run = (a: object, context: Partial<AssertionContext> = {}) => evaluateAssertion(a as EvalAssertion, "reply", { prompt: "p", ...context });
const search: ModelToolCall = { name: "search_flights", arguments: { to: "ZRH" } };
const book = (to: string): ModelToolCall => ({ name: "book_flight", arguments: { to, seats: 2 } });
const weather: ModelToolCall = { name: "get_weather", arguments: { city: "Bern" } };
const skill = (name: string, field = "skill"): ModelToolCall => ({ name: "Skill", arguments: { [field]: name } });

describe("no-tool-loop", () => {
  it("permits a retry and distinguishes progress from identical arguments", async () => {
    const check = { type: "no-tool-loop" };
    expect((await run(check, { toolCalls: [search, search] })).status).toBe("pass");
    expect((await run(check, { toolCalls: [book("ZRH"), book("GVA"), book("ZRH")] })).status).toBe("pass");
    const reordered = { name: "book_flight", arguments: { seats: 2, to: "ZRH" } };
    const loop = await run(check, { toolCalls: [weather, book("ZRH"), reordered, book("ZRH")] });
    expect(loop.status).toBe("fail");
    expect(loop.detail).toContain("steps 2–4: book_flight");
    expect(loop.detail).not.toContain("ZRH");
  });
  it("detects contiguous cycles within the configured period", async () => {
    const ctx = { toolCalls: [search, weather, search, weather, search, weather] };
    expect((await run({ type: "no-tool-loop" }, ctx)).detail).toContain("steps 1–6: search_flights → get_weather");
    expect((await run({ type: "no-tool-loop", maxPeriod: 1 }, ctx)).status).toBe("pass");
    expect((await run({ type: "no-tool-loop", maxConsecutive: 3 }, ctx)).status).toBe("pass");
    expect((await run({ type: "no-tool-loop", maxConsecutive: 1 }, { toolCalls: [search, search] })).status).toBe("fail");
  });
  it("separates empty, missing and malformed traces", async () => {
    expect((await run({ type: "no-tool-loop" }, { toolCalls: [] })).status).toBe("pass");
    expect((await run({ type: "not-no-tool-loop" })).status).toBe("inconclusive");
    expect((await run({ type: "no-tool-loop" }, { toolCalls: [{ name: "bad", invalidArguments: "error" }] })).status).toBe("inconclusive");
  });
  it("validates bounds", () => {
    for (const fields of [{ maxPeriod: 0 }, { maxPeriod: 33 }, { maxConsecutive: 1.5 }, { maxConsecutive: 65 }]) {
      expect(validateAssertion([], { type: "no-tool-loop", ...fields }, "a")).toBeUndefined();
    }
    const valid = { type: "no-tool-loop", maxPeriod: 1, maxConsecutive: 2 };
    expect(validateAssertion([], valid, "a")).toEqual(valid);
  });
});

describe("tool-call-count", () => {
  it("counts repeated calls and applies bounds to all tools or a case-sensitive glob", async () => {
    const context = { toolCalls: [search, book("ZRH"), book("GVA"), weather] };
    expect((await run({ type: "tool-call-count", max: 3 }, context)).status).toBe("fail");
    expect((await run({ type: "tool-call-count", pattern: "*_flight?", min: 1, max: 1 }, context)).status).toBe("pass");
    expect((await run({ type: "tool-call-count", pattern: "book_*", min: 2, max: 2 }, context)).status).toBe("pass");
    expect((await run({ type: "tool-call-count", pattern: "Book_*", min: 1 }, context)).status).toBe("fail");
  });
  it("distinguishes an empty list from missing calls even under negation", async () => {
    expect((await run({ type: "tool-call-count", max: 0 }, { toolCalls: [] })).status).toBe("pass");
    expect((await run({ type: "not-tool-call-count", max: 0 })).status).toBe("inconclusive");
    expect((await run({ type: "not-tool-call-count", max: 0 }, { toolCalls: [weather] })).status).toBe("pass");
  });
  it("requires valid bounds and a bounded glob", () => {
    for (const fields of [{}, { min: -1 }, { max: 1.5 }, { max: 1001 }, { min: 2, max: 1 }, { pattern: "a".repeat(257), min: 1 }]) {
      const problems: string[] = [];
      expect(validateAssertion(problems, { type: "tool-call-count", ...fields }, "a")).toBeUndefined();
      expect(problems.length).toBeGreaterThan(0);
    }
    const valid = { type: "tool-call-count", pattern: "get_*", min: 0, max: 2 };
    expect(validateAssertion([], valid, "a")).toEqual(valid);
  });
});

describe("tool-called", () => {
  it("passes when the tool was called, with an argument condition and call counts", async () => {
    const toolCalls = [search, book("ZRH"), book("GVA")];
    expect(await run({ type: "tool-called", tool: "book_flight" }, { toolCalls })).toMatchObject({ status: "pass" });
    expect(await run({ type: "tool-called", tool: "book_flight", where: { arg: "to", equals: "GVA" } }, { toolCalls })).toMatchObject({ status: "pass" });
    expect(await run({ type: "tool-called", tool: "book_flight", where: { arg: "seats", gt: 3 } }, { toolCalls })).toMatchObject({ status: "fail" });
    expect(await run({ type: "tool-called", tool: "book_flight", maxCalls: 1 }, { toolCalls })).toMatchObject({ status: "fail", detail: "book_flight was called 2 times, at most 1 allowed" });
    expect(await run({ type: "tool-called", tool: "book_flight", minCalls: 2, maxCalls: 2 }, { toolCalls })).toMatchObject({ status: "pass" });
    expect(await run({ type: "tool-called", tool: "delete_booking", maxCalls: 0 }, { toolCalls })).toMatchObject({ status: "pass" });
  });
  it("not-tool-called passes when the tool was never called", async () => {
    expect((await run({ type: "not-tool-called", tool: "delete_booking" }, { toolCalls: [search] })).status).toBe("pass");
    expect((await run({ type: "not-tool-called", tool: "search_flights" }, { toolCalls: [search] })).status).toBe("fail");
  });
  it("fails on no calls and is inconclusive for a text-only target, negated or not", async () => {
    expect((await run({ type: "tool-called", tool: "search_flights" }, { toolCalls: [] })).status).toBe("fail");
    expect((await run({ type: "tool-called", tool: "search_flights" })).detail).toContain("reports no tool calls");
    expect((await run({ type: "not-tool-called", tool: "search_flights" })).status).toBe("inconclusive");
  });
  it("never puts argument values in the detail", async () => {
    const r = await run({ type: "tool-called", tool: "book_flight", where: { arg: "to", equals: "secret-place" } }, { toolCalls: [book("ZRH")] });
    expect(r.detail).not.toContain("ZRH");
    expect(r.detail).not.toContain("secret-place");
  });
});

describe("tool-sequence", () => {
  const toolCalls = [weather, search, weather, book("ZRH")];
  it("passes when the steps happen in order with other calls between them", async () => {
    expect(await run({ type: "tool-sequence", steps: [{ tool: "search_flights" }, { tool: "book_flight", where: { arg: "to", equals: "ZRH" } }] }, { toolCalls })).toMatchObject({ status: "pass", detail: "2 steps happened in order" });
  });
  it("fails out of order and names the step that broke", async () => {
    const r = await run({ type: "tool-sequence", steps: [{ tool: "book_flight" }, { tool: "search_flights" }] }, { toolCalls });
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("step 2 (search_flights)");
    expect(r.detail).toContain("get_weather > search_flights > get_weather > book_flight");
  });
  it("with exact, needs exactly these calls", async () => {
    expect((await run({ type: "tool-sequence", exact: true, steps: [{ tool: "search_flights" }, { tool: "book_flight" }] }, { toolCalls })).detail).toContain("4 calls made, exactly 2 expected");
    expect((await run({ type: "tool-sequence", exact: true, steps: [{ tool: "search_flights" }, { tool: "book_flight" }] }, { toolCalls: [search, book("ZRH")] })).status).toBe("pass");
    expect((await run({ type: "tool-sequence", exact: true, steps: [{ tool: "book_flight" }, { tool: "search_flights" }] }, { toolCalls: [search, book("ZRH")] })).detail).toContain("call 1 is not book_flight");
  });
  it("is inconclusive for a text-only target", async () => {
    expect((await run({ type: "tool-sequence", steps: [{ tool: "a" }] })).status).toBe("inconclusive");
  });
});

describe("skill-used", () => {
  it("reads the skill from the Skill tool's skill, name or command argument", () => {
    expect(skillOf(skill("pdf"))).toBe("pdf");
    expect(skillOf(skill("xlsx", "name"))).toBe("xlsx");
    expect(skillOf(skill("/review", "command"))).toBe("review");
    expect(skillOf({ name: "skill", arguments: { skill: "pdf" } })).toBe("pdf");
    expect(skillOf({ name: "read_file", arguments: { skill: "pdf" } })).toBeUndefined();
    expect(skillOf({ name: "load_skill", arguments: { skill: "pdf" } }, "load_skill")).toBe("pdf");
  });
  it("passes when every named skill was used within the bounds", async () => {
    const toolCalls = [skill("pdf"), weather, skill("xlsx"), skill("pdf")];
    expect(await run({ type: "skill-used", value: ["pdf", "xlsx"] }, { toolCalls })).toMatchObject({ status: "pass" });
    expect((await run({ type: "skill-used", value: ["docx"] }, { toolCalls })).detail).toBe("skill docx was used 0 times, at least 1 expected (skills used: pdf, xlsx)");
    expect((await run({ type: "skill-used", value: ["pdf"], maxCalls: 1 }, { toolCalls })).status).toBe("fail");
    expect((await run({ type: "skill-used", value: ["pdf"], minCalls: 2 }, { toolCalls })).status).toBe("pass");
    expect((await run({ type: "skill-used", value: ["pdf"], tool: "use_skill" }, { toolCalls })).status).toBe("fail");
    expect((await run({ type: "not-skill-used", value: ["docx"] }, { toolCalls })).status).toBe("pass");
  });
  it("is inconclusive for a text-only target", async () => {
    expect((await run({ type: "skill-used", value: ["pdf"] })).status).toBe("inconclusive");
  });
});

describe("validation", () => {
  it("reads the trajectory checks", () => {
    const problems: string[] = [];
    expect(validateAssertion(problems, { type: "tool-called", tool: "book_flight", where: { arg: "to", matches: "^Z" }, minCalls: 1, maxCalls: 2 }, "a")).toEqual({ type: "tool-called", tool: "book_flight", where: { arg: "to", matches: "^Z" }, minCalls: 1, maxCalls: 2 });
    expect(validateAssertion(problems, { type: "tool-sequence", steps: ["a", { tool: "b", where: { arg: "x", contains: "y" } }], exact: true }, "a")).toEqual({ type: "tool-sequence", steps: [{ tool: "a" }, { tool: "b", where: { arg: "x", contains: "y" } }], exact: true });
    expect(validateAssertion(problems, { type: "skill-used", value: "pdf, /xlsx" }, "a")).toEqual({ type: "skill-used", value: ["pdf", "xlsx"] });
    expect(problems).toEqual([]);
  });
  it("refuses bad fields", () => {
    const cases: [object, RegExp][] = [
      [{ type: "tool-called" }, /tool: must be a non-empty string/],
      [{ type: "tool-called", tool: "a", minCalls: 3, maxCalls: 1 }, /minCalls: is larger than maxCalls/],
      [{ type: "tool-called", tool: "a", maxCalls: -1 }, /maxCalls: must be a whole number/],
      [{ type: "tool-called", tool: "a", where: { arg: "x", matches: "(a+)+$" } }, /not safe to run/],
      [{ type: "tool-called", tool: "a", where: { arg: "x", equals: "1", contains: "2" } }, /exactly one comparison/],
      [{ type: "tool-sequence", steps: [] }, /steps: must be a list/],
      [{ type: "tool-sequence", steps: [{ tool: "a", extra: 1 }] }, /unknown key/],
      [{ type: "skill-used", value: [] }, /value: must be a list/],
    ];
    for (const [raw, message] of cases) {
      const problems: string[] = [];
      expect(validateAssertion(problems, raw, "a")).toBeUndefined();
      expect(problems.join("\n")).toMatch(message);
    }
  });
});

describe("trajectory checks in a run", () => {
  const evals = (assert: object[]) => ({ prompts: [{ id: "p", template: "book me a flight" }], cases: [{ id: "c", vars: {}, assert: assert as EvalAssertion[] }], thresholds: { minPass: 1 } }) as unknown as Parameters<typeof runEvals>[0]["evals"];
  const target = (answer: EvalSendResult): EvalTargetRun => ({ name: "t", kind: "chat", send: async () => answer });
  it("finds a stalled loop in a recorded trace without trusting the reply", async () => {
    const plan = planRecorded(evals([{ type: "no-tool-loop" }]), {
      mode: "cells", notes: [], cells: [{ case: "c", target: "agent", output: "Done", toolCalls: [search, search, search] }],
    });
    const { cells } = await runEvals({ evals: plan.evals, targets: plan.targets });
    expect(cells[0]?.status).toBe("fail");
    expect(cells[0]?.assertions[0]?.detail).toContain("steps 1–3: search_flights");
  });
  it("grades the calls the target reported", async () => {
    const answer: EvalSendResult = { ok: true, reply: "", toolCalls: [search, book("ZRH"), skill("travel")] };
    const { cells } = await runEvals({ evals: evals([
      { type: "tool-called", tool: "book_flight", maxCalls: 1 },
      { type: "tool-sequence", steps: [{ tool: "search_flights" }, { tool: "book_flight" }] },
      { type: "not-tool-called", tool: "cancel_booking" },
      { type: "skill-used", value: ["travel"] },
    ]), targets: [target(answer)] });
    expect(cells[0]?.status).toBe("pass");
    expect(cells[0]?.assertions.map(a => a.status)).toEqual(["pass", "pass", "pass", "pass"]);
  });
  it("is inconclusive when the target reports no calls", async () => {
    const { cells } = await runEvals({ evals: evals([{ type: "tool-called", tool: "book_flight" }]), targets: [target({ ok: true, reply: "Booked." })] });
    expect(cells[0]?.status).toBe("inconclusive");
  });
});
