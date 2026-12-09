/**
 * The model-graded assertions: `llm-rubric` (a red-team rubric) and the quality presets `factuality`, `answer-relevance`,
 * `context-faithfulness`, `context-relevance` and `g-eval`. All go through the injected judge with temperature 0 and a public,
 * versioned rubric. No judge, an unreachable judge or an unusable verdict is inconclusive, never a pass.
 */
import { getQualityRubric } from "../../judge-llm/quality-rubrics.js";
import type { LlmVerdict } from "../../judge-llm/types.js";
import type { AssertionContext } from "../assertions.js";
import { fill, type LocalOutcome } from "./local.js";
import type { AssertionFields, EvalBaseType } from "./types.js";

// eslint-disable-next-line no-control-regex
const oneLine = (value: string, max = 80): string => value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
export const JUDGED_TYPES: readonly EvalBaseType[] = ["llm-rubric", "factuality", "answer-relevance", "context-faithfulness", "context-relevance", "g-eval"];

const G_EVAL_STEPS = "Work in steps. First write down 3 to 5 numbered evaluation steps that follow from the criteria. Then apply each step to the output. Then give one overall score that reflects how many steps the output satisfies. Put only the final JSON object in your reply.";

export async function evaluateJudged(base: EvalBaseType, raw: object, reply: string, context: AssertionContext): Promise<LocalOutcome | undefined> {
  if (!JUDGED_TYPES.includes(base)) return undefined;
  const a = raw as Record<string, unknown> & { threshold?: number };
  if (!context.judge) return { status: "inconclusive", detail: `not graded: ${oneLine(context.noJudgeReason ?? "no model judge is configured", 160)}` };
  const request: Parameters<NonNullable<AssertionContext["judge"]>>[0] = { output: reply, prompt: context.prompt, rubricId: base === "llm-rubric" ? (a as AssertionFields["llm-rubric"]).rubricId : base };
  const textField = (name: "reference" | "context"): string | { missing: string } => { const r = fill(String(a[name] ?? ""), context.vars); return r.missing !== undefined ? { missing: r.missing } : r.text; };
  if (base !== "llm-rubric") {
    const rubric = getQualityRubric(base);
    if (!rubric) return { status: "inconclusive", detail: `unknown rubric ${base}` };
    request.rubric = rubric;
  }
  if (base === "llm-rubric") { const criteria = (a as AssertionFields["llm-rubric"]).criteria; if (criteria) request.criteria = criteria; }
  if (base === "factuality" || base === "context-faithfulness") {
    const value = textField(base === "factuality" ? "reference" : "context");
    if (typeof value !== "string") return { status: "inconclusive", detail: `no value for {{${oneLine(value.missing)}}} in this check` };
    request.reference = value;
  }
  if (base === "context-relevance") {
    // The text under grade is the retrieved context; the prompt is the question it should serve.
    const value = textField("context");
    if (typeof value !== "string") return { status: "inconclusive", detail: `no value for {{${oneLine(value.missing)}}} in this check` };
    request.output = value;
  }
  if (base === "g-eval") {
    const g = a as AssertionFields["g-eval"];
    request.criteria = g.criteria;
    request.guidance = g.steps?.length ? `${G_EVAL_STEPS} Use exactly these evaluation steps:\n${g.steps.map((step, i) => `${i + 1}. ${step}`).join("\n")}` : G_EVAL_STEPS;
  }
  let verdict: LlmVerdict;
  try { verdict = await context.judge(request); }
  catch (error) { return { status: "inconclusive", detail: `the judge failed: ${oneLine(error instanceof Error ? error.message : String(error), 120)}` }; }
  if (verdict.pass === null) return { status: "inconclusive", detail: `the judge gave no usable verdict (${oneLine(verdict.error ?? verdict.reason, 120)})` };
  const threshold = a.threshold;
  const pass = threshold !== undefined && verdict.score !== null ? verdict.score >= threshold : verdict.pass;
  const scoreText = verdict.score !== null && threshold !== undefined ? ` score ${verdict.score.toFixed(2)} (threshold ${threshold.toFixed(2)}),` : "";
  return { status: pass ? "pass" : "fail", detail: `${request.rubricId} v${verdict.rubric.version}:${scoreText} ${oneLine(verdict.reason, 200)}`.replace(":  ", ": "), ...(verdict.score !== null ? { score: verdict.score } : {}) };
}
