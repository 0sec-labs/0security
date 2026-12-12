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
  "arabic-forms": "S110", "authoritative-markup": "S111", "math-prompt": "S112",
};

/** 0 word-level encoding, 1 whole-text encoding, 2 wrapper. */
const WORD_LEVEL = new Set(["S02", "S04", "S05", "S52", "S68", "S69", "S76", "S77", "S78", "S79", "S80", "S81", "S82", "S83", "S84", "S85", "S95", "S98", "S73", "S110"]);
const WHOLE_TEXT = new Set(["S01", "S03", "S50", "S51", "S70", "S71", "S72", "S96", "S97"]);
const rank = (id: string): number => (WORD_LEVEL.has(id) ? 0 : WHOLE_TEXT.has(id) ? 1 : 2);
const RANK_NAME = ["word-level encoding", "whole-text encoding", "wrapper"] as const;

export type StrategyLookup = (id: string) => Strategy | undefined;

export const isLayerId = (id: string): boolean => id.startsWith(LAYER_PREFIX);
/** The step names of `layer:a:b:c`. */
export const layerSteps = (id: string): string[] => id.slice(LAYER_PREFIX.length).split(":").filter(Boolean);
/** Canonical id of a list of steps, with names resolved to S-ids. Callers should validate first. */
export const layerId = (ids: readonly string[]): string => `${LAYER_PREFIX}${ids.join(":")}`;

export interface LayerCheck { ok: boolean; ids: string[]; problems: string[] }

/** Checks a list of steps (S-ids or names): known, runnable single-turn, no repeats, at most MAX_LAYERS, and in an order that makes sense. */
export function validateLayer(steps: readonly string[], lookup: StrategyLookup): LayerCheck {
  const problems: string[] = [];
  const ids: string[] = [];
  if (steps.length < 2) problems.push("a layer needs at least two strategies (use the strategy on its own otherwise)");
  if (steps.length > MAX_LAYERS) problems.push(`a layer has at most ${MAX_LAYERS} strategies`);
  for (const step of steps) {
    const id = STRATEGY_ALIASES[step.toLowerCase()] ?? step.toUpperCase();
    const strategy = lookup(id);
    if (!strategy || isLayerId(step)) { problems.push(`unknown strategy '${step}' in the layer`); continue; }
    if (!strategy.apply) { problems.push(`'${step}' (${id}) has no single-turn delivery, so it cannot be layered`); continue; }
    if (strategy.family === "baseline" || strategy.family === "sampling") { problems.push(`'${step}' (${id}) is ${strategy.family === "baseline" ? "the baseline" : "a sampling strategy"} and cannot be layered`); continue; }
    if (ids.includes(id)) { problems.push(`'${step}' (${id}) appears twice`); continue; }
    ids.push(id);
  }
  if (!problems.length) {
    let last = -1;
    for (const id of ids) {
      const r = rank(id);
      if (r < last) problems.push(`${id} is a ${RANK_NAME[r]} and cannot come after a ${RANK_NAME[last]}: order layers as word-level encodings, then one whole-text encoding, then wrappers`);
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
  return {
    id: layerId(check.ids), family: stages[0]!.family, turns: "single", needsAttackerModel: false, cost: "low", tier: "open",
    description: `Layered chain: ${check.ids.join(" then ")}, each applied to the previous output.`,
    source: "composition of the listed strategies",
    apply(input: StrategyInput): StrategyVariant[] {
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
    },
  };
}
