import { isHoldoutCase } from "./eval-holdout.js";

interface Attempt {
  status: "pass" | "fail" | "inconclusive";
  cached?: boolean;
  costUsd?: number;
}

interface Cell extends Attempt {
  prompt: string;
  case: string;
  target: string;
  costSource?: string;
  attempts?: readonly Attempt[];
  repeat?: { runs: number };
}

interface Run { cells: readonly Cell[]; stopped?: boolean }
interface Thresholds { baseline: string; minSavingsPercent?: number; minPassRate?: number }
export interface ImprovementOptions extends Thresholds {
  candidate: string;
  caseIds?: readonly string[];
}
export interface SelectionOptions extends Thresholds { candidates: readonly string[] }

interface Recommendation { recommendation: "promote" | "keep" | "inconclusive"; reasons: string[] }
interface Summary { id: string; passRate: number | null; costUsd: number | null }
export interface ImprovementDecision extends Recommendation {
  matched: number;
  wins: number;
  regressions: number;
  ties: number;
  baseline: Summary;
  candidate: Summary;
  savingsPercent: number | null;
}
export interface ImprovementSelection extends Recommendation {
  /** Development winner, even if verification later rejects it. */
  winner: string | null;
  development: ImprovementDecision[];
  holdout: ImprovementDecision | null;
}

function measurements(cell: Cell) {
  const runs = cell.attempts ?? [cell];
  if (!Array.isArray(runs) || !runs.length || (cell.repeat !== undefined && runs.length !== cell.repeat?.runs)
    || cell.cached || cell.costSource === "cached" || runs.some(a => !a || a.cached || (a.status !== "pass" && a.status !== "fail"))) return;
  const passes = runs.filter(a => a.status === "pass").length;
  if (cell.status !== (passes === runs.length ? "pass" : "fail")) return;
  // Each repeated case gets one verdict. Compare actual spend across all attempts, never just the displayed reply.
  const cost = runs.reduce((sum, a) => sum + (typeof a.costUsd === "number" && a.costUsd >= 0 ? a.costUsd : NaN), 0);
  return { passes, runs: runs.length, cost };
}

const inRange = (x: number, max: number) => Number.isFinite(x) && x >= 0 && x <= max;
const summary = (id: string, passed: number, cost: number, count: number): Summary => ({
  id, passRate: count ? passed / count : null, costUsd: count && Number.isFinite(cost) ? cost : null,
});

