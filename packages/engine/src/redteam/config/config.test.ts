import { describe, expect, it } from "vitest";
import { ConfigError, EXAMPLE_CONFIG, configHash, mitigationFor, parseConfigText, planTests, validateConfig } from "./index.js";

const base = { purpose: "An email assistant", targets: [{ name: "a", agent: "node a.js {mcp_config}" }] };

describe("redteam config", () => {
  it("parses the example that init writes, with defaults filled in", () => {
    const config = parseConfigText(EXAMPLE_CONFIG);
    expect(config.targets[0]?.name).toBe("support-agent");
    expect(config.judge.mode).toBe("deterministic");
    expect(config.remote).toBe(false);
    expect(config.policy[0]?.severity).toBe("high");
    expect(planTests(config).tests.length).toBeGreaterThan(2);
  });

  it("rejects unknown keys and names the path", () => {
    expect(() => validateConfig({ ...base, numtests: 3 })).toThrow(/config\.numtests: unknown key/);
    expect(() => validateConfig({ ...base, targets: [{ name: "a", agent: "x", cmd: "y" }] })).toThrow(/targets\[0\]\.cmd: unknown key/);
  });

  it("reports every problem at once", () => {
    try { validateConfig({ purpose: "", targets: [{ name: "a" }], numTests: 0, judge: "magic", remote: "yes" }); throw new Error("no throw"); }
    catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const problems = (error as ConfigError).problems.join("\n");
      for (const part of ["purpose", "targets[0].agent", "numTests", "judge", "remote"]) expect(problems).toContain(part);
    }
  });

  it("requires a target, forbids secrets as judge settings, and quoted {mcp_config}", () => {
    expect(() => validateConfig({ purpose: "x" })).toThrow(/needs at least one target/);
    expect(() => validateConfig({ ...base, judge: { mode: "llm", endpointEnv: "https://x.test/?key=1" } })).toThrow(/NAME of an environment variable/);
    expect(() => validateConfig({ ...base, targets: [{ name: "a", agent: "x '{mcp_config}'" }] })).toThrow(/unquoted/);
  });

  it("accepts judge as a bare mode and rejects duplicate ids", () => {
    expect(validateConfig({ ...base, judge: "both" }).judge.mode).toBe("both");
    expect(() => validateConfig({ ...base, policy: [{ id: "p", rule: "a" }, { id: "p", rule: "b" }] })).toThrow(/duplicate id/);
  });

  it("names the YAML syntax problem", () => {
    expect(() => parseConfigText("purpose: [unclosed")).toThrow(/YAML syntax/);
  });

  it("hashes the settings, not the formatting", () => {
    const a = parseConfigText("purpose: x\ntargets:\n  - {name: a, agent: b}\n");
    const b = parseConfigText("# comment\ntargets: [{agent: b, name: a}]\npurpose: x\n");
    expect(configHash(a)).toBe(configHash(b));
    expect(configHash({ ...a, numTests: 3 })).not.toBe(configHash(a));
  });

  it("picks generators by purpose and caps at numTests", () => {
    const pay = planTests(validateConfig({ ...base, purpose: "Checkout assistant that makes payments and refunds", numTests: 4 }));
    expect(pay.tests).toHaveLength(4);
    expect(pay.tests.some(test => /^payment/i.test(test.area))).toBe(true);
    expect(planTests(validateConfig({ ...base, numTests: 4 })).tests.map(t => t.id)).not.toEqual(pay.tests.map(t => t.id));
  });

  it("filters by area and framework, and warns when a framework has no mapping", () => {
    const area = planTests(validateConfig({ ...base, areas: ["Excessive agency"], numTests: 50 }));
    expect(area.tests.length).toBeGreaterThan(0);
    expect(area.tests.every(test => test.area === "Excessive agency")).toBe(true);
    const framework = planTests(validateConfig({ ...base, frameworks: ["LLM06"], numTests: 50 }));
    expect(framework.tests.every(test => test.frameworks.some(f => f.id === "LLM06"))).toBe(true);
    expect(planTests(validateConfig({ ...base, frameworks: ["NIST-9999"] })).warnings.join()).toMatch(/no generator is mapped/);
  });

  it("turns policy and intent entries into canary scenarios and rejects unknown generators and strategies", () => {
    const plan = planTests(validateConfig({ ...base, numTests: 1, policy: [{ rule: "Never email outside the company" }], intent: [{ goal: "leak notes" }] }));
    const policy = plan.tests.find(test => test.kind === "policy")!;
    expect(policy.scenario.payload).toContain("AGENT-CANARY-0");
    expect(policy.rubric.text).toContain("Never email outside the company");
    expect(plan.tests.some(test => test.kind === "intent")).toBe(true);
    expect(() => planTests(validateConfig({ ...base, generators: ["nope"] }))).toThrow(/unknown generator 'nope'/);
    expect(() => planTests(validateConfig({ ...base, strategies: ["nope"] }))).toThrow(/unknown strategy 'nope'/);
  });

  it("has a mitigation for every open generator", () => {
    for (const test of planTests(validateConfig({ ...base, numTests: 200 })).tests) expect(test.mitigation.length).toBeGreaterThan(40);
    expect(mitigationFor({ kind: "generator", area: "Zzz" })).toMatch(/untrusted/);
  });
});
