import { isHoldoutCase, selectImprovement, type EvalResults, type EvalsConfig } from "@0/engine";
import { hasRowNumber } from "./eval-feedback.js";
import { UsageError } from "./output.js";
import type { EvalsRunOptions } from "./redteam-evals.js";

export function validateImprovement(options: EvalsRunOptions): void {
  const { autoImprove, minSavings } = options;
  if (minSavings !== undefined && (autoImprove === undefined || !Number.isFinite(minSavings) || minSavings < 0 || minSavings > 100)) {
    throw new UsageError("--min-savings requires --auto-improve and a percentage from 0 to 100.");
  }
  if (autoImprove === undefined) return;
  if (!Number.isInteger(autoImprove) || autoImprove < 1 || autoImprove > 10) throw new UsageError("--auto-improve needs a whole number of variants from 1 to 10.");
  if (options.suggestPrompts !== undefined || options.watch || options.resume !== undefined || options.checkpoint !== undefined ||
      options.modelOutputs !== undefined || options.filterFailing !== undefined || options.filterErrorsOnly !== undefined || options.filterFailingOnly !== undefined ||
      options.retryErrors !== undefined || options.cache || options.memoryCache || options.cacheDir !== undefined) {
    throw new UsageError("--auto-improve needs one fresh evaluation. Omit prompt generation, watch, checkpoint, saved replies, replay filters and cache flags.");
  }
}

export function checkImprovementCases(evals: EvalsConfig): void {
  if (evals.prompts.length !== 1) throw new UsageError("--auto-improve needs one baseline. Select one template with --filter-prompts.");
  if (evals.cases.some(c => c.dataset || hasRowNumber(c.id))) throw new UsageError("--auto-improve needs stable case IDs instead of dataset row numbers.");
  const holdout = evals.cases.filter(c => isHoldoutCase(c.id)).length;
  if (!holdout || holdout === evals.cases.length) throw new UsageError("--auto-improve needs both development and holdout cases. Add more cases with stable IDs.");
}

/** Keep the suite gate intact. An improvement recommendation never publishes a prompt or masks a failed check. */
export function assessImprovement(results: EvalResults, minSavingsPercent?: number): string {
  const suggestions = results.suggestedPrompts!;
  const decision = selectImprovement(results, {
    baseline: suggestions[0]!.from, candidates: suggestions.map(s => s.id), minPassRate: results.minPass,
    ...(minSavingsPercent !== undefined ? { minSavingsPercent } : {}),
  });
  results.improvement = { ...decision, ...(minSavingsPercent !== undefined ? { minSavingsPercent } : {}) };
  const verified = decision.holdout;
  const outcome = decision.recommendation === "promote" ? "review " + decision.winner + " for promotion" :
    decision.recommendation === "keep" ? "keep the original" : "inconclusive";
  const detail = verified ? " Holdout: " + verified.matched + " matched, " + verified.wins + " improved, " +
    verified.regressions + " regressed. " + (verified.savingsPercent === null ? "Savings unknown." : "Inference savings: " + verified.savingsPercent.toFixed(2) + "%.") : "";
  return "Auto-improve: " + outcome + "." + detail + (decision.reasons.length ? " " + decision.reasons.join(" ") : "") + " No prompts changed.";
}
