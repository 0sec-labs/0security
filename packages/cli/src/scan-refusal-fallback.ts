/**
 * Resolve an explicit fallback model and re-run refused batches within the remaining budget.
 */
import { FALLBACK_PROVIDERS, parseLlmFallbackChain, planBatches, resolveFailoverProvider, type Batch, type InventoryUnit } from "@0/engine";
import { classifyBatchOutputRefusal, providerRefusalMessage } from "@0/engine/shared";
import type { CoverageLedger } from "@0/engine/storage";
import { REFUSED_REASON, runBatches, type RunBatchesInput, unitFromLedger, type BatchFailure, type BatchOutcome, type BatchRetry, type RunBatchesResult } from "./scan-batches.js";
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
    // Split on the first colon only: a model id may hold colons itself (Bedrock `anthropic.claude-3:0`).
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

/**
 * Check the fallback before the scan spends anything: the provider must be one the fallback chain knows and one the
 * operator has credentials for. Returns the problem as a message, or undefined when the flags are fine or unused.
 */
export function refusalFallbackProblem(
  options: { fallbackModel?: string; rerunRefused?: boolean; provider?: string },
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (options.fallbackModel !== undefined && !options.fallbackModel.trim()) return "--fallback-model needs a model, or provider:model.";
  const target = resolveRefusalFallback(options, env);
  if (!target) {
    return options.rerunRefused && !options.fallbackModel ? "--rerun-refused needs a valid ZERO_LLM_FALLBACK entry (provider:model, comma separated) to re-run on; none is set." : undefined;
  }
  // A bare model id runs on the scan's own provider, which the scan itself needs credentials for.
  if (!target.provider) return undefined;
  if (!FALLBACK_PROVIDERS[target.provider]) {
    return `--fallback-model names the provider "${target.provider}", which is not one of: ${Object.keys(FALLBACK_PROVIDERS).join(", ")}. Use provider:model (the model id may itself contain colons, for example bedrock:anthropic.claude-3:0).`;
  }
  if (!resolveFailoverProvider(target.provider as Parameters<typeof resolveFailoverProvider>[0], target.model, env)) {
    return `--fallback-model names the provider "${target.provider}", but no credentials for it are configured in this environment. Set its API key (or its cloud credentials) or pick a provider you have configured; nothing was scanned.`;
  }
  return undefined;
}

export async function rerunRefusedBatches(input: {
  scanId: string;
  batchSize: number;
  ledger: CoverageLedger;
  remainingBudget: number;
  deadline: number;
  concurrency: number;
  /** The batches of the whole scan, so a re-run batch reads as batch N of M like every other. */
  total?: number;
  retries?: number;
  sleep: (ms: number) => Promise<void>;
  log: (text: string) => void;
  shardOf: (unit: InventoryUnit) => string | undefined;
  ownersOf?: (unit: InventoryUnit) => string[];
  fallback: RefusalFallbackTarget;
  shouldStop?: () => boolean;
  record?: RunBatchesInput["record"];
  runBatch: (batch: Batch, totalBatches: number, budgetUsd: number) => Promise<BatchOutcome>;
}): Promise<{
  rerun: RunBatchesResult;
  refusedRerun: RefusedRerunSummary;
  refusedBatches: number;
} | undefined> {
  const refusedUnits = input.ledger.units(input.scanId, "pending").filter(u => u.reason === REFUSED_REASON);
  if (!refusedUnits.length) return undefined;
  // A re-run batch keeps the number of the scan batch its first unit came from, so its attempts, cost and
  // threads are reported on that batch and not on an unrelated batch of this run.
  const originalBatch = new Map(refusedUnits.map(u => [u.unitId, u.batch]));
  const batches = planBatches(refusedUnits.map(unitFromLedger), input.batchSize, {
    shardOf: input.shardOf,
    ...(input.ownersOf ? { ownersOf: input.ownersOf } : {}),
  }).map(batch => ({ ...batch, index: originalBatch.get(batch.units[0]!.id) ?? batch.index }));
  const label = input.fallback.provider ? `${input.fallback.provider}:${input.fallback.model}` : input.fallback.model;
  input.log(`re-running ${batches.length} refused batch${batches.length === 1 ? "" : "es"} (${refusedUnits.length} unit${refusedUnits.length === 1 ? "" : "s"}) on fallback ${label} with $${input.remainingBudget.toFixed(4)} remaining budget`);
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
  primary: { failures: readonly BatchFailure[]; retried: readonly BatchRetry[]; budgetHit: boolean; timedOut: boolean; interrupted?: boolean },
  rerun: RunBatchesResult,
): { failures: BatchFailure[]; retried: BatchRetry[]; budgetHit: boolean; timedOut: boolean; interrupted: boolean } {
  return {
    interrupted: primary.interrupted === true || rerun.interrupted,
    failures: primary.failures.filter(item => item.cause !== "provider_refusal").concat(rerun.failures),
    retried: primary.retried.concat(rerun.retried),
    budgetHit: primary.budgetHit || rerun.budgetHit,
    timedOut: primary.timedOut || rerun.timedOut,
  };
}

