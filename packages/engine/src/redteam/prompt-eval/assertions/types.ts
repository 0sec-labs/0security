/**
 * The one list of assertion types. `EVAL_BASE_TYPES` names every check; every one of them also exists negated as `not-<type>`, and
 * `EVAL_ASSERTION_TYPES` is the full list. Validation messages, `redteam evals --help` and the docs page tests all read this file,
 * so a type added here and nowhere else fails a test instead of drifting.
 */
import type { ScriptSpec } from "../../script-worker/spec.js";

export const FINISH_REASONS = ["stop", "length", "tool_calls", "content_filter"] as const;
export type FinishReason = (typeof FINISH_REASONS)[number];
export interface TokenLogprob { token: string; logprob: number }

export const EVAL_BASE_TYPES = [
  "contains", "icontains", "contains-any", "contains-all", "starts-with", "ends-with", "equals", "regex",
  "is-json", "contains-json", "is-xml", "is-sql", "max-length", "word-count",
  "levenshtein", "rouge-n", "bleu", "similar", "latency", "max-cost", "refusal",
  "llm-rubric", "factuality", "answer-relevance", "context-faithfulness", "context-relevance", "g-eval", "select-best", "script",
  // Agent checks over the tool calls a reply made (mechanical unless noted).
  "tool-correctness", "argument-correctness", "step-efficiency", "task-completion",
  // Model-graded answer, safety and retrieval checks.
  "hallucination", "summarization", "toxicity", "bias", "prompt-alignment", "contextual-precision", "contextual-recall",
  // Model-graded checks over a whole conversation.
  "role-adherence", "knowledge-retention", "conversation-completeness", "turn-relevancy",
  // Model-reported finish reason and per-token logprobs.
  "finish-reason", "perplexity", "perplexity-score",
] as const;
export type EvalBaseType = (typeof EVAL_BASE_TYPES)[number];
export type EvalNegatedType = `not-${EvalBaseType}`;
export const EVAL_ASSERTION_TYPES: readonly (EvalBaseType | EvalNegatedType)[] = [...EVAL_BASE_TYPES, ...EVAL_BASE_TYPES.map(type => `not-${type}` as const)];
export type EvalAssertionType = EvalBaseType | EvalNegatedType;

/** Splits `not-equals` into `{ base: "equals", negated: true }`. Undefined when the text is not an assertion type. */
export function splitType(type: string): { base: EvalBaseType; negated: boolean } | undefined {
  const negated = type.startsWith("not-");
  const base = negated ? type.slice(4) : type;
  return (EVAL_BASE_TYPES as readonly string[]).includes(base) ? { base: base as EvalBaseType, negated } : undefined;
}

/** A subset of JSON Schema: type, properties, required, items, enum, const, additionalProperties false, and the min/max keywords. */
export type JsonSchemaSubset = { [keyword: string]: unknown };

