/**
 * One more pass, in fresh threads, over the units a thread of this run finished without opening (reason "not opened"),
 * even after its follow-up rounds. A thread that has read 40 files and been asked again often still skips the last few; a
 * fresh thread on those few alone reviews them in seconds, so the scan finishes in one command instead of exiting partial
 * and asking for a --resume that does exactly this.
 */
import { planBatches, type Batch, type InventoryUnit } from "@0/engine";
import type { CoverageLedger } from "@0/engine/storage";
import { NOT_OPENED_REASON, runBatches, unitFromLedger, type BatchOutcome, type RunBatchesInput, type RunBatchesResult } from "./scan-batches.js";

export interface UnopenedRerunSummary {
  /** Batches run again, and units in them. */
  batches: number;
  units: number;
  /** Units reviewed by the extra pass; the others stay pending and the report lists them. */
  reviewedUnits: number;
}

export async function rerunUnopenedUnits(input: {
  scanId: string;
  batchSize: number;
  ledger: CoverageLedger;
  /** Threads of this run: only units they left unopened are run again, never units an earlier run left. */
  threadIds: ReadonlySet<string>;
  remainingBudget: number;
  deadline: number;
  concurrency: number;
  total?: number;
  retries?: number;
  sleep: (ms: number) => Promise<void>;
  log: (text: string) => void;
  shardOf: (unit: InventoryUnit) => string | undefined;
  ownersOf?: (unit: InventoryUnit) => string[];
  shouldStop?: () => boolean;
  record?: RunBatchesInput["record"];
  runBatch: (batch: Batch, budgetUsd: number) => Promise<BatchOutcome>;
}): Promise<{ rerun: RunBatchesResult; summary: UnopenedRerunSummary } | undefined> {
  const unopened = input.ledger.units(input.scanId, "pending").filter(unit => unit.reason === NOT_OPENED_REASON && unit.threadId !== undefined && input.threadIds.has(unit.threadId));
  if (!unopened.length) return undefined;
  // A re-run batch keeps the scan number of the batch its first unit came from, so logs and the report name the same batch.
  const originalBatch = new Map(unopened.map(unit => [unit.unitId, unit.batch]));
  const batches = planBatches(unopened.map(unitFromLedger), input.batchSize, { shardOf: input.shardOf, ...(input.ownersOf ? { ownersOf: input.ownersOf } : {}) })
    .map(batch => ({ ...batch, index: originalBatch.get(batch.units[0]!.id) ?? batch.index }));
  const numbers = [...new Set(batches.map(batch => batch.index + 1))].sort((a, b) => a - b);
  input.log(`${unopened.length} unit${unopened.length === 1 ? "" : "s"} of batch${numbers.length === 1 ? "" : "es"} ${numbers.join(", ")} still not opened; reviewing ${unopened.length === 1 ? "it" : "them"} in ${batches.length === 1 ? "a fresh thread" : `${batches.length} fresh threads`} ($${Number(input.remainingBudget.toFixed(4))} of the budget left)`);
  const rerun = await runBatches({
    batches,
    ledger: input.ledger,
    scanId: input.scanId,
    budgetUsd: input.remainingBudget,
    deadline: input.deadline,
    concurrency: input.concurrency,
    ...(input.total !== undefined ? { total: input.total } : {}),
    log: input.log,
    ...(input.retries !== undefined ? { retries: input.retries } : {}),
    sleep: input.sleep,
    ...(input.shouldStop ? { shouldStop: input.shouldStop } : {}),
    ...(input.record ? { record: input.record } : {}),
    run: input.runBatch,
  });
  const ids = new Set(unopened.map(unit => unit.unitId));
  const reviewedUnits = input.ledger.units(input.scanId, "reviewed").filter(unit => ids.has(unit.unitId)).length;
  return { rerun, summary: { batches: batches.length, units: unopened.length, reviewedUnits } };
}

/** A run and its extra pass, as one run: failures and retries of both, and a stop flag set by either. */
export function mergeRerun<T extends { outcomes: RunBatchesResult["outcomes"]; spentUsd: number; perBatch: RunBatchesResult["perBatch"]; ceilingHits: number[]; failures: RunBatchesResult["failures"]; retried: RunBatchesResult["retried"]; budgetHit: boolean; timedOut: boolean; interrupted: boolean }>(run: T, rerun: RunBatchesResult): T {
  return {
    ...run,
    outcomes: run.outcomes.concat(rerun.outcomes),
    spentUsd: run.spentUsd + rerun.spentUsd,
    perBatch: run.perBatch.concat(rerun.perBatch),
    ceilingHits: run.ceilingHits.concat(rerun.ceilingHits),
    failures: run.failures.concat(rerun.failures),
    retried: run.retried.concat(rerun.retried),
    budgetHit: run.budgetHit || rerun.budgetHit,
    timedOut: run.timedOut || rerun.timedOut,
    interrupted: run.interrupted || rerun.interrupted,
  };
}

/**
 * Files a finished thread never opened and no finished thread opened: a file one thread skipped but another read is not
 * "never opened". Threads that failed, ran out of budget or time do not count (their files are pending for another reason).
 */
export function neverOpenedCount(passes: readonly { done: { failed?: boolean }; budgetExhausted: boolean; timedOut: boolean; batchTimedOut: boolean; failure?: unknown; files: { expected: readonly string[]; unopened: readonly string[] } }[]): number {
  const finished = passes.filter(pass => !pass.done.failed && !pass.budgetExhausted && !pass.timedOut && !pass.batchTimedOut && !pass.failure);
  const openedByAny = new Set(finished.flatMap(pass => { const left = new Set(pass.files.unopened); return pass.files.expected.filter(file => !left.has(file)); }));
  return new Set(finished.flatMap(pass => pass.files.unopened).filter(file => !openedByAny.has(file))).size;
}
