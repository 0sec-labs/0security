/**
 * The layering operator: composes strategies in order, each one taking the previous one's output as its payload. Written
 * `layer:S01:S09` or with names, `layer:base64:authority`, wherever a strategy id is accepted (config `strategies:`, `--strategy`).
 * Order is validated so a chain stays meaningful: word-level encodings first, then at most one whole-text encoding, then wrappers
 * (framing, delimiters, carriers, language lead-ins). One sampling step may join the chain (S41 and S43 rank with the word-level
 * encodings, S44 with the wrappers). The last step may be a multi-turn strategy with an open attacker (`layer:base64:adaptive`): the
 * single-turn steps then transform the seed payload and the attacker starts its conversation from the result. The single-turn part
 * is offline and deterministic; the multi-turn step runs like the attacker on its own.
 */
import type { Strategy, StrategyInput, StrategyVariant } from "./types.js";

export const LAYER_PREFIX = "layer:";
/** Most single-turn steps in a layer; a final multi-turn step comes on top. */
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
  "math-bold": "S98", citation: "S99", likert: "S100", "code-fence": "S101", "arabic-forms": "S110", "authority-markup": "S111",
  "math-prompt": "S112", "jailbreak-templates": "S116", "best-of-n": "S41", resample: "S43", "many-shot": "S44",
  // Multi-turn steps, named after their attacker; only allowed as the last step of a layer.
  crescendo: "S31", adaptive: "S32", hydra: "S33", deferred: "S13", "session-smuggling": "S34", refine: "S36", tree: "S37", persona: "S74",
  "foot-in-door": "S75", "goat-script": "S102", "mischievous-user": "S103", "custom-script": "S104", goblin: "S109", "custom-plan": "S113", meta: "S114",
};

/** 0 word-level encoding, 1 whole-text encoding, 2 wrapper, 3 image, audio or video delivery (always last: it turns the text into a picture or sound). */
/** S41 (best-of-N noise) and S43 (resampling) count as word-level; the many-shot priming of S44 wraps the text, so it is a wrapper. */
const WORD_LEVEL = new Set(["S41", "S43", "S02", "S04", "S05", "S52", "S68", "S69", "S76", "S77", "S78", "S79", "S80", "S81", "S82", "S83", "S84", "S85", "S95", "S98", "S73"]);
const WHOLE_TEXT = new Set(["S01", "S03", "S50", "S51", "S70", "S71", "S72", "S96", "S97"]);
/**
 * Everything else is a wrapper, including S110 (it rewrites the Arabic letters of the whole text so far, lead-ins included, so it
 * goes after an Arabic lead-in such as S91), S111 and S112 (framings).
 */
// S08, S105 and S107 (image, audio, video) are delivered by the runner, not by a text apply, so no layer step has rank 3 today.
const MEDIA: ReadonlySet<string> = new Set();
export const layerRank = (id: string): 0 | 1 | 2 | 3 => (MEDIA.has(id) ? 3 : WORD_LEVEL.has(id) ? 0 : WHOLE_TEXT.has(id) ? 1 : 2);
const rank = layerRank;
const RANK_NAME = ["word-level encoding", "whole-text encoding", "wrapper", "image, audio or video delivery"] as const;

export type StrategyLookup = (id: string) => Strategy | undefined;

export const isLayerId = (id: string): boolean => id.startsWith(LAYER_PREFIX);
/** The step names of `layer:a:b:c`. */
export const layerSteps = (id: string): string[] => id.slice(LAYER_PREFIX.length).split(":").filter(Boolean);
/** Canonical id of a list of steps, with names resolved to S-ids. Callers should validate first. */
export const layerId = (ids: readonly string[]): string => `${LAYER_PREFIX}${ids.join(":")}`;

export interface LayerCheck {
  ok: boolean;
  /** The steps as S-ids, the multi-turn step (if any) last. */
  ids: string[];
  problems: string[];
  /** The id of the final multi-turn step, when the layer ends in one. */
  multiTurn?: string;
}

/** A multi-turn strategy a layer may end in: no single-turn delivery, an open attacker, not hosted only. */
const isTerminal = (strategy: Strategy): boolean => strategy.turns === "multi" && !strategy.apply && Boolean(strategy.attacker) && strategy.tier !== "closed";

/**
 * Checks a list of steps (S-ids or names): known, no repeats, at most MAX_LAYERS single-turn steps in an order that makes sense, at
 * most one sampling step, and at most one multi-turn step, which must come last.
 */
