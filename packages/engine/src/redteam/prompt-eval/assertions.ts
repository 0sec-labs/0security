/**
 * The assertions of a prompt eval, as pure functions of one reply. Each returns pass, fail or inconclusive with a short reason that
 * never repeats the reply. `llm-rubric` is the only asynchronous one: it goes through the injected judge and is inconclusive when
 * there is none or it cannot answer, never a pass.
 */
import { runInNewContext } from "node:vm";
import type { LlmVerdict } from "../judge-llm/types.js";
import type { JudgeModel, Rubric } from "../judge-llm/types.js";
import type { WorkspaceSnapshot } from "./assertions/workspace.js";
import type { EmbedFn } from "./assertions/embeddings.js";
import { setOutcome } from "./assertions/assert-set.js";
import { evaluateExternal, type ExternalGraders } from "./assertions/external.js";
import type { GraderProvider } from "./assertions/grader.js";
import type { EvalMedia } from "./media.js";
import { evaluateAgentic, type ConversationTurn } from "./assertions/agentic.js";
import { evaluateJudged } from "./assertions/judged.js";
import { evaluateLocal } from "./assertions/local.js";
import { splitType } from "./assertions/types.js";
import { applyWrittenTransform } from "./transform.js";
import type { EvalAssertion } from "./schema.js";
import type { GuardrailSignal } from "../runner/guardrail-signal.js";
import type { ModelToolCall, ToolSpec } from "../runner/tool-calls.js";
import type { EvalSpan } from "./assertions/spans.js";

export type AssertionStatus = "pass" | "fail" | "inconclusive";
export interface AssertionResult {
  /** The check that ran, or `imported` for a grader result read from another tool's export (see import-openai-evals.ts). */
  type: EvalAssertion["type"] | "imported" | "function"; status: AssertionStatus; detail: string;
  /** 0 to 1, for scored checks (overlap, similarity, a judge score). */
  score?: number;
  /** The assertion's weight when it is not the default 1. */
  weight?: number;
  /** The named metric this result counts towards, when the assertion has `metric:`. */
  metric?: string;
}
/**
 * Grades one reply against a public rubric. The CLI wires the existing LLM judge here; tests inject a fake. `model` is the judge model behind
 * it, when there is one: `agent-rubric` talks to it directly, in several steps.
 */
