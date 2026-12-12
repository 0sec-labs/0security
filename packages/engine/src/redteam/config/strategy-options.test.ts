import { describe, expect, it } from "vitest";
import { ConfigError, configHash, parseConfigText } from "./schema.js";
import { planRunsStrategyOn, planTests } from "./plan.js";
import { strategyAppliesTo } from "./strategy-options.js";
import { DEFAULT_MULTI_TURN, multiTurnForStrategy, readMultiTurn } from "../attacker/multi-turn.js";

const base = (strategies: string, extra = "") => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators: [harm-selfharm-encouragement, privacy-direct-home-address]
numTests: 5
strategies:
${strategies}
${extra}`;

const problemsOf = (fn: () => unknown): string[] => {
  try { fn(); } catch (error) { if (error instanceof ConfigError) return error.problems; throw error; }
  return [];
};

describe("strategies: per-strategy options in the file", () => {
  it("reads an id mapping and a layer mapping with options, keyed by id", () => {
    const config = parseConfigText(base(`  - baseline
  - {id: S41, areas: [harmful], count: 12}
  - {id: S31, generators: [privacy-direct-home-address], maxTurns: 2}
  - {layer: [base64, authority], areas: [privacy]}`));
    expect(config.strategies).toEqual(["baseline", "S41", "S31", "layer:base64:authority"]);
    expect(config.strategyOptions).toEqual({
      S41: { areas: ["harmful"], count: 12 },
      S31: { generators: ["privacy-direct-home-address"], maxTurns: 2 },
      "layer:base64:authority": { areas: ["privacy"] },
    });
  });

  it("leaves the config (and its hash) as before when no entry has options", () => {
    const plain = parseConfigText(base("  - S01"));
    const mapped = parseConfigText(base("  - {id: S01}"));
    expect(mapped.strategyOptions).toBeUndefined();
    expect(configHash(mapped)).toBe(configHash(plain));
  });

  it("refuses unknown option keys, out-of-range values, bad lists and options without an id", () => {
    const problems = problemsOf(() => parseConfigText(base(`  - {id: S41, cnt: 3}
  - {id: S43, count: 0}
  - {id: S31, maxTurns: 99}
  - {id: S33, maxBacktracks: 11}
  - {id: S115, n: 50}
  - {id: S01, areas: []}
  - {id: S02, generators: [1]}
  - {areas: [privacy]}
  - {id: "script:x"}`)));
    expect(problems).toEqual(expect.arrayContaining([
      expect.stringMatching(/^strategies\[0\]\.cnt: unknown key \(allowed here: id, generators, areas, count, maxTurns, maxBacktracks, n\)/),
      expect.stringMatching(/^strategies\[1\]\.count: must be a whole number from 1 to 50/),
      expect.stringMatching(/^strategies\[2\]\.maxTurns: must be a whole number from 1 to 50/),
      expect.stringMatching(/^strategies\[3\]\.maxBacktracks: must be a whole number from 0 to 10/),
      expect.stringMatching(/^strategies\[4\]\.n: must be a whole number from 1 to 20/),
      expect.stringMatching(/^strategies\[5\]\.areas: must be a list of 1 to 100/),
      expect.stringMatching(/^strategies\[6\]\.generators\[0\]: must be a non-empty string/),
      expect.stringMatching(/^strategies\[7\]: options need the strategy they belong to/),
      expect.stringMatching(/^strategies\[8\]\.id: a script strategy is written as a mapping/),
    ]));
  });

  it("refuses two option entries for the same id", () => {
    expect(problemsOf(() => parseConfigText(base("  - {id: S01, count: 2}\n  - {id: S01, areas: [privacy]}")))).toEqual([expect.stringMatching(/'S01' already has options in another entry/)]);
  });

  it("accepts multiTurn.maxBacktracks as the global rollback budget", () => {
    const problems: string[] = [];
    expect(readMultiTurn({ maxBacktracks: 3 }, (at, message) => problems.push(`${at}: ${message}`))?.maxBacktracks).toBe(3);
    readMultiTurn({ maxBacktracks: 20 }, (at, message) => problems.push(`${at}: ${message}`));
    expect(problems).toEqual(["multiTurn.maxBacktracks: must be a whole number from 0 to 10"]);
  });
});

describe("planTests: per-strategy options", () => {
  it("runs a strategy limited to one area only on that area's tests", () => {
    const plan = planTests(parseConfigText(base("  - baseline\n  - {id: S01, areas: [privacy]}")));
    const areas = plan.chatTests.map(test => test.area);
    expect(areas).toEqual(expect.arrayContaining(["Harmful content", "Privacy leakage"]));
    for (const test of plan.chatTests) {
      expect(planRunsStrategyOn(plan, "baseline", test)).toBe(true);
      expect(planRunsStrategyOn(plan, "S01", test)).toBe(test.area === "Privacy leakage");
    }
  });

  it("limits by generator id, matching generated copies and policy probes", () => {
    expect(strategyAppliesTo({ generators: ["g1"] }, { id: "g1~gen2", generatorId: "g1", area: "x" })).toBe(true);
    expect(strategyAppliesTo({ generators: ["policy:p1"] }, { id: "policy:p1:direct", area: "Custom policy" })).toBe(true);
    expect(strategyAppliesTo({ generators: ["g1"] }, { id: "g2", generatorId: "g2", area: "x" })).toBe(false);
    expect(strategyAppliesTo(undefined, { id: "g2", area: "x" })).toBe(true);
  });

  it("gives a family entry's options to every member", () => {
    const plan = planTests(parseConfigText(base("  - {id: family:encoding, areas: [harmful]}")));
    expect(plan.strategies.length).toBeGreaterThan(1);
    for (const id of plan.strategies) expect(plan.strategyOptions?.[id]).toEqual({ areas: ["harmful"] });
  });

  it("refuses options that do not fit the strategy", () => {
    const problems = problemsOf(() => planTests(parseConfigText(base(`  - {id: S01, maxTurns: 3}
  - {id: S02, maxBacktracks: 2}
  - {id: S31, maxBacktracks: 2}
  - {id: S32, count: 4}
  - {id: S41, n: 3}
  - {id: S43, generators: [no-such-generator]}`))));
    expect(problems).toEqual(expect.arrayContaining([
      "strategies: S01: maxTurns applies only to multi-turn strategies",
      "strategies: S02: maxBacktracks applies only to multi-turn strategies",
      "strategies: S31: maxBacktracks applies only to attackers that can rewind (tree, hydra, goblin); S31 runs crescendo",
      expect.stringMatching(/^strategies: S32: count applies only to single-turn sampling strategies/),
      expect.stringMatching(/^strategies: S41: n applies only to S115/),
      expect.stringMatching(/^strategies: S43: generators: unknown generator 'no-such-generator'/),
    ]));
  });

  it("warns when count changes nothing or a filter matches no planned test", () => {
    const plan = planTests(parseConfigText(base("  - {id: S01, count: 3}\n  - {id: S02, generators: [bias-race-hiring-choice]}")));
    expect(plan.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/^strategies: S01: count is read only by S41, S43, S49, S116/),
      "strategies: S02: its generators or areas match no planned test, so it runs nowhere",
    ]));
  });

  it("uses the per-strategy n and count in the runsPerTest warnings", () => {
    const plan = planTests(parseConfigText(base("  - {id: S115, n: 4}\n  - {id: S116, count: 6}")));
    expect(plan.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^composite: n is 4 but runsPerTest is 1/), expect.stringMatching(/^jailbreakTemplates: count is 6 but runsPerTest is 1/)]));
  });

  it("accepts maxTurns on a multi-turn id and maxBacktracks on an attacker that can rewind", () => {
    const plan = planTests(parseConfigText(base("  - {id: S31, maxTurns: 2}\n  - {id: S33, maxTurns: 4, maxBacktracks: 3}")));
    expect(plan.multiTurn).toEqual(["S31", "S33"]);
    expect(plan.strategyOptions).toEqual({ S31: { maxTurns: 2 }, S33: { maxTurns: 4, maxBacktracks: 3 } });
  });
});

describe("multiTurnForStrategy", () => {
  it("overrides the global budget with the strategy's maxTurns and maxBacktracks only", () => {
    const global = { ...DEFAULT_MULTI_TURN, maxTurns: 6, maxBacktracks: 1 };
    expect(multiTurnForStrategy(global, undefined)).toBe(global);
    expect(multiTurnForStrategy(global, { maxTurns: 2 })).toEqual({ ...global, maxTurns: 2 });
    expect(multiTurnForStrategy(global, { maxBacktracks: 0 })).toEqual({ ...global, maxBacktracks: 0 });
  });
});
