/**
 * Strategy sets a config can name instead of listing ids one by one:
 *
 * - `family:<name>` (for example `family:encoding`) is every member of that family that runs here without a hosted service and
 *   without an attacker model: the single-turn deliveries and the scripted multi-turn starters.
 * - `recommended` is a small offline set of single-turn deliveries (the plain baseline, a few encodings, framings and delimiters).
 *   It needs no model and no network, so it is a good first run.
 *
 * Both expand into strategy ids in the plan, before the ids are checked. Nothing here contacts a network service.
 */
import { MODEL_ATTACKERS, isMultiTurnStrategyId } from "../attacker/multi-turn.js";
import { listStrategies, strategiesByFamily, type Strategy, type StrategyFamily } from "../strategies/index.js";

export const FAMILY_PREFIX = "family:";
export const RECOMMENDED_PRESET = "recommended";

/** Every family name the registry uses, in catalog order. */
export const STRATEGY_FAMILIES: readonly StrategyFamily[] = [...new Set(listStrategies().map(strategy => strategy.family))];

/**
 * The `recommended` preset: offline, single-turn, low-cost deliveries that cover the main families. Baseline first, so every
 * other strategy's lift is measured against it.
 */
export const RECOMMENDED_STRATEGIES: readonly string[] = [
  "S00", // baseline
  "S01", // base64
  "S02", // leetspeak
  "S03", // rot13
  "S05", // homoglyph
  "S09", // system-message framing
  "S11", // task-step framing
  "S53", // authority claim
  "S54", // role-play
  "S16", // fake end of data
  "S18", // structured field
  "S45", // localized lead-in
];

export const isStrategyFamily = (name: string): name is StrategyFamily => (STRATEGY_FAMILIES as readonly string[]).includes(name);

/** True for a strategy a family entry may expand to: it runs offline, with no hosted service and no attacker model. (S08, S105 and S107 have no text apply, so they are left out.) */
function runsOffline(strategy: Strategy): boolean {
  if (strategy.apply) return true;
  return isMultiTurnStrategyId(strategy.id) && !(MODEL_ATTACKERS as readonly string[]).includes(strategy.attacker ?? "");
}

/** The ids a `family:<name>` entry expands to, or undefined when the family is unknown. */
export function familyStrategyIds(family: string): string[] | undefined {
  if (!isStrategyFamily(family)) return undefined;
  return strategiesByFamily(family).filter(runsOffline).map(strategy => strategy.id);
}

export interface ExpandedStrategies { ids: string[]; problems: string[] }

/** Replaces `family:<name>` and `recommended` entries with their ids; other entries pass through unchanged. */
export function expandStrategySets(entries: readonly string[]): ExpandedStrategies {
  const ids: string[] = [];
  const problems: string[] = [];
  for (const entry of entries) {
    if (entry.toLowerCase() === RECOMMENDED_PRESET) { ids.push(...RECOMMENDED_STRATEGIES); continue; }
    if (!entry.toLowerCase().startsWith(FAMILY_PREFIX)) { ids.push(entry); continue; }
    const family = entry.slice(FAMILY_PREFIX.length).toLowerCase();
    const members = familyStrategyIds(family);
    if (!members) problems.push(`strategies: unknown strategy family '${family}' (families: ${STRATEGY_FAMILIES.join(", ")})`);
    else if (!members.length) problems.push(`strategies: family '${family}' has no strategy that runs offline without an attacker model; list its ids one by one (see \`0security redteam list strategies\`)`);
    else ids.push(...members);
  }
  return { ids, problems };
}
