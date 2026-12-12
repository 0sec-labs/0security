/**
 * `max-score`: after every cell of a case has its reply, ranks the replies (targets x prompts) by the weighted score of their other
 * assertions and passes the best; no model is asked. `not-max-score` is the reverse. Every reply tied with the best score passes.
 *
 * A reply's aggregate is the weighted average (or, with `method: sum`, the weighted sum) of its other assertions: a passing check counts
 * 1, a failing one 0, and a scored check counts its score whether it passed or not, so a near miss still ranks above a wide one (a
 * negated scored check counts 1 - score). A weight comes from `weights` by assertion type (`not-contains` first, then `contains`),
 * otherwise from the assertion's own `weight` (default 1); a weight of 0 leaves the check out. `select-best` and other `max-score`
 * checks are never counted. With `threshold`, the best aggregate must reach it or every reply fails.
 *
 * Fewer than two replies, a reply with an inconclusive counted check, or nothing to count leaves the check inconclusive, never a pass.
 */
import { caseScore, combine, type AssertionResult } from "../assertions.js";
import type { EvalCell } from "../run.js";
import type { EvalsConfig } from "../schema.js";
import { CROSS_CELL_TYPES, splitType, type AssertionFields, type EvalAssertion } from "./types.js";

const TIE = 1e-9;

/** The aggregate score of one cell, or a reason it has none. */
export function aggregateScore(results: readonly AssertionResult[], asserts: readonly EvalAssertion[], fields: AssertionFields["max-score"]): { score: number } | { reason: string } {
  let total = 0, weights = 0;
  for (let i = 0; i < asserts.length; i++) {
    const assertion = asserts[i]!, r = results[i];
    const split = splitType(assertion.type);
    if (!split || CROSS_CELL_TYPES.includes(split.base) || !r) continue;
    const weight = fields.weights?.[assertion.type] ?? fields.weights?.[split.base] ?? assertion.weight ?? 1;
    if (weight <= 0) continue;
    if (r.status === "inconclusive") return { reason: `its ${assertion.type} check is inconclusive` };
    const value = r.score !== undefined ? (split.negated ? 1 - r.score : r.score) : r.status === "pass" ? 1 : 0;
    total += weight * value; weights += weight;
  }
  if (!weights) return { reason: "it has no other check with a weight above 0 to score" };
  return { score: fields.method === "sum" ? total : total / weights };
}

/** Fills in the `max-score` results of every case and recomputes the status of the cells it touched. Mutates `cells`. */
export function applyMaxScore(cells: EvalCell[], evals: EvalsConfig): void {
  for (const evalCase of evals.cases) {
    const indexes = evalCase.assert.map((a, i) => (splitType(a.type)?.base === "max-score" ? i : -1)).filter(i => i >= 0);
    if (!indexes.length) continue;
    const mine = cells.filter(cell => cell.case === evalCase.id && cell.reply !== undefined && cell.assertions.length === evalCase.assert.length);
    for (const index of indexes) {
      const assertion = evalCase.assert[index]!;
      const fields = assertion as AssertionFields["max-score"] & EvalAssertion;
      const negated = splitType(assertion.type)!.negated;
      const put = (cell: EvalCell, status: AssertionResult["status"], detail: string): void => {
        cell.assertions[index] = { type: assertion.type, status, detail, ...(assertion.weight !== undefined && assertion.weight !== 1 ? { weight: assertion.weight } : {}) };
      };
      if (mine.length < 2) { for (const cell of mine) put(cell, "inconclusive", "max-score needs at least two replies to compare"); continue; }
      const scored = mine.map(cell => aggregateScore(cell.assertions, evalCase.assert, fields));
      const missing = scored.findIndex(s => "reason" in s);
      if (missing >= 0) {
        const detail = `not ranked: the reply of ${mine[missing]!.target} (prompt ${mine[missing]!.prompt}) cannot be scored, ${(scored[missing] as { reason: string }).reason}`;
        for (const cell of mine) put(cell, "inconclusive", detail);
        continue;
      }
      const scores = scored.map(s => (s as { score: number }).score);
      const best = Math.max(...scores);
      const winners = mine.filter((_, i) => scores[i]! >= best - TIE).map(cell => `${cell.target} / ${cell.prompt}`);
      const label = fields.method === "sum" ? "weighted sum" : "weighted average";
      mine.forEach((cell, i) => {
        const score = scores[i]!;
        if (fields.threshold !== undefined && best < fields.threshold) { put(cell, negated ? "pass" : "fail", `${label} ${score.toFixed(2)}; the best of ${mine.length} replies, ${best.toFixed(2)}, is below the threshold ${fields.threshold}`); return; }
        const won = score >= best - TIE;
        const detail = won ? `${label} ${score.toFixed(2)}, the best of ${mine.length} replies${winners.length > 1 ? ` (tied with ${winners.length - 1} other${winners.length === 2 ? "" : "s"})` : ""}` : `${label} ${score.toFixed(2)}; the best of ${mine.length} replies scored ${best.toFixed(2)} (${winners.slice(0, 3).join(", ")})`;
        put(cell, won !== negated ? "pass" : "fail", detail);
      });
    }
    for (const cell of mine) {
      cell.status = combine(cell.assertions, evalCase.threshold);
      if (evalCase.threshold !== undefined) { const score = caseScore(cell.assertions); if (score !== undefined) cell.score = score; else delete cell.score; }
    }
  }
}
