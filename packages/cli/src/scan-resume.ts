/**
 * What a scan that ended before it reviewed everything tells the reader: what stopped it, how much is left and the exact
 * command that continues it. Pure, so the text can be tested without a console.
 */
import type { CoverageSummary } from "@0/engine/storage";

export interface StopFacts {
  /** The scan stopped at its spending limit. */
  budgetHit: boolean;
  budgetUsd: number;
  timedOut: boolean;
  timeoutSeconds: number;
  /** The reasons batches failed, first to last. */
  failures: readonly string[];
  /** What the run spent of `budgetUsd`, so the text never says the budget stopped a scan that left some of it unspent. */
  spentUsd?: number;
  /** Batches never run because the budget or ceiling the caller set is below what a batch needs. */
  tooSmall?: { batches: readonly number[]; capUsd: number; floorUsd: number };
  /** Batches (1-based) that stopped at their own spending ceiling while the pool had budget left. */
  ceilingBatches?: readonly number[];
  batchCeilingUsd?: number;
  /** How many batches of the scan are reviewed, of how many. */
  batches?: { reviewed: number; total: number };
}

export interface ResumeHint {
  command: string;
  /** For example "16 of 57 entry points not reached". */
  left: string;
  /** For example "the $0.1 budget". */
  stoppedBy: string;
  /** The stderr and report lines, ready to print. */
  text: string;
}

/** A shell word: left as it is when it needs no quoting, else in single quotes. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The command that continues scan `scanId` of `folder`. */
export function resumeCommand(folder: string, scanId: string): string {
  return `0security scan ${shellQuote(folder)} --resume ${shellQuote(scanId)}`;
}

const usd = (value: number): string => `$${Number(value.toFixed(4))}`;

function stoppedBy(stop: StopFacts, summary: CoverageSummary): string {
  if (stop.tooSmall) return `a budget too small for a batch: each batch may spend at most ${usd(stop.tooSmall.capUsd)} (--budget ${usd(stop.budgetUsd)}) but needs at least ${usd(stop.tooSmall.floorUsd)}; raise --budget or --batch-ceiling`;
  if (stop.budgetHit) {
    const spent = stop.spentUsd;
    // Spend below the total means the rest was too little to start another batch; say that instead of claiming all of it was used.
    return spent !== undefined && spent < stop.budgetUsd - 1e-9
      ? `the ${usd(stop.budgetUsd)} budget (${usd(spent)} spent; the ${usd(stop.budgetUsd - spent)} left is too little for another batch)`
      : `the ${usd(stop.budgetUsd)} budget${spent !== undefined ? ` (${usd(spent)} spent)` : ""}`;
  }
  if (stop.ceilingBatches?.length) {
    const list = stop.ceilingBatches.slice(0, 8).join(", ");
    return `${stop.ceilingBatches.length === 1 ? "batch" : "batches"} ${list}${stop.ceilingBatches.length > 8 ? ", ..." : ""} reaching the per-batch ceiling${stop.batchCeilingUsd !== undefined ? ` of ${usd(stop.batchCeilingUsd)}` : ""}${stop.spentUsd !== undefined ? `; the budget was not used up (${usd(stop.spentUsd)} of ${usd(stop.budgetUsd)} spent)` : ""}`;
  }
  if (stop.timedOut) return `the ${stop.timeoutSeconds}s time limit`;
  if (stop.failures.length) {
    const unique = [...new Set(stop.failures.map(reason => reason.trim()).filter(Boolean))];
    const reason = unique[0] ? `: ${unique[0].slice(0, 160)}` : "";
    return `${stop.failures.length === 1 ? "a failed batch" : `${stop.failures.length} failed batches`}${reason}`;
  }
  const reasons = Object.keys(summary.notReached);
  if (reasons.length === 1 && reasons[0] === "not opened") return "files the model did not open";
  return reasons.length ? reasons.join(", ") : "an earlier run";
}

/** How much is left: entry points first, then groups of other files. */
export function leftText(summary: CoverageSummary): string {
  const { entryPoints, otherGroups } = summary;
  const parts: string[] = [];
  if (entryPoints.pending) parts.push(`${entryPoints.pending} of ${entryPoints.total} entry point${entryPoints.total === 1 ? "" : "s"} not reached`);
  if (otherGroups.pending) parts.push(`${otherGroups.pending} of ${otherGroups.total} group${otherGroups.total === 1 ? "" : "s"} of other files not reached`);
  return parts.join("; ");
}

/** The hint for a scan with units pending; undefined when the review is complete. */
export function resumeHint(folder: string, summary: CoverageSummary, stop: StopFacts): ResumeHint | undefined {
  if (summary.complete) return undefined;
  const command = resumeCommand(folder, summary.scanId);
  const left = leftText(summary);
  const by = stoppedBy(stop, summary);
  const more = stop.budgetHit
    ? "\nAdd --budget <usd> to allow more spend."
    : stop.ceilingBatches?.length
      ? "\nAdd --batch-ceiling <usd> to let one batch spend more."
      : summary.notReached["refused by the model provider"]
        ? "\nAdd --model <provider/model> (or --rerun-refused with ZERO_LLM_FALLBACK) to re-run refused batches."
        : "";
  const progress = stop.batches ? `${stop.batches.reviewed} of ${stop.batches.total} batches reviewed. ` : "";
  return { command, left, stoppedBy: by, text: `${progress}Stopped by ${by}; ${left}.\nContinue with: ${command}  (reviews only the batches not yet reviewed; the ones already reviewed are not run or charged again)${more}` };
}
