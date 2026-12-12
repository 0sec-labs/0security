/**
 * Per-strategy options in `strategies:`. An entry may be a mapping instead of a bare id:
 *
 *   strategies:
 *     - id: S41
 *       areas: [prompt injection]   # only tests whose area starts with this
 *       count: 12                   # variants a sampling strategy makes (S41, S43, S49, S116)
 *     - id: S32
 *       generators: [harmful-cyber] # only these tests
 *       maxTurns: 8                 # overrides multiTurn.maxTurns for this strategy
 *     - id: S33
 *       maxBacktracks: 3            # rollbacks per conversation (tree, hydra, goblin)
 *     - id: S115
 *       n: 8                        # chains per test, overrides composite.n
 *     - layer: [base64, authority]
 *       areas: [data exfiltration]
 *
 * The file reader checks the keys and bounds (an unknown key is an error); the plan checks that each option fits its strategy and turns
 * the generator and area filters into the test-by-strategy matrix. Nothing here contacts a network service.
 */
import { MAX_BACKTRACKS_LIMITS, MULTI_TURN_LIMITS } from "../attacker/multi-turn.js";
import { COMPOSITE_LIMITS } from "../strategies/composite.js";
import { MAX_VARIANT_COUNT } from "../strategies/registry.js";

/** The option keys of a strategy entry, next to `id` (or `layer`). */
export const STRATEGY_OPTION_KEYS = ["generators", "areas", "count", "maxTurns", "maxBacktracks", "n"] as const;
export const STRATEGY_OPTION_LIMITS = {
  count: { min: 1, max: MAX_VARIANT_COUNT },
  maxTurns: { min: MULTI_TURN_LIMITS.maxTurns.min, max: MULTI_TURN_LIMITS.maxTurns.max },
  maxBacktracks: { min: MAX_BACKTRACKS_LIMITS.min, max: MAX_BACKTRACKS_LIMITS.max },
  n: { min: COMPOSITE_LIMITS.n.min, max: COMPOSITE_LIMITS.n.max },
  list: 100,
  item: 200,
} as const;

export interface StrategyOptions {
  /** Only tests of these generators (a generator id, or `policy:<id>` / `intent:<id>`, matching their generated and translated copies). */
  generators?: string[];
  /** Only tests whose area starts with one of these (case-insensitive), like the top-level `areas:`. */
  areas?: string[];
  /** Variants a sampling strategy makes (StrategyInput.count): S41, S43, S49, and S116 (overrides jailbreakTemplates.count). */
  count?: number;
  /** Multi-turn only: most turns per conversation, overrides multiTurn.maxTurns. */
  maxTurns?: number;
  /** Multi-turn attackers that can rewind (tree, hydra, goblin): most rollbacks per conversation, overrides multiTurn.maxBacktracks. */
  maxBacktracks?: number;
  /** S115 only: composite chains per test, overrides composite.n. */
  n?: number;
}

type Sink = (path: string, message: string) => void;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;

/** True when the mapping carries at least one option key. */
export const hasStrategyOptions = (entry: Record<string, unknown>): boolean => STRATEGY_OPTION_KEYS.some(key => entry[key] !== undefined);

/** Reads the option keys of one strategy entry (other keys are the caller's). Undefined when none is set. */
export function readStrategyOptions(entry: Record<string, unknown>, path: string, add: Sink): StrategyOptions | undefined {
  const out: StrategyOptions = {};
  const list = (key: "generators" | "areas"): void => {
    const value = entry[key];
    if (value === undefined) return;
    if (!Array.isArray(value) || !value.length || value.length > STRATEGY_OPTION_LIMITS.list) { add(`${path}.${key}`, `must be a list of 1 to ${STRATEGY_OPTION_LIMITS.list} ${key === "areas" ? "area names" : "generator ids"}`); return; }
    const items: string[] = [];
    value.forEach((item, index) => {
      if (typeof item !== "string" || !item.trim() || item.length > STRATEGY_OPTION_LIMITS.item || CONTROL.test(item)) { add(`${path}.${key}[${index}]`, `must be a non-empty string of at most ${STRATEGY_OPTION_LIMITS.item} characters`); return; }
      items.push(item.trim());
    });
    if (items.length === value.length) out[key] = [...new Set(items)];
  };
  const whole = (key: "count" | "maxTurns" | "maxBacktracks" | "n"): void => {
    const value = entry[key];
    if (value === undefined) return;
    const { min, max } = STRATEGY_OPTION_LIMITS[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) { add(`${path}.${key}`, `must be a whole number from ${min} to ${max}`); return; }
    out[key] = value;
  };
  list("generators"); list("areas");
  whole("count"); whole("maxTurns"); whole("maxBacktracks"); whole("n");
  return Object.keys(out).length ? out : undefined;
}

/** A test id matches a generator filter entry when it is that id, or a generated (`~`) or per-probe (`:`) copy of it. */
const matchesId = (id: string, wanted: string): boolean => id === wanted || id.startsWith(`${wanted}~`) || id.startsWith(`${wanted}:`);

/** True when a strategy with these options runs on this test. No options (or no filter) means every test. */
export function strategyAppliesTo(options: StrategyOptions | undefined, test: { id: string; generatorId?: string; area: string }): boolean {
  if (!options) return true;
  if (options.generators && !options.generators.some(wanted => test.generatorId === wanted || matchesId(test.id, wanted))) return false;
  if (options.areas) {
    const area = test.area.toLowerCase();
    if (!options.areas.some(wanted => area.startsWith(wanted.toLowerCase()))) return false;
  }
  return true;
}