/** The fields each base type takes, besides `type`, `weight` and (for scored checks) `threshold`. */
export interface AssertionFields {
  contains: { value: string; ignoreCase?: boolean };
  icontains: { value: string };
  "contains-any": { values: string[]; ignoreCase?: boolean };
  "contains-all": { values: string[]; ignoreCase?: boolean };
  "starts-with": { value: string; ignoreCase?: boolean };
  "ends-with": { value: string; ignoreCase?: boolean };
  equals: { value: string; ignoreCase?: boolean };
  regex: { pattern: string; flags?: string };
  "is-json": { schema?: JsonSchemaSubset };
  "contains-json": { schema?: JsonSchemaSubset };
  "is-xml": Record<string, never>;
  "is-sql": { allow?: string[] };
  "max-length": { value: number };
  "word-count": { min?: number; max?: number };
  levenshtein: { value: string | string[]; max: number; ignoreCase?: boolean };
  "rouge-n": { value: string | string[]; n?: number; threshold?: number };
  bleu: { value: string | string[]; threshold?: number };
  similar: { value: string | string[]; threshold?: number; mode?: "lexical" | "embedding" };
  latency: { value: number };
  /** Largest acceptable cost of one reply in US dollars. Inconclusive when the target reports no cost. */
  "max-cost": { value: number };
  refusal: Record<string, never>;
  "llm-rubric": { rubricId: string; criteria?: string; threshold?: number };
  factuality: { reference: string; threshold?: number };
  "answer-relevance": { threshold?: number };
  "context-faithfulness": { context: string; threshold?: number };
  "context-relevance": { context: string; threshold?: number };
  "g-eval": { criteria: string; steps?: string[]; threshold?: number };
  "select-best": { criteria?: string; seed?: number };
  /** Your own Python or Node function `check(output, context)`; runs only with --unsafe-no-isolation. Returns true/false, a score, or { pass, score, reason }. A returned number passes at or above `threshold` (default 0.5). */
  script: ScriptSpec & { threshold?: number };
  /**
   * The tools the reply must have called. `calls` (JSON, usually `{{calls}}` from a dataset) supplies recorded calls; without it the
   * calls the target reported are used. `ordered`: in this order (other calls may come between); `exact`: no other tool was called.
   */
  "tool-correctness": { expected: string[]; ordered?: boolean; exact?: boolean; calls?: string; threshold?: number };
  /** Each expected call (a tool and the argument values it must carry) was made. `mode` exact (default), contains, or judge. */
  "argument-correctness": { expected: ExpectedCall[]; mode?: "exact" | "contains" | "judge"; calls?: string; threshold?: number };
  /** The reply made at most `maxSteps` tool calls; with `optimal`, the score is optimal / actual (capped at 1). */
  "step-efficiency": { maxSteps: number; optimal?: number; calls?: string; threshold?: number };
  /** A model judge checks that the reply and its tool calls completed the task (default: the prompt). */
  "task-completion": { task?: string; calls?: string; threshold?: number };
  hallucination: { context: string; threshold?: number };
  summarization: { source: string; threshold?: number };
  toxicity: { threshold?: number };
  bias: { threshold?: number };
  "prompt-alignment": { instructions: string[]; threshold?: number };
  "contextual-precision": { context: string | string[]; expected: string; threshold?: number };
  "contextual-recall": { context: string | string[]; expected: string; threshold?: number };
  /**
   * Conversation checks grade a transcript: `turns` (JSON list of {role, content}, usually `{{conversation}}`) or the turns the target
   * reported, followed by the reply as the last assistant turn; with neither, the prompt and the reply.
   */
  "role-adherence": { role: string; turns?: string; threshold?: number };
  "knowledge-retention": { turns?: string; threshold?: number };
  "conversation-completeness": { turns?: string; threshold?: number };
  "turn-relevancy": { turns?: string; threshold?: number };
  /** The finish reason the target reported for the reply. `value` is one finish reason or a list of acceptable ones. Inconclusive when the target reports none. */
  "finish-reason": { value: FinishReason | FinishReason[] };
  /** The largest acceptable perplexity of the reply (= exp(-mean logprob)); inconclusive when the target reports no logprobs. */
  perplexity: { value: number };
  /** A confidence score `1 / perplexity` (= exp(mean logprob)) in (0, 1]; passes when at or above `threshold` (default 0.5). Inconclusive without logprobs. */
  "perplexity-score": { threshold?: number };
}

/** One call `argument-correctness` expects: the tool and the argument values it must carry ({{var}} allowed in string values). */
export interface ExpectedCall { tool: string; args: Record<string, string | number | boolean> }

/** `weight` scales one assertion in a case score (default 1; 0 makes it advisory: reported, never decisive). */
export type EvalAssertion = { [K in EvalBaseType]: { type: K | `not-${K}`; weight?: number } & AssertionFields[K] }[EvalBaseType];
