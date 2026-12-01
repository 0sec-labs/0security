/**
 * Resolve an explicit fallback model and re-run refused batches within the remaining budget.
 */
import { parseLlmFallbackChain, planBatches, type Batch, type InventoryUnit } from "@0/engine";
import { classifyBatchOutputRefusal, providerRefusalMessage } from "@0/engine/shared";
import type { CoverageLedger } from "@0/engine/storage";
import { REFUSED_REASON, runBatches, unitFromLedger, type BatchFailure, type BatchOutcome, type BatchRetry, type RunBatchesResult } from "./scan-batches.js";
import { classifyFailure, type ScanFailure } from "./scan-failure.js";

export interface RefusalFallbackTarget {
  model: string;
  provider?: string;
}

export interface RefusedRerunSummary {
  model: string;
  provider?: string;
  batches: number;
  recoveredBatches: number;
  reviewedUnits: number;
  remainingRefusedUnits: number;
}

export function resolveRefusalFallback(
  options: { fallbackModel?: string; rerunRefused?: boolean; provider?: string },
  env: NodeJS.ProcessEnv = process.env,
): RefusalFallbackTarget | undefined {
  const raw = options.fallbackModel?.trim();
  if (raw) {
    const colon = raw.indexOf(":");
    if (colon > 0 && colon < raw.length - 1) {
      return { provider: raw.slice(0, colon), model: raw.slice(colon + 1) };
    }
    return { model: raw, ...(options.provider ? { provider: options.provider } : {}) };
  }
  if (!options.rerunRefused) return undefined;
  const first = parseLlmFallbackChain(env)[0];
  return first ? { provider: first.provider, model: first.model } : undefined;
}

export async function rerunRefusedBatches(input: {
  scanId: string;
  batchSize: number;
  ledger: CoverageLedger;
  remainingBudget: number;
  deadline: number;
  concurrency: number;
  retries: number;
  sleep: (ms: number) => Promise<void>;
  log: (text: string) => void;
  shardOf: (unit: InventoryUnit) => string | undefined;
  ownersOf?: (unit: InventoryUnit) => string[];
  fallback: RefusalFallbackTarget;
  runBatch: (batch: Batch, totalBatches: number, budgetUsd: number) => Promise<BatchOutcome>;
}): Promise<{
  rerun: RunBatchesResult;
  refusedRerun: RefusedRerunSummary;
  refusedBatches: number;
} | undefined> {
  const refusedUnits = input.ledger.units(input.scanId, "pending").filter(u => u.reason === REFUSED_REASON);
  if (!refusedUnits.length) return undefined;
  const batches = planBatches(refusedUnits.map(unitFromLedger), input.batchSize, {
    shardOf: input.shardOf,
    ...(input.ownersOf ? { ownersOf: input.ownersOf } : {}),
  });
  const label = input.fallback.provider ? `${input.fallback.provider}:${input.fallback.model}` : input.fallback.model;
  input.log(`re-running ${batches.length} refused batch${batches.length === 1 ? "" : "es"} (${refusedUnits.length} unit${refusedUnits.length === 1 ? "" : "s"}) on fallback ${label} with $${input.remainingBudget.toFixed(4)} remaining budget`);
  const rerun = await runBatches({
    batches,
    ledger: input.ledger,
    scanId: input.scanId,
    budgetUsd: input.remainingBudget,
    deadline: input.deadline,
    concurrency: input.concurrency,
    log: input.log,
    retries: input.retries,
    sleep: input.sleep,
    run: (batch, budgetUsd) => input.runBatch(batch, batches.length, budgetUsd),
  });
  const remainingRefusedUnits = input.ledger.units(input.scanId, "pending").filter(u => u.reason === REFUSED_REASON).length;
  const recoveredBatches = rerun.outcomes.filter(item => item.outcome.reviewed).length;
  return {
    rerun,
    refusedRerun: {
      model: input.fallback.model,
      ...(input.fallback.provider ? { provider: input.fallback.provider } : {}),
      batches: batches.length,
      recoveredBatches,
      reviewedUnits: refusedUnits.length - remainingRefusedUnits,
      remainingRefusedUnits,
    },
    refusedBatches: rerun.failures.filter(item => item.cause === "provider_refusal").length,
  };
}

