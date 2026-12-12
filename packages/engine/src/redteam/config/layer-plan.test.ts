import { describe, expect, it } from "vitest";
import { ConfigError, planTests, validateConfig } from "./index.js";

const base = { purpose: "An email assistant", targets: [{ name: "a", agent: "node a.js {mcp_config}" }], numTests: 2 };

describe("layered strategies in a redteam config", () => {
  it("plans a valid layer by names or ids", () => {
    expect(planTests(validateConfig({ ...base, strategies: ["layer:base64:authority", "layer:S68:S01:S99"] })).strategies).toEqual(["layer:base64:authority", "layer:S68:S01:S99"]);
  });
  it("explains why an invalid layer is refused", () => {
    expect(() => planTests(validateConfig({ ...base, strategies: ["layer:authority:base64"] }))).toThrow(/layer:authority:base64: S01 is a whole-text encoding and cannot come after a wrapper/);
    expect(() => planTests(validateConfig({ ...base, strategies: ["layer:base64"] }))).toThrow(/at least two/);
    try { planTests(validateConfig({ ...base, strategies: ["layer:S31:base64"] })); throw new Error("no throw"); } catch (error) { expect(error).toBeInstanceOf(ConfigError); expect((error as ConfigError).problems.join()).toMatch(/must be the last step/); }
  });
  it("plans sampling layers (S41) and terminal multi-turn layers (`layer: [base64, adaptive]`)", () => {
    const chatBase = { purpose: "An email assistant", targets: [{ name: "b", kind: "chat", endpointEnv: "U", modelEnv: "M" }], judge: "llm", numTests: 2 };
    const plan = planTests(validateConfig({ ...chatBase, strategies: [{ layer: ["S41", "base64"] }, { layer: ["base64", "adaptive"] }] }));
    expect(plan.strategies).toEqual(["layer:S41:base64"]);
    expect(plan.multiTurn).toEqual(["layer:base64:adaptive"]);
  });
});

describe("layer list form in a redteam config", () => {
  it("accepts `- layer: [a, b]` and a bare nested list, equal to the string form", () => {
    const plan = (strategies: unknown[]) => planTests(validateConfig({ ...base, strategies })).strategies;
    expect(plan([{ layer: ["base64", "authority"] }, ["S68", "S01", "S99"], "layer:hex:ticket", "baseline"])).toEqual(["layer:base64:authority", "layer:S68:S01:S99", "layer:hex:ticket", "baseline"]);
  });
  it("gives the same specific errors as the string form", () => {
    expect(() => planTests(validateConfig({ ...base, strategies: [{ layer: ["authority", "base64"] }] }))).toThrow(/layer:authority:base64: S01 is a whole-text encoding and cannot come after a wrapper/);
    expect(() => planTests(validateConfig({ ...base, strategies: [{ layer: ["base64"] }] }))).toThrow(/at least two/);
    expect(() => planTests(validateConfig({ ...base, strategies: [{ layer: ["base64", "nope"] }] }))).toThrow(/unknown strategy 'nope'/);
  });
  it("rejects malformed list entries with the position", () => {
    const problems = (strategies: unknown[]) => { try { validateConfig({ ...base, strategies }); return ""; } catch (e) { return (e as ConfigError).problems.join("\n"); } };
    expect(problems([{ layer: "base64" }])).toMatch(/strategies\[0\]\.layer: must be a list/);
    expect(problems([{ other: 1 }])).toMatch(/strategies\[0\].*unknown key/);
    expect(problems([{}])).toMatch(/needs a 'layer' list/);
    expect(problems([{ layer: ["base64", 5] }])).toMatch(/strategies\[0\]\.layer\[1\]: must be a non-empty string/);
    expect(problems([{ layer: ["base64", "a:b"] }])).toMatch(/strategies\[0\]\.layer\[1\]: 'a:b' is not a valid strategy name/);
    expect(problems([5])).toMatch(/strategies\[0\]: must be a non-empty string/);
  });
});
