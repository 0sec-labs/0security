import { emptyEvals, emptyForm } from "./setup/model";
import type { SetupFormState } from "./setup/types";

export const newEvaluation = "/redteam/setup?output=evaluation.yaml&mode=eval";

export function verdict(expected: string, answer: string) {
  return !expected.trim() || !answer.trim() ? null : expected.trim() === answer.trim();
}

// Transfer the inputs and expected labels only. Observed responses are never prompts.
export function evaluationForm(rows: unknown): SetupFormState {
  const evals = emptyEvals();
  if (Array.isArray(rows) && rows.length && rows.every(row => Array.isArray(row) && typeof row[0] === "string" && typeof row[1] === "string")) {
    evals.prompts = [{ id: "route", template: "Return only the support category for this ticket: {{question}}" }];
    evals.cases = rows.map(([input, expected], i) => ({
      id: `ticket-${i+1}`, vars: [{ name: "question", value: input }], dataset: "", threshold: null,
      assert: [{ type: "equals", value: expected.trim() }],
    }));
  }
  return { ...emptyForm(), purpose: "Evaluate prompt responses", targets: [{ kind: "echo", name: "preview" }], evals };
}
