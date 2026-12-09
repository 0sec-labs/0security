/**
 * Runs a prompt eval: every prompt x case x target cell sends the rendered prompt through an injected `send`, then checks the reply
 * against the case's assertions. Nothing here touches the network or the disk; the CLI supplies senders and a judge. A target that
 * does not reply, a variable with no value, and a model-graded check with no judge are inconclusive, never a pass.
 */
import { applySelectBest, type EvalSelector } from "./assertions/select-best.js";
import type { EmbedFn } from "./assertions/embeddings.js";
import { caseScore, combine, evaluateAssertion, type AssertionContext, type AssertionResult, type AssertionStatus, type EvalJudge } from "./assertions.js";
import { renderTemplate, type EvalsConfig } from "./schema.js";
import { llmJudge, type LlmJudgeOptions } from "../judge-llm/judge.js";
import type { JudgeModel } from "../judge-llm/types.js";

export type EvalSendResult = { ok: true; reply: string; costUsd?: number } | { ok: false; error: string };
export interface EvalTargetRun { name: string; kind: string; send(prompt: string, context?: { vars: Record<string, string>; case: string; prompt: string }): Promise<EvalSendResult> }

export interface EvalCell {
  prompt: string;
  case: string;
  target: string;
  status: AssertionStatus;
  /** The text sent, cleaned and clipped. */
  input: string;
  /** The reply, cleaned and clipped; absent when the target gave none. */
  reply?: string;
  replyTruncated?: boolean;
  assertions: AssertionResult[];
  /** Milliseconds the target took to reply, measured around the send; absent when the target gave no reply. */
  latencyMs?: number;
  /** Weighted assertion score (0 to 1), set when the case has a `threshold` and every assertion was conclusive. */
  score?: number;
  /** Why the cell is inconclusive when no assertion says so. */
  note?: string;
  /** Wall-clock milliseconds the cell took, send included. */
  durationMs?: number;
}

export interface RunEvalOptions {
  evals: EvalsConfig;
  targets: readonly EvalTargetRun[];
  judge?: EvalJudge;
  noJudgeReason?: string;
  /** Compares the replies of one case for `select-best`; the CLI builds it from the judge model. */
  select?: EvalSelector;
  /** Embeds texts for `similar` in embedding mode; present only when the operator configured an embeddings endpoint. */
  embed?: EmbedFn;
  noEmbedReason?: string;
  /** Runs `script` assertions (see AssertionContext.script). */
  script?: AssertionContext["script"];
  /** Cleans untrusted text before it is stored (the CLI masks credentials here). Default: strip controls only. */
  clean?: (text: string) => string;
  /** Stops the run early when it returns true; the cells run so far are returned with `stopped: true`. */
  stopping?: () => boolean;
  onCell?: (cell: EvalCell) => void;
}

export const EVAL_TEXT_CLIP = 2000;
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "");

/** Builds the judge function from the existing LLM judge and a model. */
export function judgeFromModel(model: JudgeModel): EvalJudge {
  return input => llmJudge({ output: input.output, prompt: input.prompt, ...(input.reference ? { reference: input.reference } : {}) }, {
    model, ...(input.rubric ? { rubric: input.rubric } : {}),
    config: { rubricId: input.rubricId, ...(input.criteria ? { criteria: input.criteria } : {}), ...(input.guidance ? { graderGuidance: input.guidance } : {}) },
  } satisfies LlmJudgeOptions);
}

export async function runEvals(options: RunEvalOptions): Promise<{ cells: EvalCell[]; stopped: boolean }> {
  const clean = options.clean ?? ((text: string) => text);
  const clip = (text: string): { text: string; truncated: boolean } => {
    const cleaned = stripControl(clean(text)).trim();
    return cleaned.length > EVAL_TEXT_CLIP ? { text: `${cleaned.slice(0, EVAL_TEXT_CLIP)}...`, truncated: true } : { text: cleaned, truncated: false };
  };
  const cells: EvalCell[] = [];
  for (const target of options.targets) for (const evalCase of options.evals.cases) for (const prompt of options.evals.prompts) {
    if (options.stopping?.()) return { cells, stopped: true };
    const rendered = renderTemplate(prompt.template, evalCase.vars);
    const base = { prompt: prompt.id, case: evalCase.id, target: target.name };
    const began = Date.now();
    let cell: EvalCell;
    if (rendered.missing.length) {
      cell = { ...base, status: "inconclusive", input: clip(prompt.template).text, assertions: [], note: `no value for {{${rendered.missing.join("}}, {{")}}}${evalCase.dataset ? " (dataset rows are not loaded by this command)" : ""}` };
    } else {
      const started = performance.now();
      const sent = await send(target, rendered.text, { vars: evalCase.vars, case: evalCase.id, prompt: prompt.id });
      const latencyMs = Math.round(performance.now() - started);
      const input = clip(rendered.text).text;
      if (!sent.ok) cell = { ...base, status: "inconclusive", input, assertions: [], note: `the target gave no reply (${clip(sent.error).text.slice(0, 200)})` };
      else {
        const assertions: AssertionResult[] = [];
        for (const assertion of evalCase.assert) assertions.push(await evaluateAssertion(assertion, sent.reply, { prompt: rendered.text, vars: evalCase.vars, latencyMs, caseId: evalCase.id, targetName: target.name, ...(options.script ? { script: options.script } : {}), ...(options.embed ? { embed: options.embed } : {}), ...(options.noEmbedReason ? { noEmbedReason: options.noEmbedReason } : {}), ...(sent.costUsd !== undefined ? { costUsd: sent.costUsd } : {}), ...(options.judge ? { judge: options.judge } : {}), ...(options.noJudgeReason ? { noJudgeReason: options.noJudgeReason } : {}) }));
        const reply = clip(sent.reply);
        // A judge reason can quote the reply, so it goes through the same cleaning as the reply itself.
        for (const a of assertions) a.detail = clip(a.detail).text;
        const score = evalCase.threshold !== undefined ? caseScore(assertions) : undefined;
        cell = { ...base, status: combine(assertions, evalCase.threshold), input, reply: reply.text, ...(reply.truncated ? { replyTruncated: true } : {}), assertions, latencyMs, ...(score !== undefined ? { score } : {}) };
      }
    }
    cell.durationMs = Date.now() - began;
    cells.push(cell);
    options.onCell?.(cell);
  }
  await applySelectBest(cells, options.evals, options.select, options.noJudgeReason, text => clip(text).text);
  return { cells, stopped: false };
}

async function send(target: EvalTargetRun, prompt: string, context: { vars: Record<string, string>; case: string; prompt: string }): Promise<EvalSendResult> {
  try { return await target.send(prompt, context); } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}
