import type { PassResult } from "./commands/scan.js";
import { scanFailure } from "./scan-failure.js";
import { measuredTokens, usageOf } from "./scan-usage.js";

/** Combine settled pass receipts while keeping unreported attempts out of the confirmed totals. */
export function summarizeScanPasses(
  results: readonly PassResult[], total: number, model: string, unreportedPasses: number, changedError?: string,
) {
  const pinnedPasses = total > 1 ? results.filter(result => result.stored.sourceReview?.runner === "pi") : [];
  const completedPasses = pinnedPasses.length ? pinnedPasses.filter(result => !result.done.failed && !result.interrupted && !result.timedOut && !result.budgetExhausted && result.stored.sourceReview?.reviewed === result.stored.sourceReview?.files).length : results.length;

  const budgetExhausted = results.some(result => result.budgetExhausted);
  const timedOut = results.some(result => result.timedOut);
  const reportPasses = pinnedPasses.length ? pinnedPasses : results;
  const lead = reportPasses.reduce((best, result) => (result.stored.findings.length > best.stored.findings.length ? result : best), reportPasses[0]!);
  const failed = results.every(result => (result.done.failed && !result.budgetExhausted && !result.timedOut) || result.done.claimBlocked) || changedError !== undefined;
  const firstError = results.map(result => (!result.budgetExhausted && !result.timedOut ? result.done.error : undefined)).find(Boolean);
  const partialFailure = results.map(result => result.failure).find(Boolean);
  const failure = scanFailure({ failed, changedError, budgetExhausted, timedOut, batchFailures: partialFailure ? [{ batch: 1, cause: partialFailure.cause, message: partialFailure.message }] : [], hardError: firstError });
  const usageReceipt = usageOf(results, lead.stored.sourceReview?.model ?? model, undefined,
    pinnedPasses.length ? { reviewed: completedPasses, total } : { reviewed: !failed && !budgetExhausted && !timedOut ? 1 : 0, total: 1 },
    unreportedPasses === 0);
  usageReceipt.threads.total += unreportedPasses;
  usageReceipt.threads.unmeasured += unreportedPasses;
  const tokens = usageReceipt.tokensComplete ? measuredTokens(results) : undefined;
  return { pinnedPasses, completedPasses, budgetExhausted, timedOut, lead, failed, firstError, failure, usageReceipt, tokens };
}