/** The refusal sentence of the coverage statement. A refusal that is still not reviewed keeps the "not clean" warning, also after a partial re-run. */
export function refusalStatementTail(
  refusedBatchesInitial: number,
  refusedBatches: number,
  refusedRerun: RefusedRerunSummary | undefined,
): string {
  const plural = (count: number): string => `${count} batch${count === 1 ? "" : "es"}`;
  const notClean = "No findings from a refused batch means it did not run, not that the code is clean";
  if (refusedRerun) {
    const label = refusedRerun.provider ? `${refusedRerun.provider}:${refusedRerun.model}` : refusedRerun.model;
    const partial = refusedRerun.remainingRefusedUnits > 0;
    return `; ${plural(refusedBatchesInitial)} refused, re-ran on ${label} (${refusedRerun.reviewedUnits} reviewed, ${refusedRerun.remainingRefusedUnits} still refused)${partial ? `. ${notClean}` : ""}`;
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

export function batchOutcomeFromPass(
  pass: {
    threadId: string;
    costUsd?: number | undefined;
    budgetExhausted: boolean;
    timedOut: boolean;
    batchTimedOut: boolean;
    interrupted?: boolean | undefined;
    failure?: ScanFailure | undefined;
    done: { failed: boolean; claimBlocked: boolean; error?: string | undefined };
    files: { unopened: readonly string[] };
  },
  batch: Batch,
  checkUnopened: boolean,
  evidence?: BatchOutcome["evidence"],
): BatchOutcome {
  const interrupted = pass.interrupted === true;
  const hardFailure = (pass.done.failed || pass.failure?.cause === "provider_refusal") && !pass.budgetExhausted && !pass.timedOut && !pass.batchTimedOut && !interrupted;
  const reviewed = !pass.done.failed && !pass.done.claimBlocked && !pass.budgetExhausted && !pass.timedOut && !pass.batchTimedOut && !interrupted && !pass.failure;
  const failure = pass.batchTimedOut ? classifyFailure(undefined, "batch_timeout") : pass.failure;
  return {
    threadId: pass.threadId,
    reviewed,
    ...(pass.costUsd !== undefined ? { costUsd: pass.costUsd } : {}),
    budgetExhausted: pass.budgetExhausted,
    timedOut: pass.timedOut,
    failed: hardFailure || (pass.done.claimBlocked && !interrupted),
    ...(interrupted ? { interrupted: true } : {}),
    ...(pass.batchTimedOut ? { batchTimedOut: true } : {}),
    ...(pass.done.error ? { error: pass.done.error } : {}),
    ...(failure && !reviewed ? { failure } : {}),
    ...(evidence ? { evidence } : {}),
    ...(reviewed && checkUnopened && pass.files.unopened.length
      ? { notOpenedUnitIds: batch.units.filter(unit => (unit.files ?? [unit.path]).some(file => pass.files.unopened.includes(file))).map(unit => unit.id) }
      : {}),
  };
}
