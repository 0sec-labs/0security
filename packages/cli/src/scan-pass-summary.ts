import type { PassResult } from "./commands/scan.js";
import { scanFailure } from "./scan-failure.js";
import { measuredTokens, usageOf } from "./scan-usage.js";

function completePinnedPass(result: PassResult): boolean {
  const source = result.stored.sourceReview;
  return Boolean(source && source.reviewed === source.files && !result.done.failed
    && !result.interrupted && !result.timedOut && !result.budgetExhausted);
}

export function preferredPass(best: PassResult, result: PassResult): PassResult {
  const verifiedDifference = Number(completePinnedPass(result)) - Number(completePinnedPass(best));
  const coverageDifference = (result.stored.sourceReview?.reviewed ?? 0) - (best.stored.sourceReview?.reviewed ?? 0);
  const findingDifference = result.stored.findings.length - best.stored.findings.length;
  return (verifiedDifference || coverageDifference || findingDifference) > 0 ? result : best;
}

/** Combine settled pass receipts while keeping unreported attempts out of the confirmed totals. */
export function summarizeScanPasses(
  results: readonly PassResult[], total: number, model: string, unreportedPasses: number, changedError?: string,
) {
  const pinnedPasses = total > 1 ? results.filter(result => result.stored.sourceReview?.runner === "pi") : [];
  const completedPasses = pinnedPasses.length ? pinnedPasses.filter(completePinnedPass).length : results.length;

  const budgetExhausted = results.some(result => result.budgetExhausted);
  const timedOut = results.some(result => result.timedOut);
  const reportPasses = pinnedPasses.length ? pinnedPasses : results;
  const lead = reportPasses.reduce(preferredPass, reportPasses[0]!);
  const failed = results.every(result => (result.done.failed && !result.budgetExhausted && !result.timedOut) || result.done.claimBlocked) || changedError !== undefined;
  const firstError = results.map(result => (!result.budgetExhausted && !result.timedOut ? result.done.error : undefined)).find(Boolean);
  const partialFailure = results.map(result => result.failure).find(Boolean);
  const failure = scanFailure({ failed, changedError, budgetExhausted, timedOut, batchFailures: partialFailure ? [{ batch: 1, cause: partialFailure.cause, message: partialFailure.message }] : [], hardError: firstError });
  const leadComplete = lead.stored.sourceReview ? completePinnedPass(lead) : !failed && !budgetExhausted && !timedOut;
  const usageReceipt = usageOf(results, lead.stored.sourceReview?.model ?? model, undefined,
    pinnedPasses.length ? { reviewed: completedPasses, total } : { reviewed: leadComplete ? 1 : 0, total: 1 },
    unreportedPasses === 0);
  usageReceipt.threads.total += unreportedPasses;
  usageReceipt.threads.unmeasured += unreportedPasses;
  const tokens = usageReceipt.tokensComplete ? measuredTokens(results) : undefined;
  return { pinnedPasses, completedPasses, budgetExhausted, timedOut, lead, failed, firstError, failure, usageReceipt, tokens };
}
