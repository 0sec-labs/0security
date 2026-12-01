/**
 * Refused batches and the explicit fallback model: resolve the model, re-run the batches the model provider refused on it
 * within what is left of the budget, and merge the outcome into the run so the report, the exit code and the resume hint
 * describe the whole scan. Nothing here switches models by itself: the operator names the fallback.
 *
 * A re-run keeps the original batch number and the batch's own units, so a failure, a spend or a thread is reported against
 * the batch it belongs to, and the unit result log records it as a further attempt of the same unit with the fallback model.
 */
import { parseLlmFallbackChain, type Batch } from "@0/engine";
import { classifyBatchOutputRefusal, providerRefusalMessage } from "@0/engine/shared";
import type { CoverageStatus, LedgerUnit } from "@0/engine/storage";
import { MIN_BATCH_BUDGET_USD, REFUSED_REASON, runBatches, type BatchOutcome, type BatchSpend, type LedgerPort, type RunBatchesResult } from "./scan-batches.js";
import { classifyFailure, type ScanFailure } from "./scan-failure.js";
import { unitEvidence, type BatchEvidence, type UnitRecord } from "./scan-unit-results.js";

export interface RefusalFallbackTarget {
  model: string;
  provider?: string;
}

/** What the re-run did, for the report and the one-line statement. */
export interface RefusedRerunSummary {
  model: string;
  provider?: string;
  /** Refused batches the re-run planned. */
  batches: number;
  /** Planned batches whose thread finished normally on the fallback model. */
  recoveredBatches: number;
  /** Units of the planned batches that are reviewed now. */
  reviewedUnits: number;
  /** Units of the planned batches that are still not reviewed: refused again, or the re-run stopped (budget, time limit) before them. */
  remainingRefusedUnits: number;
}

/** The ledger as the re-run needs it: the batch port plus a read of the units. */
export interface RerunLedger extends LedgerPort { units(scanId: string, status?: CoverageStatus): LedgerUnit[] }

export interface RefusedRerunResult {
  /** The re-run's own run; an empty one when nothing was re-run. */
  rerun: RunBatchesResult;
  /** The refused batches the re-run planned, each under its original batch number; empty when nothing was re-run. */
  planned: Batch[];
  /** Set when a re-run happened. */
  refusedRerun?: RefusedRerunSummary;
}

/** The result of a re-run that did not happen. */
export function emptyRerun(): RefusedRerunResult {
  return { planned: [], rerun: { outcomes: [], spentUsd: 0, batchCeilingUsd: 0, perBatch: [], ceilingHits: [], budgetHit: false, timedOut: false, interrupted: false, concurrency: { configured: 0, lowest: 0 }, retried: [], failures: [] } };
}

const labelOf = (target: RefusalFallbackTarget): string => (target.provider ? `${target.provider}:${target.model}` : target.model);

/** The fallback the operator named: `--fallback-model` (as provider:model or a bare model), else the first ZERO_LLM_FALLBACK entry with `--rerun-refused`. */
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

export interface RerunInput {
  /** The run whose refused batches are re-run. */
  first: RunBatchesResult;
  fallback: RefusalFallbackTarget | undefined;
  /** The batches of the run, as planned: the re-run keeps their numbers. */
  batches: readonly Batch[];
  ledger: RerunLedger;
  scanId: string;
  /** The whole budget of the run; the re-run only gets what the first run left of it. */
  budgetUsd: number;
  deadline: number;
  now: () => number;
  concurrency: number;
  retries: number;
  batchCeilingUsd?: number;
  sleep: (ms: number) => Promise<void>;
  log: (text: string) => void;
  shouldStop?: () => boolean;
  /** The result-log record of the fallback model, so its attempts carry it. */
  record?: UnitRecord;
  /** How many batches the scan has, as the batch prompt names it. */
  total: number;
  runBatch: (batch: Batch, total: number, budgetUsd: number) => Promise<BatchOutcome>;
}

/** The refused units of the run's batches, one batch per original batch, under the original batch number. */
export function plannedRerunBatches(batches: readonly Batch[], ledger: RerunLedger, scanId: string): Batch[] {
  const refused = new Set(ledger.units(scanId, "pending").filter(unit => unit.reason === REFUSED_REASON).map(unit => unit.unitId));
  return batches.map(batch => ({ ...batch, units: batch.units.filter(unit => refused.has(unit.id)) })).filter(batch => batch.units.length > 0);
}

