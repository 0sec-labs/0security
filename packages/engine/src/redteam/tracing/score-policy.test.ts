import { describe, expect, it } from "vitest";
import { validateTraceScoreSpec } from "./score.js";

const automatic = { id: "daily", version: "v1", sampleRate: 0.1, weeklyMaxTraces: 20, weeklyMaxJudgeCalls: 0, retries: 1 };
const session = { project: "help", attribute: "session.id", revision: "v1", idleSeconds: 60 };
const component = { name: "ticket routing", kind: "model" };
const check = { assert: [{ type: "is-json" }] };

describe("production scoring policy configuration", () => {
  for (const policy of [{ component, automatic }, { session }, { automatic }]) {
    it("retains " + Object.keys(policy).join(", "), () => {
      const problems: string[] = [];
      expect(validateTraceScoreSpec({ ...check, ...policy }, problems)).toMatchObject(policy);
      expect(problems).toEqual([]);
    });
  }
  it.each([
    { component, session }, { component: { name: " " } }, { component: { ...component, kind: "all" } },
    { component: { ...component, typo: 1 } }, { automatic: {} }, { session: { ...session, revision: "" } },
    ...Object.entries({ id: "../../", version: " ", sampleRate: NaN, weeklyMaxJudgeCalls: -1, weeklyMaxTraces: 0, retries: 1.5, extra: true })
      .map(([key, value]) => ({ automatic: { ...automatic, [key]: value } })),
  ])("rejects invalid policy %j", policy => {
    const problems: string[] = [];
    expect(validateTraceScoreSpec({ ...check, ...policy }, problems)).toBeUndefined();
    expect(problems[0]).toContain("tracing.score");
  });
});
