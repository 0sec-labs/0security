import { expect, test } from "vitest";
import { evaluationForm, verdict } from "./evaluation";

test("missing responses are unscored and labels are case sensitive", () => {
  expect(verdict("support", " ")).toBeNull();
  expect(verdict("", "support")).toBeNull();
  expect(verdict("billing", "billing ")).toBe(true);
  expect(verdict("billing", "Billing")).toBe(false);
});

test("only inputs and expected labels move into a local evaluation", () => {
  const form = evaluationForm([["Where is my order?", "shipping", "private reply"]]);
  expect(form.targets).toEqual([{ kind: "echo", name: "preview" }]);
  expect(form.evals?.cases[0]?.assert).toEqual([{ type: "equals", value: "shipping" }]);
  expect(JSON.stringify(form)).not.toContain("private reply");
  expect(evaluationForm(undefined).evals?.cases).toHaveLength(1);
});
