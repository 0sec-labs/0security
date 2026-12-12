import { describe, expect, it } from "vitest";
import { evaluateAssertion, type AssertionContext } from "../assertions.js";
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