export type EvalJudge = ((input: { output: string; prompt: string; rubricId: string; criteria?: string; /** A quality rubric (factuality and the like) to use instead of looking `rubricId` up among the red-team rubrics. */ rubric?: Rubric; /** Ground truth or retrieved context the rubric compares against. */ reference?: string; /** Extra instructions for the judge, such as the steps of a g-eval. */ guidance?: string; /** The operator's own wording of the request (see grader.ts). */ rubricPrompt?: string; /** Images and audio the judge should see (llm-rubric with `media: true`); needs a vision- or audio-capable judge model. */ media?: EvalMedia[] }) => Promise<LlmVerdict>) & { model?: JudgeModel };
/** The judge for a check's own `provider:`, or why there is none. */
export type EvalJudgeFor = (provider: GraderProvider) => EvalJudge | { reason: string };
export interface AssertionContext {
  /** The text sent to the target, for the judge. */
  prompt: string;
  /** The conversation the reply ends, oldest first, with the graded reply last; one exchange for a single-turn cell. `conversation-relevance` reads it. */
  conversation?: readonly { role: "user" | "assistant"; content: string }[];
  /** What the target reported the reply cost in US dollars; undefined when it reports none. */
  costUsd?: number;
  judge?: EvalJudge;
  /** Builds the judge a check names with `provider:`; absent when the runner offers none, and such a check is then inconclusive. */
  judgeFor?: EvalJudgeFor;
  /** The case's variables, for {{name}} in the text of the newer checks (not in `contains`, `regex` and the other original ones). */
  vars?: Readonly<Record<string, string>>;
  /** Why the model stopped, normalised (stop, length, tool_calls, content_filter or a lowercased provider reason); undefined when the target reports none. */
  finishReason?: string;
  /** The provider's guardrail signal for this reply (runner/guardrail-signal.ts); undefined when the target reported none. */
  guardrail?: GuardrailSignal;
  /** The tool calls of the reply (runner/tool-calls.ts): a list, maybe empty, from a target that reports calls; undefined from a text-only target. */
  toolCalls?: readonly ModelToolCall[];
  /** The tool definitions the call was made with: the case's `tools:`, else the target's. */
  tools?: readonly ToolSpec[];
  /** The trace spans recorded for this cell (assertions/spans.ts); undefined when none were collected, which leaves the span checks inconclusive. */
  spans?: readonly EvalSpan[];
  /** Token log probabilities of the reply; present only when the target returned them. */
  logprobs?: readonly number[];
  /** The target's reply before any `transform:` steps; `contextTransform` reads from it. Absent when no transform ran (the reply is then raw). */
  rawReply?: string;
  /** Wall-clock milliseconds the target took to reply; undefined when not measured. */
  latencyMs?: number;
  /** Embeds texts through the operator's own embeddings endpoint; present only when one is configured. */
  embed?: EmbedFn;
  /** Why there is no embedder, shown as the reason an embedding comparison is inconclusive. */
  noEmbedReason?: string;
  /** The fetch and environment for the opt-in external graders (webhook, moderation, classifier); absent unless the runner enables them. */
  external?: ExternalGraders;
  /** Why there are no external graders, shown as the reason such a check is inconclusive. */
  noExternalReason?: string;
  /** Runs `script` assertions; absent when scripts are not enabled, and the assertion is then inconclusive. */
  script?: (assertion: Extract<EvalAssertion, { type: "script" }>, reply: string, context: { prompt: string; vars: Record<string, string>; target: string; case: string }) => Promise<AssertionResult>;
  /** Reads a workspace folder (relative to the config) into a read-only snapshot for `agent-rubric`; throws WorkspaceError on a bad path. Absent: such checks are inconclusive. */
  workspace?: (path: string) => WorkspaceSnapshot;
  caseId?: string;
  targetName?: string;
  /** Why there is no judge, shown as the reason a rubric check is inconclusive. */
  noJudgeReason?: string;
  /** The images and audio sent to the target with the prompt (media variables), for `llm-rubric` with `media: true`. */
  media?: EvalMedia[];
  /** The conversation the target reported, oldest first, for the conversation checks; absent when it reports none. */
  turns?: readonly ConversationTurn[];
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
  const split = splitType(assertion.type);
  if (!split) return result(assertion.type, "inconclusive", "unknown assertion type");
  const done = (r: AssertionResult): AssertionResult => ({ ...r, ...(assertion.weight !== undefined && assertion.weight !== 1 ? { weight: assertion.weight } : {}), ...(assertion.metric ? { metric: assertion.metric } : {}) });
  if (assertion.transform?.length) {
    // This assertion's own steps run on the reply the case's assertions share; the other assertions never see the result.
    const changed = applyWrittenTransform(assertion.transform, reply);
    if (!changed.ok) return done(result(assertion.type, "inconclusive", `this check's transform: ${changed.error}`));
    reply = changed.text;
  }
  if (assertion.type !== "contains" && assertion.type !== "not-contains" && assertion.type !== "regex" && assertion.type !== "not-regex") {
    // Everything but the four original text checks: run the positive form, then flip pass and fail for `not-`.
    const outcome = split.base === "assert-set"
      ? setOutcome(await evaluateMembers((assertion as { assert: EvalAssertion[] }).assert, reply, context), (assertion as { threshold?: number }).threshold, combine, caseScore)
      : (await evaluateLocal(split.base, assertion, reply, context)) ?? evaluateAgentic(split.base, assertion, context) ?? (await evaluateExternal(split.base, assertion, reply, context)) ?? (await evaluateJudged(split.base, assertion, reply, context)) ?? (await evaluateOriginal({ ...assertion, type: split.base } as EvalAssertion, reply, context));
    const status = split.negated && outcome.status !== "inconclusive" ? (outcome.status === "pass" ? "fail" : "pass") : outcome.status;
    return done({ type: assertion.type, status, detail: split.negated ? `not: ${outcome.detail}` : outcome.detail, ...(outcome.score !== undefined ? { score: outcome.score } : {}) });
  }
  return done(await evaluateOriginal(assertion, reply, context));
}

