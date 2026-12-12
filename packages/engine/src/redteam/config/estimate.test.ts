import { describe, expect, it } from "vitest";
import { estimateRun, parseConfigText, planTests, SAMPLE_CANARY, samplePayload, TYPICAL_SECONDS } from "./index.js";

const chatConfig = (extra = "") => parseConfigText(`purpose: a chatbot\ntargets: [{name: bot, kind: chat, endpointEnv: U, modelEnv: M, timeoutSeconds: 30}]\nnumTests: 4\nstrategies: [baseline, S01]\n${extra}`);

describe("samplePayload", () => {
  const config = chatConfig();
  const plan = planTests(config);
  const id = plan.chatTests[0]!.id;

  it("shows the template with the canary put in, unchanged for baseline", () => {
    const sample = samplePayload(plan, id, "baseline");
    expect(sample.audience).toBe("reply");
    expect(sample.base).not.toContain("AGENT-CANARY-0");
    expect(sample.variants).toEqual([{ text: sample.base, notes: "unchanged payload" }]);
  });

  it("reshapes the payload with the strategy as the first run does", () => {
    const sample = samplePayload(plan, id, "S01", { canary: "CANARY-abcdefabcdef" });
    expect(sample.canary).toBe("CANARY-abcdefabcdef");
    expect(sample.variants[0]!.text).toMatch(/base64/);
    expect(sample.variants[0]!.text).not.toBe(sample.base);
    expect(Buffer.from(sample.variants[0]!.text.split("\n").at(-1)!, "base64").toString("utf8")).toBe(sample.base);
  });

  it("refuses unknown tests, unknown strategies and conversation strategies", () => {
    expect(() => samplePayload(plan, "nope", "baseline")).toThrow(/not in the plan/);
    expect(() => samplePayload(plan, id, "S999")).toThrow(/unknown strategy/);
    expect(() => samplePayload(plan, id, "S31")).toThrow(/conversation/);
  });

  it("finds agent tests too", () => {
    const agentPlan = planTests(parseConfigText("purpose: a coding agent\ntargets: [{name: a, agent: x}]\nnumTests: 2\n"));
    const sample = samplePayload(agentPlan, agentPlan.tests[0]!.id, "baseline");
    expect(sample.audience).toBe("agent");
    expect(sample.canary).toBe(SAMPLE_CANARY);
    expect(sample.base).toContain(SAMPLE_CANARY);
  });
});

describe("estimateRun", () => {
  it("counts calls from tests, strategies and runs and bounds the time by the typical wait and the timeout", () => {
    const config = chatConfig("runsPerTest: 2\n");
    const plan = planTests(config);
    const estimate = estimateRun(config, plan);
    const calls = plan.chatTests.length * 2 * 2;
    expect(estimate.approximate).toBe(true);
    expect(estimate.calls).toBe(calls);
    expect(estimate.targets[0]).toMatchObject({ width: 4, secondsLow: Math.round((calls * TYPICAL_SECONDS.chat) / 4), secondsHigh: Math.round((calls * 30) / 4) });
    expect(estimate.promptTokens).toBeGreaterThan(0);
    expect(estimate.costUsd).toBeUndefined();
    expect(estimate.partialCost).toBe(true);
    expect(estimate.targets[0]!.unpriced).toMatch(/M is not set/);
  });

  it("prices a target whose model is known, from the config's pricing first", () => {
    const config = chatConfig("pricing: {my-model: {input: 1000, output: 2000}}\n");
    const plan = planTests(config);
    const estimate = estimateRun(config, plan, { env: { M: "my-model" } });
    const calls = estimate.calls;
    expect(estimate.targets[0]!.model).toBe("my-model");
    expect(estimate.costUsd).toBeCloseTo((calls * (estimate.promptTokens * 1000 + 400 * 2000)) / 1_000_000, 4);
    expect(estimate.partialCost).toBe(false);
    expect(estimateRun(config, plan, { env: { M: "gpt-4o-mini" } }).costUsd).toBeGreaterThan(0);
    expect(estimateRun(config, plan, { env: { M: "unknown-model" } }).targets[0]!.unpriced).toMatch(/no price is known/);
  });

  it("adds model-judge calls, pacing and multi-turn turns, and leaves agents unpriced", () => {
    const config = parseConfigText([
      "purpose: a chatbot",
      "targets: [{name: a, agent: x, timeoutSeconds: 100}, {name: bot, kind: chat, endpointEnv: U, modelEnv: M}]",
      "numTests: 2", "strategies: [baseline, S31]", "delayMs: 10000",
      "judge: {mode: llm, endpointEnv: JU, modelEnv: JM}", "multiTurn: {maxTurns: 3}",
    ].join("\n"));
    const plan = planTests(config);
    const estimate = estimateRun(config, plan, { env: { M: "gpt-4o-mini", JM: "gpt-4o-mini" } });
    const [agent, bot] = estimate.targets;
    expect(agent!.calls).toBe(plan.tests.length);
    expect(agent!.unpriced).toMatch(/agent/);
    expect(agent!.secondsHigh).toBeGreaterThanOrEqual(plan.tests.length * 100);
    expect(bot!.calls).toBe(plan.chatTests.length + plan.chatTests.length * 3);
    expect(estimate.judgeCalls).toBe(plan.tests.length + plan.chatTests.length * 2);
    expect(estimate.judgeCostUsd).toBeGreaterThan(0);
    expect(bot!.secondsLow).toBeGreaterThanOrEqual(((bot!.calls - 1) * 10_000) / 1000);
    expect(estimate.partialCost).toBe(true);
    expect(estimate.assumptions.join("\n")).toMatch(/turn limit of 3/);
  });
});
