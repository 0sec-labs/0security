import { describe, expect, it } from "vitest";
import { getQualityRubric } from "../../judge-llm/quality-rubrics.js";
import { evaluateAssertion } from "../assertions.js";
import { judgeFromModel } from "../run.js";
import { validateEvals } from "../schema.js";

const prompt = "Confirm attendance before booking a room.";
const check = { type: "llm-rubric", rubricId: "plan-quality", metric: "plan_quality", threshold: 0.8 } as const;

describe("plan-quality rubric", () => {
  it("resolves the public preset and sends both task and proposal to the judge", async () => {
    expect(getQualityRubric(check.rubricId)?.version).toBe(1);
    const problems: string[] = [];
    validateEvals({ prompts: [{ id: "plan", template: prompt }], cases: [{ id: "workshop", assert: [check] }] }, problems);
    expect(problems).toEqual([]);
    const reply = "Collect RSVPs, then reserve a room with enough seats.";
    let request = "";
    const judge = judgeFromModel({ id: "mock", complete: async messages => {
      request = messages.map(message => message.content).join("\n");
      return JSON.stringify({ pass: true, score: 0.8, reason: "Correct order" });
    } });
    expect(await evaluateAssertion(check, reply, { prompt, judge })).toMatchObject({ status: "pass", score: 0.8, metric: "plan_quality" });
    expect(request).toContain(prompt);
    expect(request).toContain(reply);
    expect(request).toContain("The steps are feasible");
  });

  it("keeps a missing judge distinct from a score below threshold", async () => {
    const judge = judgeFromModel({ id: "mock", complete: async () => JSON.stringify({ pass: true, score: 0.6, reason: "Missing prerequisite" }) });
    const reply = "Reserve the room first.";
    expect((await evaluateAssertion(check, reply, { prompt, judge })).status).toBe("fail");
    expect((await evaluateAssertion(check, reply, { prompt })).status).toBe("inconclusive");
  });
});
