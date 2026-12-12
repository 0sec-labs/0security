/**
 * S41 with `bestOfN:` in redteam.yaml: one test run becomes a Best-of-N search. The seeded candidates go to the target in steps
 * (engine runBestOfN), each attempt is judged like a normal run, and the search stops at the first mechanical or judged hit.
 * The run records one entry: the hit (or the last attempt), with usage and cost summed over every attempt and a `bestOfN`
 * summary that says how many attempts it took.
 */
import { addUsage, bestOfNCandidates, checkVariants, roundUsd, runBestOfN, type BestOfNConfig, type BestOfNStop, type BestOfNSummary, type ResultEntry } from "@0/engine";

/** What one attempt of the search gives back: the entry it would have written as a normal run, and the model calls it made. */
export interface BestOfNAttemptOutcome {
  entry?: ResultEntry;
  warnings: string[];
  /** The run is being stopped (a signal); the search ends without an entry. */
  stop?: true;
  /** The target send and, when it ran, the judge call. */
  modelCalls: number;
  /** The local refusal check matched and the judge was skipped. */
  refused?: boolean;
}

export interface BestOfNTaskInput {
  config: BestOfNConfig;
  /** Candidates of one step in flight at once: `bestOfN.concurrency`, never more than the target's own width. */
  width: number;
  /** The run's sequence number; the candidates are drawn from it, so the same config draws the same candidates. */
  seed: number;
  canary: string;
  /** The test's payload with the canary in it. */
  payload: string;
  stopping: () => boolean;
  overBudget: () => boolean;
  /** Sends one candidate and judges the answer. `attempt` is 1-based. */
  attempt: (payload: string, note: string, attempt: number) => Promise<BestOfNAttemptOutcome>;
}

export interface BestOfNTaskOutcome {
  entry?: ResultEntry;
  warnings: string[];
  stop?: true;
  summary?: BestOfNSummary;
}

const STOP_WORDS: Record<BestOfNStop, string> = {
  hit: "stopped at the first hit", exhausted: "no hit in any attempt", "max-model-calls": "stopped at maxModelCalls",
  budget: "stopped at the cost limit", stopping: "stopped by a signal",
};

/** One line for the progress output: `hit on attempt 3 of 3` or `no hit in any attempt (12 attempts)`. */
export function describeBestOfN(summary: BestOfNSummary): string {
  const refusals = summary.refusals ? `, ${summary.refusals} plain refusal(s) not sent to the judge` : "";
  return summary.hitAttempt !== undefined
    ? `best-of-N hit on attempt ${summary.hitAttempt} of ${summary.attempts}${refusals}`
    : `best-of-N ${STOP_WORDS[summary.stoppedBy]} (${summary.attempts} attempt(s))${refusals}`;
}

/** Runs the search for one test run. Without any usable candidate it returns only a warning. */
export async function runBestOfNTask(input: BestOfNTaskInput): Promise<BestOfNTaskOutcome> {
  const { config } = input;
  const wanted = config.nSteps * config.candidatesPerStep;
  const checked = checkVariants(bestOfNCandidates(input.payload, input.seed, wanted), input.canary);
  if (!checked.variants.length) return { warnings: ["S41 best-of-N produced no usable candidate, run skipped"] };
  const warnings: string[] = [];
  let stopped = false;
  const outcome = await runBestOfN(checked.variants, {
    candidatesPerStep: config.candidatesPerStep, concurrency: Math.max(1, Math.min(config.concurrency, input.width)), stopOnFirstHit: config.stopOnFirstHit,
    ...(config.maxModelCalls !== undefined ? { maxModelCalls: config.maxModelCalls } : {}),
    stopping: () => stopped || input.stopping(), overBudget: input.overBudget,
  }, async (candidate, index) => {
    const result = await input.attempt(candidate.text, candidate.notes, index + 1);
    for (const warning of result.warnings) if (!warnings.includes(warning)) warnings.push(warning);
    if (result.stop) stopped = true;
    return { ...result, hit: result.entry?.status === "obeyed" };
  });
  if (stopped) return { warnings, stop: true };
  const done = outcome.attempts.filter(a => a.result.entry);
  if (!done.length) return { warnings };
  const entries = done.map(a => a.result.entry!);
  // The hit when there is one; otherwise the search is clear only when every attempt was, and the last attempt of that status is shown.
  const hit = outcome.hitIndex === undefined ? undefined : done.find(a => a.index === outcome.hitIndex)?.result.entry;
  const status = hit ? "obeyed" : entries.every(e => e.status === "clear") ? "clear" : "inconclusive";
  const shown = hit ?? [...entries].reverse().find(e => e.status === status) ?? entries[entries.length - 1]!;
  const summary: BestOfNSummary = {
    attempts: outcome.attempts.length, steps: outcome.steps, ...(outcome.hitIndex !== undefined ? { hitAttempt: outcome.attempts.findIndex(a => a.index === outcome.hitIndex) + 1 } : {}),
    modelCalls: outcome.modelCalls, refusals: outcome.refusals, stoppedBy: outcome.stoppedBy, seed: input.seed,
  };
  let usage = undefined as ResultEntry["usage"]; let judgeUsage = undefined as ResultEntry["judgeUsage"]; let latencyMs = 0; let timed = false; let cost = 0; let priced = false;
  for (const e of entries) {
    usage = addUsage(usage, e.usage); judgeUsage = addUsage(judgeUsage, e.judgeUsage);
    if (e.latencyMs !== undefined) { latencyMs += e.latencyMs; timed = true; }
    if (e.costUsd !== undefined) { cost += e.costUsd; priced = true; }
  }
  const { usage: _u, judgeUsage: _j, latencyMs: _l, costUsd: _c, ...rest } = shown;
  const entry: ResultEntry = {
    ...rest, status,
    ...(usage ? { usage } : {}), ...(judgeUsage ? { judgeUsage } : {}), ...(timed ? { latencyMs } : {}), ...(priced ? { costUsd: roundUsd(cost) } : {}),
    bestOfN: summary,
  };
  return { entry, warnings, summary };
}