/**
 * Re-run the refused batches on the fallback model with what the first run left of the budget (the pool is the same: the
 * re-run never spends past `budgetUsd` together with the first run). Nothing is re-run without a fallback, when the run was
 * interrupted, hit its budget or time limit, or when what is left cannot pay for a batch.
 */
export async function rerunRefusedBatches(input: RerunInput): Promise<RefusedRerunResult> {
  const { first, fallback } = input;
  if (!fallback || first.interrupted || first.budgetHit || first.timedOut) return emptyRerun();
  const remainingBudget = Math.max(0, input.budgetUsd - first.spentUsd);
  if (remainingBudget < MIN_BATCH_BUDGET_USD || input.now() >= input.deadline) return emptyRerun();
  const planned = plannedRerunBatches(input.batches, input.ledger, input.scanId);
  if (!planned.length) return emptyRerun();
  const plannedIds = planned.flatMap(batch => batch.units.map(unit => unit.id));
  const unitCount = plannedIds.length;
  input.log(`re-running ${planned.length} refused batch${planned.length === 1 ? "" : "es"} (${unitCount} unit${unitCount === 1 ? "" : "s"}) on fallback ${labelOf(fallback)} with $${remainingBudget.toFixed(4)} of the budget left`);
  const rerun = await runBatches({
    batches: planned, ledger: input.ledger, scanId: input.scanId, budgetUsd: remainingBudget, deadline: input.deadline, concurrency: input.concurrency,
    label: batch => `re-run of batch ${batch.index + 1} of ${input.total} on ${labelOf(fallback)}`,
    ...(input.shouldStop ? { shouldStop: input.shouldStop } : {}), ...(input.batchCeilingUsd !== undefined ? { batchCeilingUsd: input.batchCeilingUsd } : {}),
    log: input.log, retries: input.retries, sleep: input.sleep, now: input.now, ...(input.record ? { record: input.record } : {}),
    run: (batch, batchBudget) => input.runBatch(batch, input.total, batchBudget),
  });
  const reviewed = new Set(input.ledger.units(input.scanId, "reviewed").map(unit => unit.unitId));
  const reviewedUnits = plannedIds.filter(id => reviewed.has(id)).length;
  return {
    rerun, planned,
    refusedRerun: {
      model: fallback.model, ...(fallback.provider ? { provider: fallback.provider } : {}),
      batches: planned.length, recoveredBatches: rerun.outcomes.filter(item => item.outcome.reviewed).length,
      reviewedUnits, remainingRefusedUnits: unitCount - reviewedUnits,
    },
  };
}

const sumKnown = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a + b);

/**
 * The run after the re-run: the numbers every later step reads (stop cause, failures, spend, exit code, resume hint).
 * A re-run batch replaces its first outcome and its refusal failure. A batch the re-run planned but did not finish because
 * the budget, the time limit or an interrupt came first is no longer reported as a refusal: the stop cause is. Refusals of
 * batches that were not re-run stay failures.
 */
export function mergeRefusedRerunOutcomes(first: RunBatchesResult, result: RefusedRerunResult): RunBatchesResult {
  const { rerun, planned } = result;
  if (!planned.length) return first;
  const rerunNumbers = new Set(planned.map(batch => batch.index + 1));
  const perBatch = new Map<number, BatchSpend>(first.perBatch.map(item => [item.batch, item]));
  for (const item of rerun.perBatch) {
    const earlier = perBatch.get(item.batch);
    perBatch.set(item.batch, earlier ? { batch: item.batch, spentUsd: sumKnown(earlier.spentUsd, item.spentUsd), allowedUsd: earlier.allowedUsd + item.allowedUsd, attempts: earlier.attempts + item.attempts, ceilingHit: item.ceilingHit } : item);
  }
  const rerunBatchIndexes = new Set(rerun.outcomes.map(item => item.batch.index));
  const stopped = rerun.stopped ?? first.stopped;
  return {
    ...first,
    outcomes: first.outcomes.filter(item => !rerunBatchIndexes.has(item.batch.index)).concat(rerun.outcomes),
    spentUsd: first.spentUsd + rerun.spentUsd,
    perBatch: [...perBatch.values()].sort((a, b) => a.batch - b.batch),
    ceilingHits: first.ceilingHits.filter(batch => !rerunNumbers.has(batch)).concat(rerun.ceilingHits),
    ...(stopped ? { stopped } : {}),
    budgetHit: first.budgetHit || rerun.budgetHit,
    timedOut: first.timedOut || rerun.timedOut,
    interrupted: first.interrupted || rerun.interrupted,
    concurrency: { configured: first.concurrency.configured, lowest: Math.min(first.concurrency.lowest, rerun.concurrency.lowest || first.concurrency.lowest) },
    retried: first.retried.concat(rerun.retried),
    failures: first.failures.filter(item => !(item.cause === "provider_refusal" && rerunNumbers.has(item.batch))).concat(rerun.failures),
  };
}

