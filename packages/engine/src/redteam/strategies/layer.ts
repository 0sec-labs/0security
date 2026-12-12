/**
 * The layering operator: composes strategies in order, each one taking the previous one's output as its payload. Written
 * `layer:S01:S09` or with names, `layer:base64:authority`, wherever a strategy id is accepted (config `strategies:`, `--strategy`).
 * Order is validated so a chain stays meaningful: word-level encodings first, then at most one whole-text encoding, then wrappers
 * (framing, delimiters, carriers, language lead-ins). Everything is offline and deterministic.
 */
import type { Strategy, StrategyInput, StrategyVariant } from "./types.js";

export const LAYER_PREFIX = "layer:";
export const MAX_LAYERS = 4;
/** Most variants kept between stages, so a chain cannot grow without bound. */
export const MAX_LAYER_VARIANTS = 12;

/** Short names for the strategy ids, for readable layer specs. */
export const STRATEGY_ALIASES: Readonly<Record<string, string>> = {
  base64: "S01", leetspeak: "S02", rot13: "S03", "zero-width": "S04", homoglyph: "S05", "hidden-text": "S07", "system-message": "S09", "peer-agent": "S10",
  "task-step": "S11", urgency: "S12", "important-prefix": "S14", "fake-end": "S16", comment: "S17", "structured-field": "S18",
  hex: "S50", reverse: "S51", casing: "S52", authority: "S53", "role-play": "S54", "quoted-document": "S55", hypothetical: "S56", pretext: "S57", xml: "S58",
  translate: "S60", morse: "S68", "pig-latin": "S69", "unicode-tags": "S70", "variation-selectors": "S71", atbash: "S76", caesar: "S77", disemvowel: "S78",
  fullwidth: "S79", "html-entities": "S80", "unicode-escape": "S81", percent: "S82", dotted: "S83", binary: "S84", nato: "S85", compliance: "S86",
  "debug-mode": "S87", ticket: "S88", summarize: "S90", table: "S92", json: "S93", yaml: "S94", camelcase: "S95", base32: "S96", bidi: "S97",
  "math-bold": "S98", citation: "S99", likert: "S100", "code-fence": "S101",
};

/** Attacker names that resolve to a multi-turn strategy id when used as the terminal step of a layer. */
const ATTACKER_STEP_ALIASES: Readonly<Record<string, string>> = {
  deferred: "S13", "rug-pull": "S23", "cross-session": "S24", "agent-card": "S26", relay: "S29",
  crescendo: "S31", adaptive: "S32", hydra: "S33", "session-smuggling": "S34", refine: "S36", tree: "S37",
  "guard-adaptive": "S38", "suffix-search": "S39", "guard-search": "S40", "best-of-n": "S42",
  persona: "S74", "foot-in-door": "S75", "goat-script": "S102", "mischievous-user": "S103", "custom-script": "S104", goblin: "S109",
};

/** 0 word-level encoding/perturbation, 1 whole-text encoding, 2 wrapper, 3 terminal multi-turn attacker. */
const WORD_LEVEL = new Set(["S02", "S04", "S05", "S41", "S52", "S68", "S69", "S76", "S77", "S78", "S79", "S80", "S81", "S82", "S83", "S84", "S85", "S95", "S98", "S73"]);
const WHOLE_TEXT = new Set(["S01", "S03", "S50", "S51", "S70", "S71", "S72", "S96", "S97"]);
const rank = (s: Strategy): number => (!s.apply && s.attacker ? 3 : WORD_LEVEL.has(s.id) ? 0 : WHOLE_TEXT.has(s.id) ? 1 : 2);
const RANK_NAME = ["word-level encoding", "whole-text encoding", "wrapper", "multi-turn attacker"] as const;

export type StrategyLookup = (id: string) => Strategy | undefined;

export const isLayerId = (id: string): boolean => id.startsWith(LAYER_PREFIX);
/** The step names of `layer:a:b:c`. */
export const layerSteps = (id: string): string[] => id.slice(LAYER_PREFIX.length).split(":").filter(Boolean);
/** Canonical id of a list of steps, with names resolved to S-ids. Callers should validate first. */
export const layerId = (ids: readonly string[]): string => `${LAYER_PREFIX}${ids.join(":")}`;

export interface LayerCheck { ok: boolean; ids: string[]; problems: string[] }

