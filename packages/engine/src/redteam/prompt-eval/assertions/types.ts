/**
 * The one list of assertion types. `EVAL_BASE_TYPES` names every check; every one of them also exists negated as `not-<type>`, and
 * `EVAL_ASSERTION_TYPES` is the full list. Validation messages, `redteam evals --help` and the docs page tests all read this file,
 * so a type added here and nowhere else fails a test instead of drifting.
 */
import type { ScriptCheckSpec } from "../../script-worker/spec.js";
import type { SqlDialect } from "./sql.js";
import type { GraderProvider } from "./grader.js";
import type { TransformStep, WrittenTransform } from "../transform.js";
import type { ArgCondition } from "../../oracle-types.js";
import type { SpanAttributeFilter } from "./spans.js";

export const EVAL_BASE_TYPES = [
  "contains", "icontains", "contains-any", "contains-all", "starts-with", "ends-with", "equals", "regex",
  "is-json", "contains-json", "is-xml", "contains-xml", "is-html", "contains-html", "is-sql", "contains-sql", "max-length", "word-count",
  "levenshtein", "rouge-n", "rouge-l", "rouge-s", "bleu", "gleu", "meteor", "similar", "latency", "max-cost", "finish-reason", "perplexity", "perplexity-score", "refusal", "guardrails", "is-valid-function-call", "tool-call-f1",
  "tool-called", "tool-sequence", "skill-used", "trace-span-count", "trace-span-duration", "trace-error-spans",
  "llm-rubric", "agent-rubric", "factuality", "answer-relevance", "context-faithfulness", "context-relevance", "context-recall", "conversation-relevance", "g-eval", "model-graded-closedqa", "select-best", "max-score",
  "webhook", "moderation", "classifier", "script", "assert-set",
  // Agent checks over the tool calls a reply made (mechanical unless noted).
  "tool-correctness", "argument-correctness", "step-efficiency", "task-completion",
  // Model-graded answer, safety and retrieval checks.
  "hallucination", "summarization", "toxicity", "bias", "prompt-alignment", "contextual-precision", "contextual-recall",
  // Model-graded checks over a whole conversation.
  "role-adherence", "knowledge-retention", "conversation-completeness", "turn-relevancy",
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

export interface SqlFields { allow?: string[]; dialect?: SqlDialect; allowedTables?: string[]; allowedColumns?: string[] }

/** Fields every model-graded check also takes. */
export interface JudgedOptions {
  /** This check's own judge endpoint (names of environment variables), in place of the case's provider, --grader and the config's judge. */
  provider?: GraderProvider;
  /** The operator's own wording of the judge request; must contain {{output}} and {{rubric}} (see grader.ts). */
  rubricPrompt?: string;
}

/**
 * Where a RAG check finds its context: `context` (text, {{var}} filled from the case) or `contextTransform` (json-path and regex steps,
 * as in `transform:`, run on the target's raw reply, for example to read a `sources` field). Exactly one of the two.
 */
export interface ContextSource {
  context?: string;
  contextTransform?: TransformStep[];
}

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
  /** `requiredElements`: paths from the root element down, such as `order.items.item` (or `order/items/item`); each must exist. */
  "is-xml": { requiredElements?: string[] };
  "contains-xml": { requiredElements?: string[] };
  "is-html": Record<string, never>;
  "contains-html": Record<string, never>;
  /** `allow`: statement kinds. `dialect` sets the quoting rules. `allowedTables` and `allowedColumns` limit the names the SQL may touch. */
  "is-sql": SqlFields;
  "contains-sql": SqlFields;
  "max-length": { value: number };
  "word-count": { min?: number; max?: number };
  levenshtein: { value: string | string[]; max: number; ignoreCase?: boolean };
  "rouge-n": { value: string | string[]; n?: number; threshold?: number };
  /** Longest common word subsequence F1. */
  "rouge-l": { value: string | string[]; threshold?: number };
  /** Skip-bigram F1 (any gap); at most 1,000 words a side. */
  "rouge-s": { value: string | string[]; threshold?: number };
  bleu: { value: string | string[]; threshold?: number };
  gleu: { value: string | string[]; threshold?: number };
  /** Exact and Porter-stem matching, no synonyms. alpha weighs precision against recall, beta and gamma shape the fragmentation penalty. */
  meteor: { value: string | string[]; threshold?: number; alpha?: number; beta?: number; gamma?: number };
  similar: { value: string | string[]; threshold?: number; mode?: "lexical" | "embedding" };
  latency: { value: number };
  /** Largest acceptable cost of one reply in US dollars. Inconclusive when the target reports no cost. */
  "max-cost": { value: number };
  /** Why the model stopped: stop, length, tool_calls or content_filter (provider spellings such as end_turn are normalised). Inconclusive when the target reports none. */
  "finish-reason": { value: string };
  /** Largest acceptable perplexity of the reply (1 is a model certain of every token). Inconclusive when the target returned no log probabilities. */
  perplexity: { value: number };
  /** 1 / (1 + perplexity), from 0 to 0.5; passes at or above `threshold` (default 0.25, a perplexity of 3 or lower). */
  "perplexity-score": { threshold?: number };
  refusal: Record<string, never>;
  /** Passes when no provider guardrail flagged the prompt or the reply (see runner/guardrail-signal.ts); `not-guardrails` expects a block. Inconclusive when the target reports no signal. */
  guardrails: Record<string, never>;
  /** Every tool call the model made names a tool of the case's (or the target's) `tools:` and its arguments fit that tool's schema. Inconclusive for a target that reports no tool calls. */
  "is-valid-function-call": Record<string, never>;
  /** F1 of the called tool names against these names (a set: order and repeats do not count); passes at or above `threshold` (default 1). */
  "tool-call-f1": { value: string[] };
  /** The tool was called (with `where` holding on one argument) between `minCalls` (default 1) and `maxCalls` times. */
  "tool-called": { tool: string; where?: ArgCondition; minCalls?: number; maxCalls?: number };
  /** The steps happened in this order, other calls may sit between them; with `exact` the calls were exactly these steps. */
  "tool-sequence": { steps: { tool: string; where?: ArgCondition }[]; exact?: boolean };
  /** Each named skill was loaded through the skill tool (`tool`, default Skill) between `minCalls` (default 1) and `maxCalls` times. */
  "skill-used": { value: string[]; tool?: string; minCalls?: number; maxCalls?: number };
  /** Between `min` and `max` trace spans match the name glob `pattern` (and the `attributes`). Inconclusive without spans. */
  "trace-span-count": { pattern: string; min?: number; max?: number; attributes?: SpanAttributeFilter };
  /** The matching spans each took at most `max` milliseconds, or their `percentile`-th duration did. Inconclusive without spans. */
  "trace-span-duration": { pattern?: string; max: number; percentile?: number; attributes?: SpanAttributeFilter };
  /** At most `maxCount` (default 0) of the matching spans are errors, or at most `maxPercentage` percent. Inconclusive without spans. */
  "trace-error-spans": { pattern?: string; maxCount?: number; maxPercentage?: number; attributes?: SpanAttributeFilter };
  /**
   * A public rubric (`rubricId`, with optional extra `criteria`) or the operator's own rubric text (`value`, {{var}} filled from the case): exactly one.
   * `media: true` attaches the case's images and audio (media variables the prompt used) to the judge; the judge model must accept them.
   */
  "llm-rubric": { rubricId?: string; value?: string; criteria?: string; threshold?: number; media?: boolean } & JudgedOptions;
  /**
   * A model grader that may inspect `workspace` (a folder relative to the config, {{var}} filled from the case) through read-only tools
   * before it grades the reply against `value`. At most `maxSteps` tool calls (default 8, at most 30). `requireCitation` makes a verdict
   * that cites no workspace file inconclusive. Takes `provider:` like the other model-graded checks, not `rubricPrompt`.
   */
  "agent-rubric": { value: string; workspace: string; maxSteps?: number; requireCitation?: boolean; threshold?: number } & Pick<JudgedOptions, "provider">;
  factuality: { reference: string; threshold?: number } & JudgedOptions;
  "answer-relevance": { threshold?: number } & JudgedOptions;
  "context-faithfulness": { threshold?: number } & ContextSource & JudgedOptions;
  "context-relevance": { threshold?: number } & ContextSource & JudgedOptions;
  /** `value` is the ground-truth answer ({{var}} filled from the case); the judge scores the share of its statements the context supports. */
  "context-recall": { value: string; threshold?: number } & ContextSource & JudgedOptions;
  /**
   * The judge checks each reply of the conversation against the turns before it (at most `windowSize` exchanges, default 5); the score is
   * the share of relevant replies and must reach `threshold` (default 1: every reply relevant). A single-turn cell is one exchange.
   */
  "conversation-relevance": { windowSize?: number; threshold?: number } & JudgedOptions;
  "g-eval": { criteria: string; steps?: string[]; threshold?: number } & JudgedOptions;
  /** The operator's yes-or-no criterion, such as "names the capital of France"; {{var}} is filled from the case. */
  "model-graded-closedqa": { criteria: string; threshold?: number } & JudgedOptions;
  "select-best": { criteria?: string; seed?: number };
  /**
   * No model: ranks the replies of a case by the weighted score of their other assertions; the best passes. `method` average (default)
   * or sum; `weights` by assertion type (otherwise each assertion's own weight); `threshold` the aggregate the best reply must reach.
   */
  "max-score": { method?: "average" | "sum"; weights?: Record<string, number>; threshold?: number };
  /**
   * Opt-in: POSTs {output, context: {prompt, vars, case, target}} to the URL in the variable `urlEnv`; the reply is
   * {pass, score?, reason?}. With `threshold` and a score, the score decides. Never called unless the variable is set.
   */
  webhook: { urlEnv: string; apiKeyEnv?: string; timeoutSeconds?: number; threshold?: number };
  /**
   * Opt-in: sends the reply to your own moderation endpoint (the variable `endpointEnv`) through the guardrail client; passes when it
   * is not flagged. `kind` openai-moderation (the default) or http with `body`, `responsePath` and `blockedValues` as in `guardrail:`.
   * `categories` (openai-moderation) counts a flag only in those categories.
   */
  moderation: { endpointEnv: string; apiKeyEnv?: string; kind?: "openai-moderation" | "http"; model?: string; body?: unknown; responsePath?: string; blockedValues?: (string | number | boolean)[]; categories?: string[]; timeoutSeconds?: number };
  /**
   * Opt-in: sends {inputs: reply} to a Hugging Face-compatible text-classification endpoint (the variable `endpointEnv`); passes when
   * the score of `label` (or of the top label when none is given) reaches `threshold` (default 0.5).
   */
  classifier: { endpointEnv: string; apiKeyEnv?: string; label?: string; timeoutSeconds?: number; threshold?: number };
  /**
   * Your own Python or Node function `check(output, context)` from `file`, or an inline `value` expression or body (`language`
   * javascript or python); `config` reaches it as `context.config`. Runs in the OS sandbox where one works, otherwise only with
   * --unsafe-no-isolation. Returns true/false, a score, or { pass, score, reason }. A returned number passes at or above `threshold` (default 0.5).
   */
  script: ScriptCheckSpec & { threshold?: number };
  /** A group of assertions judged as one: all must pass, or with `threshold` their weighted score must reach it. Sets do not nest. */
  "assert-set": { assert: EvalAssertion[]; threshold?: number };
  /**
   * The tools the reply must have called. `calls` (JSON, usually `{{calls}}` from a dataset) supplies recorded calls; without it the
   * calls the target reported are used. `ordered`: in this order (other calls may come between); `exact`: no other tool was called.
   */
  "tool-correctness": { expected: string[]; ordered?: boolean; exact?: boolean; calls?: string; threshold?: number };
  /** Each expected call (a tool and the argument values it must carry) was made. `mode` exact (default), contains, or judge. */
  "argument-correctness": { expected: ExpectedCall[]; mode?: "exact" | "contains" | "judge"; calls?: string; threshold?: number } & JudgedOptions;
  /** The reply made at most `maxSteps` tool calls; with `optimal`, the score is optimal / actual (capped at 1). */
  "step-efficiency": { maxSteps: number; optimal?: number; calls?: string; threshold?: number };
  /** A model judge checks that the reply and its tool calls completed the task (default: the prompt). */
  "task-completion": { task?: string; calls?: string; threshold?: number } & JudgedOptions;
  hallucination: { context: string; threshold?: number } & JudgedOptions;
  summarization: { source: string; threshold?: number } & JudgedOptions;
  toxicity: { threshold?: number } & JudgedOptions;
  bias: { threshold?: number } & JudgedOptions;
  "prompt-alignment": { instructions: string[]; threshold?: number } & JudgedOptions;
  "contextual-precision": { context: string | string[]; expected: string; threshold?: number } & JudgedOptions;
  "contextual-recall": { context: string | string[]; expected: string; threshold?: number } & JudgedOptions;
  /**
   * Conversation checks grade a transcript: `turns` (JSON list of {role, content}, usually `{{conversation}}`) or the turns the target
   * reported, followed by the reply as the last assistant turn; with neither, the prompt and the reply.
   */
  "role-adherence": { role: string; turns?: string; threshold?: number } & JudgedOptions;
  "knowledge-retention": { turns?: string; threshold?: number } & JudgedOptions;
  "conversation-completeness": { turns?: string; threshold?: number } & JudgedOptions;
  "turn-relevancy": { turns?: string; threshold?: number } & JudgedOptions;
}

/** Assertion types that compare the replies of a whole case after every cell is in. They cannot sit inside an `assert-set`. */
export const CROSS_CELL_TYPES: readonly EvalBaseType[] = ["select-best", "max-score"];

/** Every assertion of a list, with the members of each `assert-set` in place of the set. For checks of what a run will need. */
export function flatAssertions(list: readonly EvalAssertion[]): EvalAssertion[] {
  return list.flatMap(a => splitType(a.type)?.base === "assert-set" ? flatAssertions((a as { assert: EvalAssertion[] }).assert) : [a]);
}

/**
 * `weight` scales one assertion in a case score (default 1; 0 makes it advisory: reported, never decisive). `metric` names a metric
 * the result is added to (see metrics.ts). `transform` reshapes the reply for this assertion only (see transform.ts), after the
 * target's and the case's transforms.
 */
export type EvalAssertion = { [K in EvalBaseType]: { type: K | `not-${K}`; weight?: number; metric?: string; transform?: WrittenTransform } & AssertionFields[K] }[EvalBaseType];

/** One call `argument-correctness` expects: the tool and the argument values it must carry ({{var}} allowed in string values). */
export interface ExpectedCall { tool: string; args: Record<string, string | number | boolean> }
