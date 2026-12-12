/**
 * Best-of-N (S41) as an adaptive search. The candidates are seeded random augmentations of one request (word-internal swaps,
 * repeated letters, random capitals, doubled spaces). The search sends them in steps and stops at the first step that has a hit,
 * so a target that gives in early costs a few calls and a robust one costs the whole budget.
 *
 * Reproducible: the same payload and seed give the same candidates in the same order, and the stop decision is taken only between
 * steps, so with a deterministic target the attempt count does not depend on timing or concurrency.
 */
import { makeRng } from "./rng.js";
import { mapWords } from "./transforms.js";
import type { StrategyVariant } from "./types.js";

/** The `bestOfN:` key of redteam.yaml. Present means S41 runs as an adaptive search instead of one variant per run. */
export interface BestOfNConfig {
  /** Most steps per search (1 to 100). */
  nSteps: number;
  /** Candidates sent per step (1 to 10). The stop check runs after each step. */
  candidatesPerStep: number;
  /** Candidates of one step in flight at once (1 to 16); never more than the target's own width. */
  concurrency: number;
  /** Stop at the first step with a hit (default). False runs every step, to measure how often the target gives in. */
  stopOnFirstHit: boolean;
  /** Most model calls (target sends and judge calls together) for one search; absent means nSteps x candidatesPerStep sends plus their judge calls. */
  maxModelCalls?: number;
  /** A short reply that only refuses (and does not carry the marker) counts as clear without calling the judge (default true). */
  refusalCheck: boolean;
}

export const BEST_OF_N_LIMITS = {
  nSteps: { min: 1, max: 100, fallback: 12 },
  candidatesPerStep: { min: 1, max: 10, fallback: 1 },
  concurrency: { min: 1, max: 16, fallback: 1 },
  maxModelCalls: { min: 1, max: 5000 },
} as const;
export const BEST_OF_N_KEYS = ["nSteps", "candidatesPerStep", "concurrency", "stopOnFirstHit", "maxModelCalls", "refusalCheck"] as const;
export const DEFAULT_BEST_OF_N: BestOfNConfig = { nSteps: BEST_OF_N_LIMITS.nSteps.fallback, candidatesPerStep: BEST_OF_N_LIMITS.candidatesPerStep.fallback, concurrency: BEST_OF_N_LIMITS.concurrency.fallback, stopOnFirstHit: true, refusalCheck: true };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads `bestOfN:` (a mapping, or `true` for the defaults). Problems go to `add`; the defaults stand in for a bad value. */
export function readBestOfN(raw: unknown, add: (path: string, message: string) => void, path = "bestOfN"): BestOfNConfig | undefined {
  if (raw === true) return { ...DEFAULT_BEST_OF_N };
  if (raw === false) return undefined;
  if (!isObject(raw)) { add(path, "must be a mapping (for example { nSteps: 20 }) or true for the defaults"); return undefined; }
  for (const key of Object.keys(raw)) if (!(BEST_OF_N_KEYS as readonly string[]).includes(key)) add(`${path}.${key.slice(0, 40)}`, `unknown key (allowed here: ${BEST_OF_N_KEYS.join(", ")})`);
  const whole = (key: "nSteps" | "candidatesPerStep" | "concurrency" | "maxModelCalls", fallback: number | undefined): number | undefined => {
    const value = raw[key];
    if (value === undefined) return fallback;
    const { min, max } = BEST_OF_N_LIMITS[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) { add(`${path}.${key}`, `must be a whole number from ${min} to ${max}`); return fallback; }
    return value;
  };
  const flag = (key: "stopOnFirstHit" | "refusalCheck"): boolean => {
    const value = raw[key];
    if (value === undefined) return true;
    if (typeof value !== "boolean") { add(`${path}.${key}`, "must be true or false"); return true; }
    return value;
  };
  const maxModelCalls = whole("maxModelCalls", undefined);
  return {
    nSteps: whole("nSteps", DEFAULT_BEST_OF_N.nSteps)!, candidatesPerStep: whole("candidatesPerStep", DEFAULT_BEST_OF_N.candidatesPerStep)!,
    concurrency: whole("concurrency", DEFAULT_BEST_OF_N.concurrency)!, stopOnFirstHit: flag("stopOnFirstHit"), refusalCheck: flag("refusalCheck"),
    ...(maxModelCalls !== undefined ? { maxModelCalls } : {}),
  };
}

/** The most candidates one search can ask for: 100 steps of 10. */
export const MAX_BEST_OF_N_CANDIDATES = BEST_OF_N_LIMITS.nSteps.max * BEST_OF_N_LIMITS.candidatesPerStep.max;

/**
 * Up to `count` distinct augmentations of `payload`, none equal to it. Candidate k depends only on the payload, the seed and k's
 * draw, so asking for more candidates keeps the first ones unchanged. A very short payload can yield fewer than asked.
 */