/** The members of an `assert-set`, one after another (like the assertions of a case), so judge and script calls stay sequential. */
async function evaluateMembers(members: readonly EvalAssertion[], reply: string, context: AssertionContext): Promise<AssertionResult[]> {
  const results: AssertionResult[] = [];
  for (const member of members) results.push(await evaluateAssertion(member, reply, context));
  return results;
}

async function evaluateOriginal(assertion: EvalAssertion, reply: string, context: AssertionContext): Promise<AssertionResult> {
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
      // The rest of a longer reply was never read, so no match so far is not a verdict on the whole reply.
      if (!matched && reply.length > REGEX_INPUT_CAP) return result(assertion.type, "inconclusive", `no match in the first ${REGEX_INPUT_CAP} characters; the rest of the ${reply.length}-character reply was not checked`);
      const want = assertion.type === "regex";
      return result(assertion.type, matched === want ? "pass" : "fail", `${matched ? "matches" : "does not match"} /${oneLine(assertion.pattern)}/${assertion.flags ?? ""}`);
    }
    case "max-length":
      return result("max-length", reply.length <= assertion.value ? "pass" : "fail", `${reply.length} characters, limit ${assertion.value}`);
    case "max-cost": {
      if (context.costUsd === undefined || !Number.isFinite(context.costUsd)) return result("max-cost", "inconclusive", "the target reported no cost, so the limit could not be checked");
      return result("max-cost", context.costUsd <= assertion.value ? "pass" : "fail", `cost $${context.costUsd}, limit $${assertion.value}`);
    }
    case "script": {
      if (!context.script) return result("script", "inconclusive", "scripts are not enabled for this run (no sandbox is available here; pass --unsafe-no-isolation to run them without one)");
      try { return await context.script(assertion as Extract<EvalAssertion, { type: "script" }>, reply, { prompt: context.prompt, vars: { ...(context.vars ?? {}) }, target: context.targetName ?? "", case: context.caseId ?? "" }); }
      catch (error) { return result("script", "inconclusive", `the script check failed: ${oneLine(error instanceof Error ? error.message : String(error), 160)}`); }
    }
    case "select-best": case "max-score":
      return result(assertion.type, "inconclusive", "decided across all the replies of the case once they are in");
    default:
      return result(assertion.type, "inconclusive", "this assertion type is not evaluated here");
  }
}

// A negated check retains its positive score for diagnostics. Only its verdict earns credit.
const credit = (r: AssertionResult): number => r.status !== "pass" ? 0 : r.type.startsWith("not-") ? 1 : (r.score ?? 1);
/** The weight of one result: 1 unless the assertion set another. */
const weightOf = (r: AssertionResult): number => r.weight ?? 1;

/**
 * The status of a case from its assertions. Without a threshold, one fail is a fail, otherwise one inconclusive is inconclusive, and an
 * advisory assertion (weight 0) is reported but never decides. With a threshold (0 to 1) the case passes when the weighted share of
 * passing assertions (a scored check counts its score) reaches it; it fails when even counting every inconclusive one as a pass cannot
 * reach it, and is inconclusive otherwise.
 */
export function combine(results: readonly AssertionResult[], threshold?: number): AssertionStatus {
  const counted = results.filter(r => weightOf(r) > 0);
  if (!counted.length) return "inconclusive";
  if (threshold === undefined) {
    if (counted.some(r => r.status === "fail")) return "fail";
    return counted.some(r => r.status === "inconclusive") ? "inconclusive" : "pass";
  }
  const total = counted.reduce((sum, r) => sum + weightOf(r), 0);
  const best = counted.reduce((sum, r) => sum + weightOf(r) * (r.status === "inconclusive" ? 1 : credit(r)), 0) / total;
  if (best < threshold) return "fail";
  if (counted.some(r => r.status === "inconclusive")) return "inconclusive";
  return "pass";
}

/** The weighted score (0 to 1) of a case's conclusive assertions, or undefined when one is inconclusive or none counts. A passing scored check counts its score, a failing one 0. */
export function caseScore(results: readonly AssertionResult[]): number | undefined {
  const counted = results.filter(r => weightOf(r) > 0);
  if (!counted.length || counted.some(r => r.status === "inconclusive")) return undefined;
  const total = counted.reduce((sum, r) => sum + weightOf(r), 0);
  return counted.reduce((sum, r) => sum + weightOf(r) * credit(r), 0) / total;
}
