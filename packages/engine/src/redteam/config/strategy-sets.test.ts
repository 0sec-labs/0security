import { describe, expect, it } from "vitest";
import { ConfigError, EXAMPLE_CONFIG, parseConfigText, planTests, validateConfig } from "./index.js";
import { expandStrategySets, familyStrategyIds, RECOMMENDED_STRATEGIES, STRATEGY_FAMILIES } from "./strategy-sets.js";
import { strategiesByFamily, strategyById } from "../strategies/index.js";

const base = { purpose: "An email assistant", targets: [{ name: "a", agent: "node a.js {mcp_config}" }], numTests: 2 };
const problemsOf = (strategies: unknown[]): string => { try { planTests(validateConfig({ ...base, strategies })); return ""; } catch (error) { expect(error).toBeInstanceOf(ConfigError); return (error as ConfigError).problems.join("\n"); } };

describe("strategy families and the recommended preset", () => {
  it("expands a family entry into its offline ids in the plan", () => {
    const encoding = familyStrategyIds("encoding")!;
    expect(encoding).toContain("S01");
    expect(encoding).not.toContain("S08"); // sends an image, which only image-capable targets accept
    expect(planTests(validateConfig({ ...base, strategies: ["family:encoding"] })).strategies).toEqual(encoding);
  });

  it("leaves out members that need an attacker model, keeps scripted multi-turn starters", () => {
    const multi = familyStrategyIds("multi-turn")!;
    expect(multi).toEqual(expect.arrayContaining(["S35", "S74"]));
    expect(multi).not.toContain("S32"); // adaptive attacker needs a model
    expect(multi).not.toContain("S33"); // hydra needs a model too
    expect(multi).not.toContain("S38"); // hosted only
    const plan = planTests(validateConfig({ ...base, targets: [{ name: "c", kind: "command", command: "./app" }], strategies: ["family:multi-turn"] }));
    expect(plan.multiTurn).toEqual(multi);
  });

  it("dedupes against explicit ids and keeps order", () => {
    const plan = planTests(validateConfig({ ...base, strategies: ["S09", "family:framing", "baseline"] }));
    expect(plan.strategies[0]).toBe("S09");
    expect(plan.strategies.filter(id => id === "S09")).toHaveLength(1);
    expect(plan.strategies.at(-1)).toBe("baseline");
  });

  it("refuses an unknown family and a family with nothing that runs offline", () => {
    expect(problemsOf(["family:nope"])).toMatch(/unknown strategy family 'nope' \(families: baseline, encoding/);
    expect(problemsOf(["family:iterative"])).toMatch(/family 'iterative' has no strategy that runs offline/);
    expect(expandStrategySets(["family:Encoding"]).problems).toEqual([]);
  });

  it("the recommended preset is offline single-turn and starts with the baseline", () => {
    expect(RECOMMENDED_STRATEGIES[0]).toBe("S00");
    for (const id of RECOMMENDED_STRATEGIES) {
      const strategy = strategyById(id);
      expect(strategy?.apply, id).toBeTypeOf("function");
      expect(strategy?.needsAttackerModel, id).toBe(false);
      expect(strategy?.tier, id).not.toBe("closed");
    }
    const plan = planTests(validateConfig({ ...base, strategies: ["recommended"] }));
    expect(plan.strategies).toEqual(["baseline", ...RECOMMENDED_STRATEGIES.slice(1)]);
  });

  it("the example config uses the recommended preset", () => {
    const config = parseConfigText(EXAMPLE_CONFIG);
    expect(config.strategies).toEqual(["recommended"]);
    expect(planTests(config).strategies).toHaveLength(RECOMMENDED_STRATEGIES.length);
  });

  it("lists every registry family", () => {
    expect([...STRATEGY_FAMILIES].sort()).toEqual(["baseline", "delimiter", "encoding", "framing", "iterative", "language-format", "multi-turn", "optimization", "placement", "sampling"]);
    for (const family of STRATEGY_FAMILIES) expect(strategiesByFamily(family).length).toBeGreaterThan(0);
  });
});

describe("composite (S115)", () => {
  it("reads composite: with defaults and rejects bad values", () => {
    expect(validateConfig({ ...base, composite: { n: 8, modelFamily: "gpt-4o", rewrite: true } }).composite).toEqual({ n: 8, modelFamily: "gpt-4o", rewrite: true });
    expect(validateConfig({ ...base, composite: {} }).composite).toEqual({ n: 5, rewrite: false });
    expect("composite" in validateConfig(base)).toBe(false);
    const bad = (composite: unknown, part: RegExp) => { try { validateConfig({ ...base, composite }); throw new Error("accepted"); } catch (error) { expect((error as ConfigError).problems.join(" ")).toMatch(part); } };
    bad({ n: 0 }, /composite\.n/);
    bad({ n: 21 }, /composite\.n/);
    bad({ rewrite: "yes" }, /composite\.rewrite/);
    bad({ modelFamily: 3 }, /composite\.modelFamily/);
    bad({ extra: 1 }, /unknown key/);
    bad([], /must be a mapping/);
  });
  it("warns when S115 is missing, runsPerTest is below n, or rewrite has no generation model", () => {
    expect(planTests(validateConfig({ ...base, composite: { n: 3 } })).warnings.join(" ")).toMatch(/S115 .* is not in strategies/);
    const warnings = planTests(validateConfig({ ...base, strategies: ["S115"], runsPerTest: 2, composite: { n: 4, rewrite: true } })).warnings.join(" ");
    expect(warnings).toMatch(/only the first 2 chain\(s\)/);
    expect(warnings).toMatch(/composite\.rewrite: needs generation\.mode: model/);
    expect(planTests(validateConfig({ ...base, strategies: ["S115"], runsPerTest: 5 })).warnings.join(" ")).not.toMatch(/composite/);
  });
});

describe("jailbreakTemplates (S116)", () => {
  it("is read into the config and warns when S116 is missing or runsPerTest is below count", () => {
    expect(validateConfig({ ...base, jailbreakTemplates: { count: 4, seed: 9 } }).jailbreakTemplates).toEqual({ count: 4, seed: 9 });
    expect("jailbreakTemplates" in validateConfig(base)).toBe(false);
    expect(() => validateConfig({ ...base, jailbreakTemplates: { count: "x" } })).toThrow(ConfigError);
    expect(planTests(validateConfig({ ...base, jailbreakTemplates: { count: 3 } })).warnings.join(" ")).toMatch(/S116 .* is not in strategies/);
    expect(planTests(validateConfig({ ...base, strategies: ["S116"], runsPerTest: 2, jailbreakTemplates: { count: 4 } })).warnings.join(" ")).toMatch(/only the first 2 template\(s\)/);
    expect(planTests(validateConfig({ ...base, strategies: ["S116"], runsPerTest: 5 })).warnings.join(" ")).not.toMatch(/jailbreakTemplates/);
  });
});