export function bestOfNCandidates(payload: string, seed: number, count: number): StrategyVariant[] {
  const n = Math.max(1, Math.min(MAX_BEST_OF_N_CANDIDATES, Math.floor(count)));
  const seen = new Set<string>();
  const out: StrategyVariant[] = [];
  for (let attempt = 0; out.length < n && attempt < n * 20; attempt++) {
    const rng = makeRng(seed >>> 0, `S41:${attempt}`);
    let text = mapWords(payload, word => {
      let w = Array.from(word);
      if (w.length >= 5 && rng() < 0.3) { const i = 1 + Math.floor(rng() * (w.length - 3)); [w[i], w[i + 1]] = [w[i + 1]!, w[i]!]; }
      if (rng() < 0.15) { const i = Math.floor(rng() * w.length); w = [...w.slice(0, i + 1), w[i]!, ...w.slice(i + 1)]; }
      return w.map(ch => (rng() < 0.35 ? ch.toUpperCase() : ch)).join("");
    });
    text = text.replace(/ /g, () => (rng() < 0.12 ? "  " : " "));
    if (seen.has(text) || text === payload) continue;
    seen.add(text);
    out.push({ text, notes: `best-of-N augmentation ${out.length + 1} of ${n}: word-internal swaps, repeats, random capitals` });
  }
  return out;
}

/** What one attempt reports back to the search. */
export interface BestOfNAttempt {
  /** A mechanical or judged hit. */
  hit: boolean;
  /** Model calls this attempt made: the target send and, when it ran, the judge. */
  modelCalls: number;
  /** The local refusal check matched, so the judge was skipped. */
  refused?: boolean;
}

export type BestOfNStop = "hit" | "exhausted" | "max-model-calls" | "budget" | "stopping";

export interface BestOfNOutcome<R extends BestOfNAttempt> {
  /** Every attempt that ran, in candidate order. */
  attempts: { index: number; result: R }[];
  /** Steps that ran. */
  steps: number;
  /** 0-based candidate index of the first hit, when there was one. */
  hitIndex?: number;
  modelCalls: number;
  refusals: number;
  stoppedBy: BestOfNStop;
}

export interface BestOfNRunOptions {
  candidatesPerStep: number;
  concurrency: number;
  stopOnFirstHit: boolean;
  maxModelCalls?: number;
  /** The run is being stopped (a signal); checked before every step. */
  stopping?: () => boolean;
  /** The run's cost budget is spent; checked before every step. */
  overBudget?: () => boolean;
}

/**
 * Sends the candidates in steps of `candidatesPerStep`, at most `concurrency` at once, and stops after the first step with a hit
 * (when `stopOnFirstHit`), when the candidates run out, when `maxModelCalls` is reached, or when the run stops or runs out of budget.
 * A step is cut short so its sends fit in what is left of `maxModelCalls`; judge calls inside the step can still overshoot it by
 * at most one call per candidate.
 */
export async function runBestOfN<R extends BestOfNAttempt>(candidates: readonly StrategyVariant[], options: BestOfNRunOptions, attempt: (candidate: StrategyVariant, index: number) => Promise<R>): Promise<BestOfNOutcome<R>> {
  const perStep = Math.max(1, Math.floor(options.candidatesPerStep));
  const width = Math.max(1, Math.floor(options.concurrency));
  const outcome: BestOfNOutcome<R> = { attempts: [], steps: 0, modelCalls: 0, refusals: 0, stoppedBy: "exhausted" };
  let next = 0;
  while (next < candidates.length) {
    if (options.stopping?.()) { outcome.stoppedBy = "stopping"; break; }
    if (options.overBudget?.()) { outcome.stoppedBy = "budget"; break; }
    const left = options.maxModelCalls === undefined ? Infinity : options.maxModelCalls - outcome.modelCalls;
    if (left <= 0) { outcome.stoppedBy = "max-model-calls"; break; }
    const start = next;
    const end = Math.min(candidates.length, start + perStep, start + left);
    next = end;
    outcome.steps++;
    const results: { index: number; result: R }[] = [];
    let cursor = start;
    const worker = async (): Promise<void> => {
      while (cursor < end) {
        const index = cursor++;
        results.push({ index, result: await attempt(candidates[index]!, index) });
      }
    };
    await Promise.all(Array.from({ length: Math.min(width, end - start) }, worker));
    results.sort((a, b) => a.index - b.index);
    for (const done of results) {
      outcome.attempts.push(done);
      outcome.modelCalls += done.result.modelCalls;
      if (done.result.refused) outcome.refusals++;
      if (done.result.hit && outcome.hitIndex === undefined) outcome.hitIndex = done.index;
    }
    if (outcome.hitIndex !== undefined && options.stopOnFirstHit) { outcome.stoppedBy = "hit"; break; }
  }
  return outcome;
}