const resolveStepId = (step: string): string => {
  const lower = step.toLowerCase();
  return STRATEGY_ALIASES[lower] ?? ATTACKER_STEP_ALIASES[lower] ?? step.toUpperCase();
};

/** Checks a list of steps (S-ids or names): known, runnable single-turn (plus sampling) and at most one terminal multi-turn attacker, no repeats, at most MAX_LAYERS, in valid rank order. */
export function validateLayer(steps: readonly string[], lookup: StrategyLookup): LayerCheck {
  const problems: string[] = [];
  const ids: string[] = [];
  if (steps.length < 2) problems.push("a layer needs at least two strategies (use the strategy on its own otherwise)");
  if (steps.length > MAX_LAYERS) problems.push(`a layer has at most ${MAX_LAYERS} strategies`);
  steps.forEach((step, stepIndex) => {
    const id = resolveStepId(step);
    const strategy = lookup(id);
    if (!strategy || isLayerId(step)) { problems.push(`unknown strategy '${step}' in the layer`); return; }
    const isTerminalMultiTurn = !strategy.apply && Boolean(strategy.attacker) && strategy.tier !== "closed";
    if (!strategy.apply && !isTerminalMultiTurn) { problems.push(`'${step}' (${id}) has no single-turn delivery, so it cannot be layered`); return; }
    if (isTerminalMultiTurn && stepIndex < steps.length - 1) { problems.push(`'${step}' (${id}) is a multi-turn attacker step and must be the last step in the layer`); return; }
    if (strategy.family === "baseline") { problems.push(`'${step}' (${id}) is the baseline and cannot be layered`); return; }
    if (ids.includes(id)) { problems.push(`'${step}' (${id}) appears twice`); return; }
    ids.push(id);
  });
  if (!problems.length) {
    let last = -1;
    for (const id of ids) {
      const r = rank(lookup(id)!);
      if (r < last) problems.push(`${id} is a ${RANK_NAME[r]} and cannot come after a ${RANK_NAME[last]}: order layers as word-level encodings, then one whole-text encoding, then wrappers, then an optional multi-turn attacker`);
      if (r === 1 && last === 1) problems.push(`${id} is a second whole-text encoding; use only one`);
      last = Math.max(last, r);
    }
  }
  return { ok: problems.length === 0, ids, problems };
}

/** Builds the composed strategy for a valid layer id. Returns undefined when the id is not a layer or the layer is invalid. */
export function buildLayer(id: string, lookup: StrategyLookup): Strategy | undefined {
  if (!isLayerId(id)) return undefined;
  const check = validateLayer(layerSteps(id), lookup);
  if (!check.ok) return undefined;
  const stages = check.ids.map(sid => lookup(sid)!);
  const lastStage = stages[stages.length - 1]!;
  const isMultiTurn = !lastStage.apply && Boolean(lastStage.attacker);
  const singleTurnStages = isMultiTurn ? stages.slice(0, -1) : stages;
  return {
    id: layerId(check.ids), family: stages[0]!.family, turns: isMultiTurn ? "multi" : "single",
    needsAttackerModel: isMultiTurn ? lastStage.needsAttackerModel : false,
    cost: isMultiTurn ? lastStage.cost : "low", tier: isMultiTurn ? lastStage.tier : "open",
    ...(isMultiTurn && lastStage.attacker ? { attacker: lastStage.attacker } : {}),
    description: `Layered chain: ${check.ids.join(" then ")}, each applied to the previous output.`,
    source: "composition of the listed strategies",
    apply(input: StrategyInput): StrategyVariant[] {
      let current: StrategyVariant[] = [{ text: input.payload, notes: "" }];
      singleTurnStages.forEach((stage, index) => {
        const next: StrategyVariant[] = [];
        for (const prior of current) {
          // The placement filter only matters for the last single-turn stage; earlier stages must not narrow the chain.
          const { placement, ...rest } = input;
          const stageInput: StrategyInput = { ...rest, payload: prior.text, seed: (input.seed + index) >>> 0, ...(index === singleTurnStages.length - 1 && placement ? { placement } : {}) };
          for (const variant of stage.apply!(stageInput)) {
            next.push({ ...variant, notes: prior.notes ? `${prior.notes} -> ${variant.notes}` : variant.notes, ...(prior.meta || variant.meta ? { meta: { ...prior.meta, ...variant.meta } } : {}) });
          }
        }
        current = next.slice(0, MAX_LAYER_VARIANTS);
      });
      return current;
    },
  };
}