export function mergeRefusedRerunOutcomes(
  primary: { failures: readonly BatchFailure[]; retried: readonly BatchRetry[]; budgetHit: boolean; timedOut: boolean },
  rerun: RunBatchesResult,
): { failures: BatchFailure[]; retried: BatchRetry[]; budgetHit: boolean; timedOut: boolean } {
  return {
    failures: primary.failures.filter(item => item.cause !== "provider_refusal").concat(rerun.failures),
    retried: primary.retried.concat(rerun.retried),
    budgetHit: primary.budgetHit || rerun.budgetHit,
    timedOut: primary.timedOut || rerun.timedOut,
  };
}

export function refusalStatementTail(
  refusedBatchesInitial: number,
  refusedBatches: number,
  refusedRerun: RefusedRerunSummary | undefined,
): string {
  if (refusedRerun) {
    const label = refusedRerun.provider ? `${refusedRerun.provider}:${refusedRerun.model}` : refusedRerun.model;
    return `; ${refusedBatchesInitial} batch${refusedBatchesInitial === 1 ? "" : "es"} refused, re-ran on ${label} (${refusedRerun.reviewedUnits} reviewed, ${refusedRerun.remainingRefusedUnits} still refused)`;
  }
  if (refusedBatches) {
    return `; ${refusedBatches} batch${refusedBatches === 1 ? "" : "es"} refused by the model provider and not reviewed. No findings from a refused batch means it did not run, not that the code is clean`;
  }
  return "";
}

export function detectOutputRefusalFailure(
  text: string | undefined,
  openedFiles: number,
  findingsCount: number,
  who: { provider: string; model: string },
): ScanFailure | undefined {
  const refusal = classifyBatchOutputRefusal(text, openedFiles, findingsCount);
  if (!refusal) return undefined;
  return classifyFailure(providerRefusalMessage(who, refusal, text?.slice(0, 160) ?? ""), "provider_refusal");
}

export function batchOutcomeFromPass(
  pass: {
    threadId: string;
    costUsd?: number | undefined;
    budgetExhausted: boolean;
    timedOut: boolean;
    batchTimedOut: boolean;
    failure?: ScanFailure | undefined;
    done: { failed: boolean; claimBlocked: boolean; error?: string | undefined };
    files: { unopened: readonly string[] };
  },
  batch: Batch,
  checkUnopened: boolean,
): BatchOutcome {
  const hardFailure = (pass.done.failed || pass.failure?.cause === "provider_refusal") && !pass.budgetExhausted && !pass.timedOut && !pass.batchTimedOut;
  const reviewed = !pass.done.failed && !pass.done.claimBlocked && !pass.budgetExhausted && !pass.timedOut && !pass.batchTimedOut && !pass.failure;
  const failure = pass.batchTimedOut ? classifyFailure(undefined, "batch_timeout") : pass.failure;
  return {
    threadId: pass.threadId,
    reviewed,
    ...(pass.costUsd !== undefined ? { costUsd: pass.costUsd } : {}),
    budgetExhausted: pass.budgetExhausted,
    timedOut: pass.timedOut,
    failed: hardFailure || pass.done.claimBlocked,
    ...(pass.batchTimedOut ? { batchTimedOut: true } : {}),
    ...(pass.done.error ? { error: pass.done.error } : {}),
    ...(failure && !reviewed ? { failure } : {}),
    ...(reviewed && checkUnopened && pass.files.unopened.length
      ? { notOpenedUnitIds: batch.units.filter(unit => (unit.files ?? [unit.path]).some(file => pass.files.unopened.includes(file))).map(unit => unit.id) }
      : {}),
  };
}
