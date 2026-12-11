import { caseScore, combine, evaluateAssertion, type AssertionContext, type AssertionResult } from "../assertions.js";
import type { EvalCell } from "../run.js";
import type { EvalsConfig } from "../schema.js";
import { splitType, type AssertionFields } from "./types.js";

export type MaxScoreContext = Pick<AssertionContext, "script" | "embed" | "noEmbedReason" | "judge" | "noJudgeReason">;

/** Evaluates `max-score` assertions across all replies of each case (no model) and marks the highest-scoring reply(s) as pass. */
export async function applyMaxScore(
  cells: EvalCell[],
  evals: EvalsConfig,
  shared: MaxScoreContext = {},
  clean: (text: string) => string = text => text,
): Promise<void> {
  for (const evalCase of evals.cases) {
    const indexes = evalCase.assert
      .map((a, i) => (splitType(a.type)?.base === "max-score" ? i : -1))
      .filter(i => i >= 0);
    if (!indexes.length) continue;
    const mine = cells.filter(
      cell => cell.case === evalCase.id && cell.reply !== undefined && cell.assertions.length === evalCase.assert.length,
    );
    for (const index of indexes) {
      const assertion = evalCase.assert[index]!;
      const negated = splitType(assertion.type)!.negated;
      const setAll = (status: AssertionResult["status"], detail: string): void => {
        for (const cell of mine) setCellAssertion(cell, index, { type: assertion.type, status, detail: clean(detail) }, assertion.weight);
      };
      if (mine.length < 2) {
        setAll("inconclusive", "max-score needs at least two replies to compare");
        continue;
      }
      const children = (assertion as AssertionFields["max-score"]).assert;
      const scores: (number | undefined)[] = [];
      for (const cell of mine) {
        const ctx: AssertionContext = {
          prompt: cell.input,
          vars: evalCase.vars,
          caseId: evalCase.id,
          targetName: cell.target,
          ...(cell.latencyMs !== undefined ? { latencyMs: cell.latencyMs } : {}),
          ...(cell.costUsd !== undefined ? { costUsd: cell.costUsd } : {}),
          ...shared,
        };
        const results: AssertionResult[] = [];
        for (const child of children) results.push(await evaluateAssertion(child, cell.reply!, ctx));
        scores.push(caseScore(results));
      }
      if (scores.some(s => s === undefined)) {
        setAll("inconclusive", "max-score could not be decided because at least one reply had an inconclusive child assertion");
        continue;
      }
      const numeric = scores as number[];
      const best = Math.max(...numeric);
      mine.forEach((cell, i) => {
        const s = numeric[i]!;
        const won = s === best;
        const detail = won
          ? `highest weighted score ${s.toFixed(2)} of ${mine.length} replies`
          : `weighted score ${s.toFixed(2)} below best ${best.toFixed(2)}`;
        setCellAssertion(
          cell,
          index,
          { type: assertion.type, status: won !== negated ? "pass" : "fail", detail: clean(detail), score: s },
          assertion.weight,
        );
      });
    }
    for (const cell of mine) {
      cell.status = combine(cell.assertions, evalCase.threshold);
      if (evalCase.threshold !== undefined) {
        const score = caseScore(cell.assertions);
        if (score !== undefined) cell.score = score;
        else delete cell.score;
      }
    }
  }
}

function setCellAssertion(cell: EvalCell, index: number, res: AssertionResult, weight: number | undefined): void {
  cell.assertions[index] = { ...res, ...(weight !== undefined && weight !== 1 ? { weight } : {}) };
}
