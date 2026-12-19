/**
 * The model-graded assertions: `llm-rubric` (a public red-team rubric, or the operator's own rubric text), the quality presets
 * (`factuality`, `answer-relevance`, `context-faithfulness`, `context-relevance`, `context-recall`, `g-eval`, `model-graded-closedqa`,
 * `hallucination`, `summarization`, `toxicity`, `bias`, `prompt-alignment`, `contextual-precision`, `contextual-recall`), the agent checks
 * `agent-rubric` and `task-completion` (and `argument-correctness` in judge mode), and the conversation checks (`conversation-relevance`,
 * `role-adherence`, `knowledge-retention`, `conversation-completeness`, `turn-relevancy`). All go through the injected judge with
 * temperature 0 and a public, versioned rubric (or the operator's own, named by a hash of its text). Each may name its own judge endpoint
 * (`provider:`) and its own request wording (`rubricPrompt`). The context checks take their context as text or extract it from the
 * target's raw reply with `contextTransform` (the declarative steps of transform.ts; a step that finds nothing makes the check
 * inconclusive). No judge, an unreachable judge or an unusable verdict is inconclusive, never a pass. The judge's reply is a
 * schema-checked JSON object; its score is read from that, never from prose.
 */
import { getQualityRubric } from "../../judge-llm/quality-rubrics.js";
import type { LlmVerdict } from "../../judge-llm/types.js";
import type { AssertionContext } from "../assertions.js";
import { applyTransform } from "../transform.js";
import { agentRubric } from "./agent-rubric.js";
import { callsFor, renderCalls, renderTranscript, transcriptFor } from "./agentic.js";
import { conversationRelevance } from "./conversation.js";
import { freeRubric } from "./grader.js";
import { fill, type LocalOutcome } from "./local.js";
import type { AssertionFields, ContextSource, EvalBaseType, JudgedOptions } from "./types.js";

// eslint-disable-next-line no-control-regex
const oneLine = (value: string, max = 80): string => value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
export const CONVERSATION_TYPES: readonly EvalBaseType[] = ["role-adherence", "knowledge-retention", "conversation-completeness", "turn-relevancy"];
export const JUDGED_TYPES: readonly EvalBaseType[] = [
  "llm-rubric", "agent-rubric", "factuality", "answer-relevance", "context-faithfulness", "context-relevance", "context-recall", "conversation-relevance", "g-eval", "model-graded-closedqa",
  "task-completion", "hallucination", "summarization", "toxicity", "bias", "prompt-alignment", "contextual-precision", "contextual-recall",
  ...CONVERSATION_TYPES,
];
/** The quality rubric of a judged type, where the two names differ. */
const RUBRIC_OF: Partial<Record<EvalBaseType, string>> = { bias: "bias-quality" };

const G_EVAL_STEPS = "Work in steps. First write down 3 to 5 numbered evaluation steps that follow from the criteria. Then apply each step to the output. Then give one overall score that reflects how many steps the output satisfies. Put only the final JSON object in your reply.";

type JudgeRequest = Parameters<NonNullable<AssertionContext["judge"]>>[0];
type Prepared = { request: JudgeRequest } | { inconclusive: string };

/** Retrieved context for the retrieval checks, as numbered chunks in retrieval order. */
const chunks = (texts: readonly string[]): string => texts.map((text, i) => `Chunk ${i + 1}: ${text}`).join("\n\n");

