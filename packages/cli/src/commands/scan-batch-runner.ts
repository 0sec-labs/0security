/**
 * The runner of one batch of a batched scan: a thread for the batch's units (or a pinned-source receipt), its cost and
 * attempts on the run's books, and the outcome the ledger records. Used by the batched scan and by a `--join` worker.
 */
import type { Batch } from "@0/engine";
import type { BatchPromptInfo } from "@0/engine/shared";
import { coverageRounds, type BatchOutcome } from "../scan-batches.js";
import { knownIn } from "../scan-known.js";
import { batchOutcomeFromPass } from "../scan-refusal-fallback.js";
import { unitEvidence } from "../scan-unit-results.js";
import type { pinnedBatchRunner } from "./scan-pi-batch.js";
import type { PassContext, PassExtra, PassResult, ScanDeps, ScanOptions } from "./scan.js";

/** Runs one batch as a thread (or a pinned-source receipt) and shapes its outcome; shared by the batched scan and a --join worker. */
export function batchRunner(input: {
  deps: ScanDeps; options: ScanOptions; summaryText: string; ran: Map<string, PassResult>;
  batchRuns: Map<number, { attempts: number; durationMs: number; costUsd: number | null; threadIds: string[] }>;
  pinnedBatches?: ReturnType<typeof pinnedBatchRunner>;
  runPass: (ctx: PassContext, index: number, extra: PassExtra) => Promise<PassResult>;
}): (passCtx: PassContext, batch: Batch, totalBatches: number, batchBudget: number) => Promise<BatchOutcome> {
  const { deps, options, ran, batchRuns, pinnedBatches, runPass } = input;
  const setup = { summaryText: input.summaryText };
  return async (passCtx: PassContext, batch: Batch, totalBatches: number, batchBudget: number): Promise<BatchOutcome> => {
    // Hits of the pattern scanners that sit in this batch's files are its leads; the others belong to other batches.
    const files = new Set(batch.units.flatMap(unit => unit.files ?? [unit.path]));
    const leads = passCtx.prePass?.leads.filter(lead => lead.path !== undefined && files.has(lead.path)) ?? [];
    const prePass = passCtx.prePass && (leads.length || passCtx.worktreeSource) ? { ...passCtx.prePass, leads, total: leads.length } : undefined;
    const info: BatchPromptInfo = { index: batch.index, total: totalBatches, units: batch.units, summary: setup.summaryText, ...(batch.module ? { module: batch.module } : {}), ...(batch.owners ? { owners: batch.owners } : {}) };
    // Prefer the captured snapshot over reviewScopeFiles: a directory/worktree pin cannot fall back to the console,
    // so dropping a captured path here fails the batch before inference.
    const inScope = new Set(passCtx.worktreeSource?.files.map(file => file.path) ?? passCtx.scopeFiles);
    const stats = batchRuns.get(batch.index) ?? { attempts: 0, durationMs: 0, costUsd: 0, threadIds: [] };
    batchRuns.set(batch.index, stats);
    stats.attempts++;
    const attemptStarted = deps.now().getTime();
    let pass: PassResult;
    try {
      const scopedFiles = [...files].filter(file => inScope.has(file)).sort();
      const pinned = await pinnedBatches?.run(passCtx, batch, batchBudget, scopedFiles, files.size, prePass);
      if (pinned) {
        if (pinned.pass) { ran.set(pinned.pass.threadId, pinned.pass); stats.threadIds.push(pinned.pass.threadId); }
        stats.costUsd = stats.costUsd === null || pinned.outcome.costUsd === undefined ? null : stats.costUsd + pinned.outcome.costUsd;
        return pinned.outcome;
      }
      pass = await runPass(passCtx, batch.index, { batch: info, budget: batchBudget, prePass, files: [...files].filter(file => inScope.has(file)).sort(), ...(passCtx.known ? { known: knownIn(passCtx.known, files) } : {}) });
    } catch (error) { stats.costUsd = null; throw error; }
    finally { stats.durationMs += Math.max(0, deps.now().getTime() - attemptStarted); }
    stats.threadIds.push(pass.threadId);
    stats.costUsd = stats.costUsd === null || pass.costUsd === undefined ? null : stats.costUsd + pass.costUsd;
    ran.set(pass.threadId, pass);
    // The full findings go with the evidence so a --join worker can send them to its coordinator.
    return batchOutcomeFromPass(pass, batch, coverageRounds(options) > 0, { ...unitEvidence(pass), records: pass.stored.findings });
  };
}