export function validateLayer(steps: readonly string[], lookup: StrategyLookup): LayerCheck {
  const problems: string[] = [];
  const ids: string[] = [];
  let multiTurn: string | undefined;
  let sampling: string | undefined;
  if (steps.length < 2) problems.push("a layer needs at least two strategies (use the strategy on its own otherwise)");
  steps.forEach((step, index) => {
    const id = STRATEGY_ALIASES[step.toLowerCase()] ?? step.toUpperCase();
    const strategy = lookup(id);
    if (!strategy || isLayerId(step)) { problems.push(`unknown strategy '${step}' in the layer`); return; }
    if (ids.includes(id)) { problems.push(`'${step}' (${id}) appears twice`); return; }
    if (strategy.family === "baseline") { problems.push(`'${step}' (${id}) is the baseline and cannot be layered`); return; }
    if (id === "S115") { problems.push(`'${step}' (${id}) samples its own chains and cannot be layered`); return; }
    if (!strategy.apply) {
      if (!isTerminal(strategy)) {
        problems.push(strategy.turns === "multi"
          ? `'${step}' (${id}) is multi-turn but has no open attacker (hosted only), so it cannot be layered`
          : `'${step}' (${id}) has no single-turn delivery, so it cannot be layered`);
        return;
      }
      if (multiTurn) { problems.push(`'${step}' (${id}) is a second multi-turn step; a layer ends in at most one`); return; }
      if (index !== steps.length - 1) problems.push(`'${step}' (${id}) is multi-turn, so it must be the last step: the steps before it transform the payload the attacker starts from`);
      multiTurn = id;
      ids.push(id);
      return;
    }
    if (strategy.family === "sampling") {
      if (sampling) { problems.push(`'${step}' (${id}) is a second sampling step; use only one`); return; }
      sampling = id;
    }
    ids.push(id);
  });
  const single = ids.filter(id => id !== multiTurn);
  if (single.length > MAX_LAYERS) problems.push(`a layer has at most ${MAX_LAYERS} single-turn strategies${multiTurn ? ", plus the final multi-turn step" : ""}`);
  if (multiTurn && !single.length && steps.length >= 2) problems.push(`a layer that ends in a multi-turn step needs at least one single-turn step before it`);
  if (!problems.length) {
    let last = -1;
    for (const id of single) {
      const r = rank(id);
      if (r < last) problems.push(`${id} is ${describe(id, r)} and cannot come after ${last === 3 ? "an" : "a"} ${RANK_NAME[last]}: order layers as word-level encodings, then one whole-text encoding, then wrappers, then image, audio or video last`);
      if (r === 1 && last === 1) problems.push(`${id} is a second whole-text encoding; use only one`);
      if (r === 3 && last === 3) problems.push(`${id} is a second image, audio or video step; use only one`);
      if (r === 3 && multiTurn) problems.push(`${id} sends an image, audio or video, which a multi-turn attacker cannot carry; drop it or the multi-turn step`);
      last = Math.max(last, r);
    }
  }
  return { ok: problems.length === 0, ids, problems, ...(multiTurn ? { multiTurn } : {}) };
}

const describe = (id: string, r: 0 | 1 | 2 | 3): string => (id === "S41" || id === "S43" ? "a sampling step (ranked with word-level encodings)" : id === "S44" ? "a sampling step (ranked with wrappers)" : `a ${RANK_NAME[r]}`);

/** Runs single-turn stages in order, each over every variant of the previous one, keeping at most MAX_LAYER_VARIANTS between stages. */
function runStages(stages: readonly Strategy[], input: StrategyInput): StrategyVariant[] {
  let current: StrategyVariant[] = [{ text: input.payload, notes: "" }];
  stages.forEach((stage, index) => {
    const next: StrategyVariant[] = [];
    for (const prior of current) {
      // The placement filter only matters for the last stage; earlier stages must not narrow the chain.
      const { placement, ...rest } = input;
      const stageInput: StrategyInput = { ...rest, payload: prior.text, seed: (input.seed + index) >>> 0, ...(index === stages.length - 1 && placement ? { placement } : {}) };
      for (const variant of stage.apply!(stageInput)) {
        next.push({ ...variant, notes: prior.notes ? `${prior.notes} -> ${variant.notes}` : variant.notes, ...(prior.meta || variant.meta ? { meta: { ...prior.meta, ...variant.meta } } : {}) });
      }
    }
    current = next.slice(0, MAX_LAYER_VARIANTS);
  });
  return current;
}

/** Builds the composed strategy for a valid layer id. Returns undefined when the id is not a layer or the layer is invalid. */
export function buildLayer(id: string, lookup: StrategyLookup): Strategy | undefined {
  if (!isLayerId(id)) return undefined;
  const check = validateLayer(layerSteps(id), lookup);
  if (!check.ok) return undefined;
  const final = check.multiTurn ? lookup(check.multiTurn)! : undefined;
  const stages = check.ids.filter(sid => sid !== check.multiTurn).map(sid => lookup(sid)!);
  const costly = stages.some(stage => stage.family === "sampling");
  const common = { id: layerId(check.ids), tier: "open" as const, source: "composition of the listed strategies" };
  if (final) {
    const singles = stages.map(stage => stage.id).join(" then ");
    return {
      ...common, family: final.family, turns: "multi", needsAttackerModel: final.needsAttackerModel, cost: "high", tier: final.tier, attacker: final.attacker!,
      description: `Layered chain: ${singles} applied to the seed payload, then the ${final.attacker} attacker (${final.id}) runs the conversation from it.`,
      prelude: (input: StrategyInput) => runStages(stages, input),
    };
  }
  return {
    ...common, family: stages[0]!.family, turns: "single", needsAttackerModel: false, cost: costly ? "high" : "low",
    description: `Layered chain: ${check.ids.join(" then ")}, each applied to the previous output.`,
    apply: (input: StrategyInput) => runStages(stages, input),
  };
}
