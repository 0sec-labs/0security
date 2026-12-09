import { z } from "zod";
import type { PinnedSourceReceipt } from "@0/engine/storage";
import { pendingBatches, moduleShardOf, ownersOfFile, type BatchedSetup } from "../scan-batched.js";
import { providerRetryFailure, scrubFailureText, shorten } from "../scan-failure.js";
import { unitEvidence, unitRecord, unitResultRows } from "../scan-unit-results.js";
import type { PassContext } from "./scan.js";
import { sourceReviewPathsDigest, verifiedSourceFileCoverage } from "../source-review-selection.js";
import { settlePinnedBatchReport } from "./scan-pi-batch-receipt.js";

const tokens = z.number().int().safe().nonnegative();
const retainedStatus = z.object({ sourceReview: z.object({
  version: z.literal(1), state: z.literal("complete"), sessionId: z.string(), head: z.string(), base: z.string().optional(),
  pathsDigest: z.string(), files: tokens, opened: tokens, reportId: z.uuid(),
  cancelled: z.boolean(), timedOut: z.boolean(), budgetExhausted: z.boolean(),
  error: z.string().optional(), failure: providerRetryFailure.optional().catch(undefined),
  usage: z.object({ inputTokens: tokens.optional(), outputTokens: tokens.optional(), costUsd: z.number().finite().nonnegative() }),
}) });

/** Recover receipts from the original engine before allowing the ordinary batch loop to resume. */
export async function recoverAttachedBatchReceipts(
  ctx: Pick<PassContext, "options" | "resolved" | "deps" | "openClient" | "deadline" | "interrupt">,
  setup: Pick<BatchedSetup, "ledger" | "scan">,
): Promise<void> {
  if (!(ctx.options.computer || ctx.options.engineUrl)) return;
  const { ledger, scan } = setup;
  const leases = ledger.activeLeases(scan.id).filter(lease => lease.pinnedRunId && lease.attachedReview);
  if (!scan.gitHead || !leases.length || ctx.interrupt?.requested()) return;
  const client = await ctx.openClient().catch(() => undefined);
  if (!client || !await client.supportsCapability?.("source-review-recovery-v1")) return;
  const selectedEngine = await client.attachedEngineId?.();
  if (!selectedEngine) return;

  let recovered = 0;
  const byId = new Map(ledger.units(scan.id).map(unit => [unit.unitId, unit]));
  const ownersOf = ownersOfFile(ctx.options.codeowners);
  for (const lease of leases) {
    const binding = lease.attachedReview!;
    if (binding.engineId !== selectedEngine || ctx.interrupt?.requested() || Date.now() >= ctx.deadline) continue;
    try {
      const timeout = AbortSignal.timeout(Math.min(5_000, Math.max(1, ctx.deadline - Date.now())));
      const { sourceReview: status } = retainedStatus.parse(await client.request("GET",
        `/api/console/saved/${encodeURIComponent(binding.sessionId)}/source-review/status`, undefined, timeout));
      if (status.sessionId !== binding.sessionId || status.head !== scan.gitHead || status.base !== scan.gitBase || status.pathsDigest !== binding.pathsDigest
          || status.files !== binding.files || status.usage.costUsd > lease.budgetShareUsd) continue;
      if (timeout.aborted || ctx.interrupt?.requested() || Date.now() >= ctx.deadline) break;
      const report = await ctx.deps.loadReport(client, status.reportId, timeout);
      const source = report.sourceReview;
      if (!source || source.runner !== "pi" || source.head !== scan.gitHead || source.base !== scan.gitBase || source.files !== binding.files
          || (source.model !== undefined && source.model !== binding.model)
          || source.reviewed !== status.opened || status.opened > binding.files) continue;
      const reviewed = status.opened === binding.files && report.scanStatus === "complete"
        && !status.cancelled && !status.timedOut && !status.budgetExhausted && status.usage.costUsd > 0;
      if (timeout.aborted || ctx.interrupt?.requested() || Date.now() >= ctx.deadline) break;
      const units = lease.unitIds.map(id => byId.get(id)).filter(unit => unit !== undefined);
      if (units.length !== lease.unitIds.length) continue;
      const [batch] = pendingBatches(units, scan.attachedSelectionKey?.startsWith("remote-batches:")
        ? {} : { shardOf: moduleShardOf(scan.folder), ...(ownersOf ? { ownersOf } : {}) });
      if (!batch || batch.index !== lease.batch) continue;
      if (status.opened > 0 && status.opened < binding.files) {
        const paths = [...new Set(batch.units.flatMap(unit => unit.files ?? [unit.path]))];
        if (sourceReviewPathsDigest(paths) !== binding.pathsDigest || !verifiedSourceFileCoverage(report.fileCoverage, paths, status.opened)) continue;
      }
      const findings = reviewed ? report.findings : [];
      const costUsd = status.usage.costUsd;
      const runId = lease.pinnedRunId!;
      const failure = !reviewed && !status.cancelled && !status.timedOut && !status.budgetExhausted && status.opened === 0
        && costUsd > 0 && (status.usage.inputTokens ?? 0) > 0 && status.usage.outputTokens !== undefined && status.failure
        ? { ...status.failure, message: scrubFailureText(status.failure.message) } : undefined;
      const error = !reviewed && status.error ? shorten(scrubFailureText(status.error), 240) : undefined;
      const failureCause = status.cancelled ? "cancelled" : status.timedOut ? "timeout" : status.budgetExhausted ? "budget" : failure?.cause ?? "incomplete";
      const receipt: PinnedSourceReceipt = {
        runId, leaseId: lease.leaseId, scanId: scan.id, batch: lease.batch, gitHead: scan.gitHead, unitIds: [...lease.unitIds], costUsd, reviewed,
        ...(!reviewed ? { failureCause } : {}),
        unitResults: unitResultRows({ scanId: scan.id, units: batch.units, startedAt: report.startedAt, finishedAt: report.completedAt,
          record: unitRecord(binding.model, ctx.options, ctx.resolved.roots),
          outcome: { reviewed, threadId: runId, costUsd, budgetExhausted: status.budgetExhausted,
            timedOut: status.timedOut, ...(failure ? { failure } : {}), ...(error ? { error } : {}), evidence: unitEvidence({ stored: { findings }, done: { usage: status.usage } }) },
        }),
      };
      if (settlePinnedBatchReport(ledger, ctx.options.dbPath, { ...report, findings }, receipt, scan.folder) !== "pending") recovered++;
    } catch { /* A missing or mismatched receipt never releases the reservation. */ }
  }
  if (recovered) ctx.deps.err(`Recovered ${recovered} attached batch receipt${recovered === 1 ? "" : "s"} without another model request.`);
}
