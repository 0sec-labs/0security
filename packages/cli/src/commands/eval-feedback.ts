import { EVAL_ASSERTION_TYPES, isHoldoutCase } from "@0/engine";

// The console child may receive counts, never saved case text, identifiers or replies.
export const FEEDBACK_ENV = "ZERO_EVAL_CHECK_COUNTS";
const known = new Set<string>(EVAL_ASSERTION_TYPES);

// Dataset expansion appends the source row number, which can change when rows move.
export const hasRowNumber = (id: string) => /#\d+/.test(id);

export function failedCheckCounts(cells: unknown): string | undefined {
  if (!Array.isArray(cells)) return;
  const counts = new Map<string, number>();
  let holdout = false;
  for (const cell of cells) {
    if (!cell || typeof cell.case !== "string" || !cell.case || hasRowNumber(cell.case)) return;
    if (isHoldoutCase(cell.case)) { holdout = true; continue; }
    if (cell.status !== "fail" || !Array.isArray(cell.assertions)) continue;
    for (const check of cell.assertions) {
      if (check?.status !== "fail" || !known.has(check.type)) continue;
      counts.set(check.type, (counts.get(check.type) ?? 0) + 1);
    }
  }
  if (!holdout || !counts.size) return;
  return JSON.stringify([...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 10));
}

/** Validate again in the child before interpolating anything into generation instructions. */
export function feedbackInstructions(raw?: string): string | undefined {
  if (!raw || raw.length > 2000) return;
  let counts: unknown;
  try { counts = JSON.parse(raw); } catch { return; }
  if (!Array.isArray(counts) || !counts.length || counts.length > 10 || !counts.every(pair =>
    Array.isArray(pair) && pair.length === 2 && known.has(pair[0]) && Number.isSafeInteger(pair[1]) && pair[1] > 0)) return;
  return "Prioritize correcting these checks that failed on development cases across this evaluation (check and failure count). Preserve the original task. "
    + counts.map(([type, count]) => `${type}: ${count}`).join(", ");
}