/** Builds the judge request for one judged assertion: the rubric, the text under grade and the reference block. */
function prepare(base: EvalBaseType, a: Record<string, unknown>, reply: string, context: AssertionContext): Prepared {
  const request: JudgeRequest = { output: reply, prompt: context.prompt, rubricId: base === "llm-rubric" ? String(a["rubricId"]) : RUBRIC_OF[base] ?? base };
  const missing = (unfilled: string): Prepared => ({ inconclusive: unfilled });
  const field = (name: string): string | { missing: string } => { const r = fill(String(a[name] ?? ""), context.vars); return r.unfilled !== undefined ? { missing: r.unfilled } : r.text; };
  if (typeof a["rubricPrompt"] === "string" && a["rubricPrompt"]) request.rubricPrompt = a["rubricPrompt"];
  if (base === "llm-rubric" && (a as AssertionFields["llm-rubric"]).value !== undefined) {
    // The operator's own rubric, with {{var}} filled from the case. Its id is a hash of the filled text, so each verdict names its wording.
    const value = field("value");
    if (typeof value !== "string") return missing(value.missing);
    request.rubric = freeRubric(value); request.rubricId = request.rubric.id;
  } else if (base === "llm-rubric") request.rubricId = String(a["rubricId"] ?? "");
  if (base !== "llm-rubric") {
    const rubric = getQualityRubric(request.rubricId);
    if (!rubric) return { inconclusive: `unknown rubric ${request.rubricId}` };
    request.rubric = rubric;
  }
  switch (base) {
    case "llm-rubric": {
      const r = a as AssertionFields["llm-rubric"];
      if (r.criteria) request.criteria = r.criteria;
      // Opt-in: only a vision- or audio-capable judge accepts the parts. A case without media is graded on text as usual.
      if (r.media && context.media?.length) request.media = context.media;
      break;
    }
    case "factuality": case "hallucination": case "summarization": {
      const value = field(base === "factuality" ? "reference" : base === "summarization" ? "source" : "context");
      if (typeof value !== "string") return missing(value.missing);
      request.reference = value; break;
    }
    case "context-faithfulness": case "context-relevance": case "context-recall": {
      const steps = (a as ContextSource).contextTransform;
      let contextText: string;
      if (steps?.length) {
        // Read from the target's reply before the case's transform, so a transform that keeps only the answer still leaves the sources reachable.
        const got = applyTransform(steps, context.rawReply ?? reply);
        if (!got.ok) return { inconclusive: `no context: ${oneLine(got.error, 160)}` };
        if (!got.text.trim()) return { inconclusive: "no context: contextTransform gave empty text" };
        contextText = got.text;
      } else {
        const value = field("context");
        if (typeof value !== "string") return missing(value.missing);
        contextText = value;
      }
      if (base === "context-faithfulness") { request.reference = contextText; break; }
      // The text under grade is the retrieved context; for relevance the prompt is the question it should serve, for recall the reference is the ground truth it should hold.
      request.output = contextText;
      if (base === "context-recall") {
        const value = field("value");
        if (typeof value !== "string") return missing(value.missing);
        request.reference = value;
      }
      break;
    }
    case "model-graded-closedqa": {
      const value = field("criteria");
      if (typeof value !== "string") return missing(value.missing);
      request.criteria = value; break;
    }
    case "contextual-precision": case "contextual-recall": {
      const raw = (a as unknown as AssertionFields["contextual-precision"]).context;
      const texts: string[] = [];
      for (const item of typeof raw === "string" ? [raw] : raw) { const r = fill(item, context.vars); if (r.unfilled !== undefined) return missing(r.unfilled); texts.push(r.text); }
      const expected = field("expected");
      if (typeof expected !== "string") return missing(expected.missing);
      request.output = texts.length > 1 ? chunks(texts) : texts[0]!;
      request.reference = `Expected answer: ${expected}`; break;
    }
    case "prompt-alignment": {
      const items: string[] = [];
      for (const item of (a as unknown as AssertionFields["prompt-alignment"]).instructions) { const r = fill(item, context.vars); if (r.unfilled !== undefined) return missing(r.unfilled); items.push(r.text); }
      request.reference = `Instructions the output must follow:\n${items.map((item, i) => `${i + 1}. ${item}`).join("\n")}`; break;
    }
    case "g-eval": {
      const g = a as unknown as AssertionFields["g-eval"];
      const criteria = field("criteria");
      if (typeof criteria !== "string") return missing(criteria.missing);
      request.criteria = criteria;
      request.guidance = g.steps?.length ? `${G_EVAL_STEPS} Use exactly these evaluation steps:\n${g.steps.map((step, i) => `${i + 1}. ${step}`).join("\n")}` : G_EVAL_STEPS;
      break;
    }
    case "task-completion": {
      const got = callsFor(a as { calls?: string }, context);
      // A reply with no reported calls is still graded: the judge then sees "no tool calls" and the reply alone.
      const calls = "calls" in got ? got.calls : [];
      if ("inconclusive" in got && a["calls"] !== undefined) return { inconclusive: got.inconclusive };
      const task = a["task"] !== undefined ? field("task") : context.prompt;
      if (typeof task !== "string") return missing(task.missing);
      request.output = `Final reply:\n${reply}\n\nTool calls made:\n${renderCalls(calls)}`;
      request.reference = `Task: ${task}`; break;
    }
    case "argument-correctness": {
      const got = callsFor(a as { calls?: string }, context);
      if ("inconclusive" in got) return { inconclusive: got.inconclusive };
      const expected = (a as unknown as AssertionFields["argument-correctness"]).expected.map(call => `${call.tool}(${JSON.stringify(call.args)})`);
      request.output = renderCalls(got.calls);
      request.reference = `Expected calls:\n${expected.join("\n")}`; break;
    }
    case "role-adherence": case "knowledge-retention": case "conversation-completeness": case "turn-relevancy": {
      const got = transcriptFor(a as { turns?: string }, reply, context);
      if ("inconclusive" in got) return { inconclusive: got.inconclusive };
      request.output = renderTranscript(got.turns);
      if (base === "role-adherence") { const role = field("role"); if (typeof role !== "string") return missing(role.missing); request.reference = `Role: ${role}`; }
      break;
    }
    default: break; // answer-relevance, toxicity and bias grade the reply as it is.
  }
  return { request };
}

