/**
 * Per-turn transforms: single-turn strategies (base64, leetspeak, an authority framing, ...) applied to every attacker message of a
 * multi-turn attack just before it is sent. The attacker still writes and sees plain text; only the target receives the transformed
 * message, and each turn keeps both. Set with `multiTurn.perTurnTransform: [base64]` in redteam.yaml or `--per-turn-strategy base64`
 * on `redteam attack`. Offline and deterministic: the seed and the turn number pick one variant.
 */
import { applyChecked, strategyById } from "../strategies/registry.js";
import { layerId, MAX_LAYERS, STRATEGY_ALIASES, validateLayer } from "../strategies/layer.js";
import type { Strategy } from "../strategies/types.js";

/** Turns an attacker message into the text the target receives. Throws an Error with a plain reason when no usable variant is left. */
export type TurnTransform = (message: string, turn: number) => { text: string; notes: string };

/** The steps as S-ids and the single strategy that applies them, or the problems with the list. */
export type PerTurnCheck = { ok: true; ids: string[]; strategy: Strategy } | { ok: false; problems: string[] };

const resolveId = (step: string): string => STRATEGY_ALIASES[step.trim().toLowerCase()] ?? step.trim().toUpperCase();

/**
 * Checks a list of step names or ids: each one a single-turn strategy with an open delivery, no sampling step (one message is sent
 * per turn, not a batch) and no suffix file step, at most MAX_LAYERS of them, in the order a layer accepts.
 */
export function checkPerTurn(steps: readonly string[]): PerTurnCheck {
  const problems: string[] = [];
  if (!steps.length) return { ok: false, problems: ["needs at least one single-turn strategy"] };
  if (steps.length > MAX_LAYERS) return { ok: false, problems: [`has at most ${MAX_LAYERS} strategies`] };
  const ids: string[] = [];
  for (const step of steps) {
    const id = resolveId(step);
    const strategy = step.trim() && !id.startsWith("LAYER:") ? strategyById(id) : undefined;
    if (!strategy) { problems.push(`unknown strategy '${step.slice(0, 40)}'`); continue; }
    if (!strategy.apply || strategy.turns !== "single") { problems.push(`'${step}' (${id}) is not a single-turn transform`); continue; }
    if (strategy.family === "baseline") { problems.push(`'${step}' (${id}) is the baseline and changes nothing`); continue; }
    if (strategy.family === "sampling") { problems.push(`'${step}' (${id}) is a sampling strategy; each turn sends one message`); continue; }
    ids.push(id);
  }
  if (problems.length) return { ok: false, problems };
  if (ids.length === 1) return { ok: true, ids, strategy: strategyById(ids[0]!)! };
  const layer = validateLayer(ids, strategyById);
  if (!layer.ok) return { ok: false, problems: layer.problems };
  return { ok: true, ids, strategy: strategyById(layerId(ids))! };
}

/** The transform for a checked list. Each turn uses seed + turn, so a run is repeatable and turns do not all pick the same variant. */
export function perTurnTransform(steps: readonly string[], options: { canary: string; seed: number }): TurnTransform {
  const check = checkPerTurn(steps);
  if (!check.ok) throw new Error(`per-turn transform ${check.problems.join("; ")}`);
  const { strategy } = check;
  return (message, turn) => {
    const seed = (options.seed + turn) >>> 0;
    const { variants, dropped } = applyChecked(strategy, { payload: message, canary: options.canary, seed });
    if (!variants.length) throw new Error(`the per-turn transform ${strategy.id} gave no usable message${dropped[0] ? ` (${dropped[0].problems.join("; ")})` : ""}`);
    const picked = variants[seed % variants.length]!;
    return { text: picked.text, notes: picked.notes };
  };
}
