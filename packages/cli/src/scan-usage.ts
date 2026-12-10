import type { PolicyEntry, ScanReport } from "@0/engine/shared";
import type { ScanUsage } from "./scan-report.js";

/** What one finished thread reported. */
interface ThreadUsage { costUsd?: number | undefined; done: { usage: { inputTokens?: unknown; outputTokens?: unknown } } }

const measured = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Never estimate missing usage as zero. Repeated coverage rounds share cumulative thread usage. */
export function measuredTokens(results: readonly ThreadUsage[]): number | undefined {
  if (!results.length) return undefined;
  let total = 0;
  for (const result of results) {
    const { inputTokens, outputTokens } = result.done.usage;
    if (!measured(inputTokens) || !measured(outputTokens)) return undefined;
    total += inputTokens + outputTokens;
  }
  return total;
}

/** What the threads of a scan used: sums of what they reported, with a flag when a thread reported nothing (never zero for unknown). */
export function usageOf(results: readonly ThreadUsage[], model: string, spentUsd: number | undefined, batches: { reviewed: number; total: number }, allAttemptsReported = true): ScanUsage {
  const costs = results.map(result => result.costUsd);
  const usages = results.map(result => result.done.usage);
  const costUsd = costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0);
  return {
    costUsd, costComplete: allAttemptsReported && results.length > 0 && costs.every(cost => cost !== undefined),
    inputTokens: usages.reduce((sum, usage) => sum + (measured(usage.inputTokens) ? usage.inputTokens : 0), 0),
    outputTokens: usages.reduce((sum, usage) => sum + (measured(usage.outputTokens) ? usage.outputTokens : 0), 0),
    tokensComplete: allAttemptsReported && results.length > 0 && usages.every(usage => measured(usage.inputTokens) && measured(usage.outputTokens)),
    model, spentUsd: spentUsd ?? (allAttemptsReported && costs.every(cost => cost !== undefined) && results.length > 0 ? costUsd : null),
    threads: { total: results.length, unmeasured: results.filter(result => result.costUsd === undefined).length },
    batches,
  };
}

/** Batches of a ledger whose units are all reviewed, of all its batches. */
export function batchTally(units: readonly { batch: number; status: string }[]): { reviewed: number; total: number } {
  const byBatch = new Map<number, boolean>();
  for (const unit of units) byBatch.set(unit.batch, (byBatch.get(unit.batch) ?? true) && unit.status === "reviewed");
  return { reviewed: [...byBatch.values()].filter(Boolean).length, total: byBatch.size };
}


/** Scanner occurrences in the committed receipts, including batches loaded on resume. */
export function batchPrepass(reports: readonly ScanReport[]): Pick<NonNullable<ScanReport["coverage"]>, "prepass"> {
  const receipts = reports.flatMap(report => report.sourceReview?.prepass ? [report.sourceReview.prepass] : []);
  if (!receipts.length) return {};
  return { prepass: { tools: [...new Set(receipts.flatMap(receipt => receipt.tools))],
    leads: receipts.reduce((count, receipt) => count + receipt.leads, 0), batches: receipts.length,
    ...(receipts.some(receipt => receipt.input === "worktree") ? { input: "worktree" as const } : {}) } };
}

/** Only complete receipts contribute to a policy pass. A verified failure survives partial coverage. */
export function batchPolicy(reports: readonly Pick<ScanReport, "sourceReview" | "scanStatus">[], policies: readonly PolicyEntry[], coverage: Pick<NonNullable<ScanReport["coverage"]>, "complete" | "batches">): Pick<NonNullable<ScanReport["coverage"]>, "policyVerdicts"> {
  if (!policies.length) return {};
  const totalBatches = coverage.batches.total;
  const receipts = reports.flatMap(report => {
    const source = report.sourceReview;
    return report.scanStatus === "complete" && source?.reviewed && source.reviewed === source.files && source.policyVerdicts
      ? [source.policyVerdicts] : [];
  });
  return { policyVerdicts: policies.map(({ id, title, source }) => {
    const results = receipts.flatMap(receipt => receipt.filter(result => result.id === id));
    const failure = results.find(result => result.verdict === "fail");
    const pass = results.find(result => result.verdict === "pass");
    const verified = failure ?? (coverage.complete && results.length === totalBatches && totalBatches > 0 ? pass ?? results[0] : undefined);
    return { id, title, source, ...(verified ?? { verdict: "incomplete" }), reviewedBatches: results.length, totalBatches };
  }) };
}