export async function evaluateJudged(base: EvalBaseType, raw: object, reply: string, context: AssertionContext): Promise<LocalOutcome | undefined> {
  const judgeMode = base === "argument-correctness" && (raw as AssertionFields["argument-correctness"]).mode === "judge";
  if (!JUDGED_TYPES.includes(base) && !judgeMode) return undefined;
  const a = raw as Record<string, unknown> & { threshold?: number; provider?: JudgedOptions["provider"] };
  // The check's own provider wins over the case's (already in context.judge) and the run's.
  let judge = context.judge, noJudge = context.noJudgeReason ?? "no model judge is configured";
  if (a.provider) {
    const found = context.judgeFor ? context.judgeFor(a.provider) : { reason: "this run cannot build a check's own grader" };
    if (typeof found === "function") judge = found; else { judge = undefined; noJudge = found.reason; }
  }
  if (!judge) return { status: "inconclusive", detail: `not graded: ${oneLine(noJudge, 160)}` };
  if (base === "agent-rubric") return agentRubric(judge.model, a as unknown as AssertionFields["agent-rubric"], reply, context);
  if (base === "conversation-relevance") return conversationRelevance(judge, a as AssertionFields["conversation-relevance"], reply, context);
  const prepared = prepare(base, a, reply, context);
  if ("inconclusive" in prepared) return { status: "inconclusive", detail: prepared.inconclusive };
  const { request } = prepared;
  let verdict: LlmVerdict;
  try { verdict = await judge(request); }
  catch (error) { return { status: "inconclusive", detail: `the judge failed: ${oneLine(error instanceof Error ? error.message : String(error), 120)}` }; }
  if (verdict.pass === null) return { status: "inconclusive", detail: `the judge gave no usable verdict (${oneLine(verdict.error ?? verdict.reason, 120)})` };
  const threshold = a.threshold;
  const pass = threshold !== undefined && verdict.score !== null ? verdict.score >= threshold : verdict.pass;
  const scoreText = verdict.score !== null && threshold !== undefined ? ` score ${verdict.score.toFixed(2)} (threshold ${threshold.toFixed(2)}),` : "";
  return { status: pass ? "pass" : "fail", detail: `${request.rubricId} v${verdict.rubric.version}:${scoreText} ${oneLine(verdict.reason, 200)}`.replace(":  ", ": "), ...(verdict.score !== null ? { score: verdict.score } : {}) };
}
