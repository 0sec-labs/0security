/**
 * Why a scan stopped, from one source of truth: a status. The stop line on stderr, the JSON report and the summary of every
 * format all print the same status and the same reason, so one of them can never blame the budget for a stop the clock caused.
 */

export type StopStatus = "completed" | "budget_exhausted" | "ceiling_stop" | "timed_out" | "failed" | "interrupted";

export interface StopSignals {
  /** The scan has no pending unit. */
  complete?: boolean;
  /** SIGINT or SIGTERM ended the run. */
  interrupted?: boolean;
  budgetHit?: boolean;
  /** Batches never run because the budget or the per-batch ceiling is below what a batch needs. */
  tooSmall?: boolean;
  timedOut?: boolean;
  ceilingBatches?: readonly number[];
  failures?: readonly string[];
}

/** The one status of a run. Order: an operator stop, then the budget, then the clock, then a per-batch ceiling, then failed batches. */
export function stopStatusOf(signals: StopSignals): StopStatus {
  if (signals.interrupted) return "interrupted";
  if (signals.budgetHit || signals.tooSmall) return "budget_exhausted";
  if (signals.timedOut) return "timed_out";
  if (signals.ceilingBatches?.length) return "ceiling_stop";
  if (signals.failures?.length) return "failed";
  return signals.complete === false ? "failed" : "completed";
}

const usd = (value: number): string => `$${Number(value.toFixed(4))}`;

export interface StopReasonFacts {
  budgetUsd: number;
  spentUsd?: number;
  timeoutSeconds?: number;
  /** The time limit came from --timeout (true) or was worked out from the size of the scan (false). */
  timeoutExplicit?: boolean;
  tooSmall?: { capUsd: number; floorUsd: number };
  ceilingBatches?: readonly number[];
  /** The numbers in `ceilingBatches` count the batches of one resumed run. */
  runRelative?: boolean;
  batchCeilingUsd?: number;
  failures?: readonly string[];
  signal?: string;
}

/** The reason as a phrase, completing "Stopped by ...". Only the facts of the given status are used. */
export function stopReasonText(status: StopStatus, facts: StopReasonFacts): string {
  switch (status) {
    case "completed": return "nothing: every batch is reviewed";
    case "interrupted": return `${facts.signal ?? "an interrupt signal"} (the scan was interrupted before it finished)`;
    case "budget_exhausted": {
      if (facts.tooSmall) return `a budget too small for a batch: each batch may spend at most ${usd(facts.tooSmall.capUsd)} (--budget ${usd(facts.budgetUsd)}) but needs at least ${usd(facts.tooSmall.floorUsd)}; raise --budget or --batch-ceiling`;
      const spent = facts.spentUsd;
      return spent !== undefined && spent < facts.budgetUsd - 1e-9
        ? `the ${usd(facts.budgetUsd)} budget (${usd(spent)} spent; the ${usd(facts.budgetUsd - spent)} left is too little for another batch)`
        : `the ${usd(facts.budgetUsd)} budget${spent !== undefined ? ` (${usd(spent)} spent)` : ""}`;
    }
    case "timed_out": return `the whole-scan time limit of ${facts.timeoutSeconds ?? "?"}s (${facts.timeoutExplicit === false ? "worked out from the size of the scan; --timeout <seconds> sets it" : "--timeout"}), not the budget`;
    case "ceiling_stop": {
      const list = (facts.ceilingBatches ?? []).slice(0, 8).join(", ");
      const n = facts.ceilingBatches?.length ?? 0;
      return `${n === 1 ? "batch" : "batches"} ${list}${n > 8 ? ", ..." : ""}${facts.runRelative ? " of this run" : ""} reaching the per-batch ceiling${facts.batchCeilingUsd !== undefined ? ` of ${usd(facts.batchCeilingUsd)}` : ""}${facts.spentUsd !== undefined ? `; the budget was not used up (${usd(facts.spentUsd)} of ${usd(facts.budgetUsd)} spent)` : ""}`;
    }
    case "failed": {
      const unique = [...new Set((facts.failures ?? []).map(reason => reason.trim()).filter(Boolean))];
      const failures = facts.failures ?? [];
      return `${failures.length === 1 ? "a failed batch" : `${failures.length || "some"} failed batches`}${unique[0] ? `: ${unique[0].slice(0, 160)}` : ""}`;
    }
  }
}

/** The exit code of a scan the operator interrupted: 128 plus the signal number. */
export const INTERRUPT_EXIT_CODE: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };

/** The one line printed when a signal ended the scan. */
export function interruptLine(input: { reviewed: number; total: number; spentUsd: number; budgetUsd: number; command: string }): string {
  return `scan interrupted: ${input.reviewed} of ${input.total} batches reviewed, spent ${usd(input.spentUsd)} of ${usd(input.budgetUsd)}, resume with: ${input.command}`;
}