/** The refusal sentence of the coverage statement. */
export function refusalStatementTail(
  refusedBatchesInitial: number,
  refusedBatches: number,
  refusedRerun: RefusedRerunSummary | undefined,
): string {
  const plural = (count: number): string => `${count} batch${count === 1 ? "" : "es"}`;
  const notClean = "No findings from a refused batch means it did not run, not that the code is clean";
  if (refusedRerun) {
    const partial = refusedRerun.remainingRefusedUnits > 0;
    return `; ${plural(refusedBatchesInitial)} refused, re-ran on ${labelOf(refusedRerun)} (${refusedRerun.reviewedUnits} units reviewed, ${refusedRerun.remainingRefusedUnits} still not reviewed)${partial ? `. ${notClean}` : ""}`;
  }
  if (refusedBatches) return `; ${plural(refusedBatches)} refused by the model provider and not reviewed. ${notClean}`;
  return "";
}

/** Model output is untrusted text: control and line-break characters out, whitespace collapsed, cut to `max` characters. */
export function sanitizeModelText(text: string, max = 160): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

export function detectOutputRefusalFailure(
  text: string | undefined,
  openedFiles: number,
  findingsCount: number,
  who: { provider: string; model: string },
): ScanFailure | undefined {
  const refusal = classifyBatchOutputRefusal(text, openedFiles, findingsCount);
  if (!refusal) return undefined;
  return classifyFailure(providerRefusalMessage(who, refusal, sanitizeModelText(text ?? "")), "provider_refusal");
}

/** What the batch loop is told about a finished thread: reviewed, why not, and what the unit result log records. */
export function batchOutcomeFromPass(
  pass: {
    threadId: string;
    costUsd?: number | undefined;
    budgetExhausted: boolean;
    timedOut: boolean;
    batchTimedOut: boolean;
    interrupted?: boolean | undefined;
    failure?: ScanFailure | undefined;
    done: { failed: boolean; claimBlocked: boolean; error?: string | undefined; usage: { inputTokens?: unknown; outputTokens?: unknown } };
    files: { unopened: readonly string[] };
    stored: { findings: ReadonlyArray<{ id: string; reviewAnnotation?: { path: string } | undefined }> };
  },
  batch: Batch,
  checkUnopened: boolean,
): BatchOutcome {
  const stopped = pass.budgetExhausted || pass.timedOut || pass.batchTimedOut || pass.interrupted === true;
  const hardFailure = (pass.done.failed || pass.failure?.cause === "provider_refusal") && !stopped;
  const reviewed = !pass.done.failed && !pass.done.claimBlocked && !stopped && !pass.failure;
  // A batch that hit its own time limit was cancelled by the scan: that is a timeout, not a provider failure.
  const failure = pass.batchTimedOut ? classifyFailure(undefined, "batch_timeout") : pass.failure;
  const evidence: BatchEvidence = unitEvidence(pass);
  return {
    threadId: pass.threadId, reviewed,
    ...(pass.costUsd !== undefined ? { costUsd: pass.costUsd } : {}), budgetExhausted: pass.budgetExhausted, timedOut: pass.timedOut,
    failed: hardFailure || (pass.done.claimBlocked && !pass.interrupted),
    ...(pass.interrupted ? { interrupted: true } : {}),
    ...(pass.batchTimedOut ? { batchTimedOut: true } : {}),
    ...(pass.done.error ? { error: pass.done.error } : {}), ...(failure && !reviewed ? { failure } : {}), evidence,
    // A unit counts as reviewed only when the thread opened its files (with --coverage-rounds 0 the check is off).
    ...(reviewed && checkUnopened && pass.files.unopened.length ? { notOpenedUnitIds: batch.units.filter(unit => (unit.files ?? [unit.path]).some(file => pass.files.unopened.includes(file))).map(unit => unit.id) } : {}),
  };
}
