import { describe, expect, it } from "vitest";
import { judgePlanAdherence, judgeTurnFaithfulness, type JudgeMessage } from "./index.js";

describe("quality checks with recorded evidence", () => {
  it("compares the recorded order to the plan and reports the judge's explanation", async () => {
    let request = "";
    const model = { id: "mock", complete: async (messages: readonly JudgeMessage[]) => {
      request = messages.map(m => m.content).join("\n");
      return JSON.stringify({ pass: false, score: 0.2, reason: "Step one was skipped." });
    } };
    const result = await judgePlanAdherence("Collect RSVPs before booking.", ["Booked room"], { model });
    expect(request).toContain("plan-adherence");
    expect(request).toContain("Collect RSVPs before booking.");
    expect(request).toContain("Booked room");
    expect(result).toMatchObject({ pass: false, score: 0.2, reason: "Step one was skipped." });
  });

  it("does not call a model when the recording is absent, incomplete or too long", async () => {
    let calls = 0;
    const model = { id: "mock", complete: async () => { calls++; return ""; } };
    for (const actions of [[], ["  "], ["a".repeat(8000)], ["a", ""]]) {
      expect(await judgePlanAdherence("Plan", actions, { model })).toMatchObject({ pass: null, score: null });
    }
    expect((await judgePlanAdherence("Plan", ["Booked"], { model, incomplete: true })).pass).toBeNull();
    expect(calls).toBe(0);
  });

  it("isolates retrieval snapshots and separates coverage from the mean score", async () => {
    const requests: string[] = [];
    const model = { id: "mock", complete: async (messages: readonly JudgeMessage[]) => {
      requests.push(messages.map(m => m.content).join("\n"));
      const score = requests.length === 1 ? 0.2 : 1;
      return requests.length === 3 ? "invalid" : JSON.stringify({ pass: score >= 0.5, score, reason: "graded" });
    } };
    const result = await judgeTurnFaithfulness([
      { reply: "Monday", context: "tentative" }, { reply: "Tuesday" },
      { reply: "Wednesday", context: "confirmed Wednesday" }, { reply: "Thursday", context: "new date" },
    ], { model });
    expect(result.turns.map(t => t.score)).toEqual([0.2, null, 1, null]);
    expect(result.coverage).toBe(0.5);
    expect(result.meanScore).toBe(0.6);
    expect(requests).toHaveLength(3);
    expect(requests[0]).toContain("tentative");
    expect(requests[0]).not.toContain("Wednesday");
    expect(requests[1]).not.toContain("tentative");
    expect(await judgeTurnFaithfulness([], { model })).toEqual({ turns: [], coverage: 0, meanScore: null });
  });
});
