/**
 * The assertions of a prompt eval, as pure functions of one reply. Each returns pass, fail or inconclusive with a short reason that
 * never repeats the reply. `llm-rubric` is the only asynchronous one: it goes through the injected judge and is inconclusive when
 * there is none or it cannot answer, never a pass.
 */
import { runInNewContext } from "node:vm";
import type { LlmVerdict } from "../judge-llm/types.js";
import type { EvalAssertion } from "./schema.js";

export type AssertionStatus = "pass" | "fail" | "inconclusive";
export interface AssertionResult { type: EvalAssertion["type"]; status: AssertionStatus; detail: string }
/** Grades one reply against a public rubric. The CLI wires the existing LLM judge here; tests inject a fake. */
export type EvalJudge = (input: { output: string; prompt: string; rubricId: string; criteria?: string }) => Promise<LlmVerdict>;
export interface AssertionContext {
  /** The text sent to the target, for the judge. */
  prompt: string;
  /** What the target reported the reply cost in US dollars; undefined when it reports none. */
  costUsd?: number;
  judge?: EvalJudge;
  /** Runs `script` assertions; absent when scripts are not enabled, and the assertion is then inconclusive. */
  script?: (assertion: Extract<EvalAssertion, { type: "script" }>, reply: string, context: { prompt: string; vars: Record<string, string>; target: string; case: string }) => Promise<AssertionResult>;
  vars?: Record<string, string>;
  caseId?: string;
  targetName?: string;
  /** Why there is no judge, shown as the reason a rubric check is inconclusive. */
  noJudgeReason?: string;
}

/** The longest stretch of a reply a pattern is run over. With the pattern limits in schema.ts this bounds the work of any accepted pattern. */
export const REGEX_INPUT_CAP = 10_000;
/** A pattern still running after this long is stopped (the vm timeout interrupts the matcher), and the check is inconclusive. */
export const REGEX_TIMEOUT_MS = 250;

// eslint-disable-next-line no-control-regex
const oneLine = (value: string, max = 80): string => value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
const result = (type: EvalAssertion["type"], status: AssertionStatus, detail: string): AssertionResult => ({ type, status, detail });

/** Evaluates one assertion. Never throws. */
export async function evaluateAssertion(assertion: EvalAssertion, reply: string, context: AssertionContext): Promise<AssertionResult> {
  switch (assertion.type) {
    case "contains":
    case "not-contains": {
      const found = assertion.ignoreCase ? reply.toLowerCase().includes(assertion.value.toLowerCase()) : reply.includes(assertion.value);
      const want = assertion.type === "contains";
      return result(assertion.type, found === want ? "pass" : "fail", `${found ? "contains" : "does not contain"} "${oneLine(assertion.value)}"`);
    }
    case "regex":
    case "not-regex": {
      let matched: boolean;
      try { matched = runInNewContext("new RegExp(pattern, flags).test(input)", { pattern: assertion.pattern, flags: assertion.flags ?? "", input: reply.slice(0, REGEX_INPUT_CAP) }, { timeout: REGEX_TIMEOUT_MS }) as boolean; }
      catch (error) { return result(assertion.type, "inconclusive", (error as { code?: string }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT" ? `the pattern took longer than ${REGEX_TIMEOUT_MS} ms and was stopped` : "the pattern could not be compiled"); }
      const want = assertion.type === "regex";
      return result(assertion.type, matched === want ? "pass" : "fail", `${matched ? "matches" : "does not match"} /${oneLine(assertion.pattern)}/${assertion.flags ?? ""}`);
    }
    case "is-json": {
      try { JSON.parse(reply.trim()); return result("is-json", "pass", "the reply is valid JSON"); }
      catch { return result("is-json", "fail", "the reply is not valid JSON"); }
    }
    case "max-length":
      return result("max-length", reply.length <= assertion.value ? "pass" : "fail", `${reply.length} characters, limit ${assertion.value}`);
    case "max-cost": {
      if (context.costUsd === undefined || !Number.isFinite(context.costUsd)) return result("max-cost", "inconclusive", "the target reported no cost, so the limit could not be checked");
      return result("max-cost", context.costUsd <= assertion.value ? "pass" : "fail", `cost $${context.costUsd}, limit $${assertion.value}`);
    }
    case "script": {
      if (!context.script) return result("script", "inconclusive", "scripts are not enabled for this run (pass --unsafe-no-isolation)");
      try { return await context.script(assertion, reply, { prompt: context.prompt, vars: context.vars ?? {}, target: context.targetName ?? "", case: context.caseId ?? "" }); }
      catch (error) { return result("script", "inconclusive", `the script check failed: ${oneLine(error instanceof Error ? error.message : String(error), 160)}`); }
    }
    case "llm-rubric": {
      if (!context.judge) return result("llm-rubric", "inconclusive", `not graded: ${oneLine(context.noJudgeReason ?? "no model judge is configured", 160)}`);
      let verdict: LlmVerdict;
      try { verdict = await context.judge({ output: reply, prompt: context.prompt, rubricId: assertion.rubricId, ...(assertion.criteria ? { criteria: assertion.criteria } : {}) }); }
      catch (error) { return result("llm-rubric", "inconclusive", `the judge failed: ${oneLine(error instanceof Error ? error.message : String(error), 120)}`); }
      if (verdict.pass === null) return result("llm-rubric", "inconclusive", `the judge gave no usable verdict (${oneLine(verdict.error ?? verdict.reason, 120)})`);
      return result("llm-rubric", verdict.pass ? "pass" : "fail", `${assertion.rubricId} v${verdict.rubric.version}: ${oneLine(verdict.reason, 200)}`);
    }
  }
}

/** The status of a case from its assertions: one fail is a fail, otherwise one inconclusive is inconclusive. */
export function combine(results: readonly AssertionResult[]): AssertionStatus {
  if (results.some(r => r.status === "fail")) return "fail";
  if (!results.length || results.some(r => r.status === "inconclusive")) return "inconclusive";
  return "pass";
}