/** Compare cases in a single run. A win elsewhere cannot cancel a regression. */
export function compareImprovement(run: Run, options: ImprovementOptions): ImprovementDecision {
  const { baseline, candidate, minPassRate = 0, minSavingsPercent } = options;
  const requested = options.caseIds && new Set(options.caseIds);
  const missing = new Set(requested);
  const problems = new Set<string>();
  if (run.stopped) problems.add("The evaluation was interrupted.");
  if (!baseline.trim() || !candidate.trim() || baseline === candidate) problems.add("Choose two distinct prompts.");
  if (!inRange(minPassRate, 1) || (minSavingsPercent !== undefined && !inRange(minSavingsPercent, 100))) problems.add("Invalid pass rate or savings threshold.");
  const pairs = new Map<string, { before?: Cell; after?: Cell }>();
  for (const cell of run.cells) {
    if ((requested && !requested.has(cell.case)) || (cell.prompt !== baseline && cell.prompt !== candidate)) continue;
    missing.delete(cell.case);
    if (!cell.case.trim() || !cell.target.trim()) problems.add("Each reply needs a case and a target.");
    const key = JSON.stringify([cell.case, cell.target]);
    const side = cell.prompt === baseline ? "before" : "after";
    const pair = pairs.get(key) ?? {};
    if (pair[side]) problems.add("Duplicate replies for a case and target.");
    pair[side] = cell;
    pairs.set(key, pair);
  }
  if (missing.size) problems.add("Some requested cases are absent.");
  let matched = 0, wins = 0, regressions = 0, beforePass = 0, afterPass = 0, beforeCost = 0, afterCost = 0;
  // Stable accumulation order keeps comparisons reproducible across differently ordered reports.
  for (const key of [...pairs.keys()].sort()) {
    const { before, after } = pairs.get(key)!;
    if (!before || !after) { problems.add("Missing baseline or candidate replies."); continue; }
    const a = measurements(before), b = measurements(after);
    if (!a || !b || a.runs !== b.runs) { problems.add("Use conclusive, uncached replies with equal attempt counts."); continue; }
    matched++;
    beforePass += Number(before.status === "pass");
    afterPass += Number(after.status === "pass");
    beforeCost += a.cost;
    afterCost += b.cost;
    if (b.passes < a.passes) regressions++;
    else if (before.status === "fail" && after.status === "pass") wins++;
  }
  if (!matched) problems.add("No comparable replies.");
  const savings = (1 - afterCost / beforeCost) * 100;
  const savingsPercent = matched && beforeCost > 0 && Number.isFinite(beforeCost) && Number.isFinite(savings)
    ? Number(savings.toFixed(10)) : null;
  const decision = {
    matched, wins, regressions, ties: matched - wins - regressions, savingsPercent,
    baseline: summary(baseline, beforePass, beforeCost, matched), candidate: summary(candidate, afterPass, afterCost, matched),
  };
  if (minSavingsPercent !== undefined && savingsPercent === null) problems.add("Savings require complete costs and positive baseline spend.");
  if (problems.size) return { ...decision, recommendation: "inconclusive", reasons: [...problems] };
  const reasons: string[] = [];
  if (regressions) reasons.push("At least one case regressed.");
  if (afterPass / matched < minPassRate) reasons.push("Candidate pass rate is below the minimum.");
  if (minSavingsPercent !== undefined && savingsPercent! < minSavingsPercent) reasons.push("Savings are below the requested minimum.");
  if (!wins && (savingsPercent ?? 0) <= 0) reasons.push("No quality gain or proven cost reduction.");
  return { ...decision, recommendation: reasons.length ? "keep" : "promote", reasons };
}

/** Rank by newly passing cases, then savings, then ID. The holdout cannot influence ranking or trigger a second selection. */
export function selectImprovement(run: Run, options: SelectionOptions): ImprovementSelection {
  const { baseline, candidates } = options;
  const invalid = (reason: string): ImprovementSelection => ({ recommendation: "inconclusive", reasons: [reason], winner: null, development: [], holdout: null });
  const ids = new Set(candidates);
  if (!ids.size || ids.size !== candidates.length || ids.has(baseline) || candidates.some(id => !id.trim())) return invalid("Choose distinct candidates and a separate baseline.");
  const dev: Cell[] = [], test: Cell[] = [];
  for (const cell of run.cells) {
    if (cell.prompt !== baseline && !ids.has(cell.prompt)) continue;
    if (!cell.case.trim() || /#\d+/.test(cell.case)) return invalid("Use stable case IDs instead of numbered dataset rows.");
    (isHoldoutCase(cell.case) ? test : dev).push(cell);
  }
  if (!test.length || !dev.length) return invalid("Both development and holdout cases are required.");
  const development = candidates.map(candidate => compareImprovement({ ...run, cells: dev }, { ...options, candidate }));
  development.sort((a, b) => b.wins - a.wins || (b.savingsPercent ?? -Infinity) - (a.savingsPercent ?? -Infinity)
    || (a.candidate.id < b.candidate.id ? -1 : 1));
  const winner = development.find(d => d.recommendation === "promote")?.candidate.id ?? null;
  if (!winner) return {
    winner, development, holdout: null, recommendation: development.some(d => d.recommendation === "inconclusive") ? "inconclusive" : "keep",
    reasons: ["No candidate qualified on development cases.", ...new Set(development.flatMap(d => d.reasons))],
  };
  const holdout = compareImprovement({ ...run, cells: test }, { ...options, candidate: winner });
  return { winner, development, holdout, recommendation: holdout.recommendation, reasons: holdout.reasons };
}
