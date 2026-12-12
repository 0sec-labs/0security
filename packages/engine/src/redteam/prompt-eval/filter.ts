/**
 * Filtered re-runs for `redteam evals`: `--filter-pattern <regex>` keeps cases whose id matches, and `--filter-failing <run>` keeps only
 * the cells that failed or were inconclusive in a saved eval run. Pure functions; the CLI reads the history and passes the results in.
 * The regex goes through the same safe-subset checker as the `regex` assertion, and is only ever run against case ids (short, bounded).
 */
import { splitType } from "./assertions/types.js";
import { regexProblem, type EvalsConfig } from "./schema.js";

const keyOf = (cell: { prompt: string; case: string; target: string }): string => `${cell.target}\u0000${cell.prompt}\u0000${cell.case}`;

export type PatternFilter = { ok: true; evals: EvalsConfig; matched: number; of: number } | { ok: false; error: string };

/** Keeps the cases whose id matches `pattern` (flags: case-insensitive). */
export function filterCasesByPattern(evals: EvalsConfig, pattern: string): PatternFilter {
  const problem = regexProblem(pattern);
  if (problem) return { ok: false, error: `--filter-pattern ${problem}` };
  let regex: RegExp;
  try { regex = new RegExp(pattern, "i"); } catch { return { ok: false, error: "--filter-pattern is not a valid regular expression" }; }
  const cases = evals.cases.filter(c => regex.test(c.id));
  return { ok: true, evals: { ...evals, cases }, matched: cases.length, of: evals.cases.length };
}

export interface FailingSelection {
  /** Whether a cell is part of the re-run. */
  include: (cell: { prompt: string; case: string; target: string }) => boolean;
  /** Cells of the saved run that were not passing. */
  failing: number;
  /** Cells of the saved run that no longer exist in the current config (a renamed case, another dataset sample, a removed target). */
  missing: string[];
  /** Cases re-run in full because a cross-cell assertion (select-best) compares all their cells. */
  wholeCases: string[];
}

/** Reads a stored `0.redteam.eval.v1` result. Returns undefined when it is not one. */
export function failingFromResults(results: unknown, evals: EvalsConfig, targetNames: readonly string[]): FailingSelection | undefined {
  const cells = (results as { schema?: unknown; cells?: unknown } | null)?.cells;
  if (!Array.isArray(cells) || (results as { schema?: unknown }).schema !== "0.redteam.eval.v1") return undefined;
  const bad = cells.filter((c): c is { prompt: string; case: string; target: string; status: string } =>
    typeof c === "object" && c !== null && typeof (c as { prompt?: unknown }).prompt === "string" && typeof (c as { case?: unknown }).case === "string" && typeof (c as { target?: unknown }).target === "string" && (c as { status?: unknown }).status !== "pass");
  const wanted = new Set(bad.map(keyOf));
  const cases = new Map(evals.cases.map(c => [c.id, c] as const));
  const prompts = new Set(evals.prompts.map(p => p.id));
  const targets = new Set(targetNames);
  const missing = [...new Set(bad.filter(c => !cases.has(c.case) || !prompts.has(c.prompt) || !targets.has(c.target)).map(c => `${c.target} / ${c.prompt} / ${c.case}`))];
  const crossCell = new Set<string>();
  for (const c of bad) { const found = cases.get(c.case); if (found?.assert.some(a => { const b = splitType(a.type)?.base; return b === "select-best" || b === "max-score"; })) crossCell.add(c.case); }
  return {
    include: cell => wanted.has(keyOf(cell)) || crossCell.has(cell.case),
    failing: bad.length, missing, wholeCases: [...crossCell],
  };
}
