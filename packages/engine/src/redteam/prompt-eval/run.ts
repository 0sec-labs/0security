/**
 * Runs a prompt eval: every prompt x case x target cell sends the rendered prompt through an injected `send`, then checks the reply
 * against the case's assertions. Nothing here touches the network or the disk; the CLI supplies senders and a judge. A target that
 * does not reply, a variable with no value, and a model-graded check with no judge are inconclusive, never a pass.
 */
import { applyTransform, type TransformStep } from "./transform.js";
import { applySelectBest, type EvalSelector } from "./assertions/select-best.js";
import type { EmbedFn } from "./assertions/embeddings.js";
import type { ConversationTurn, RecordedCall } from "./assertions/agentic.js";
import { caseScore, combine, evaluateAssertion, type AssertionContext, type AssertionResult, type AssertionStatus, type EvalJudge } from "./assertions.js";
import type { FinishReason, TokenLogprob } from "./assertions/types.js";
import { renderTemplate, type EvalsConfig } from "./schema.js";
import { llmJudge, type LlmJudgeOptions } from "../judge-llm/judge.js";
import type { JudgeModel } from "../judge-llm/types.js";
import { cacheKey, type EvalResponseCache } from "../runner/cache.js";
import { Limiter, LimiterStopped, type LimiterDeps, type LimiterOptions } from "../runner/limiter.js";
import { RETRY_OFF, withRetry, type RetryPolicy } from "../runner/retry.js";
import { costFor, type PricingTable, type TokenUsage } from "../runner/usage.js";

export type EvalSendResult =
  /** `usage` and `model` (the model that answered) price the reply when the target reports no `costUsd` itself. */
  /** `toolCalls` and `turns`, when the target reports them, feed the agent and conversation checks. */
  | { ok: true; reply: string; costUsd?: number; usage?: TokenUsage; model?: string; toolCalls?: RecordedCall[]; turns?: ConversationTurn[]; finishReason?: FinishReason; logprobs?: TokenLogprob[] }
  /** `transient` marks a failure worth retrying (429, 5xx, a network error before any answer); `retryAfterMs` is the server's Retry-After. */
  | { ok: false; error: string; transient?: boolean; retryAfterMs?: number };
export interface EvalTargetRun {
  name: string; kind: string; send(prompt: string, context?: { vars: Record<string, string>; case: string; prompt: string; logprobs?: boolean }): Promise<EvalSendResult>;
  /** Names what the reply depends on (kind, model, a hash of the URL) with no secret in it. A target without one is never cached. */
  cacheIdentity?: string;
  /** Declarative steps applied to the reply before the assertions (see transform.ts); the case's own steps run after these. */
  transform?: TransformStep[];
}

export interface EvalCell {
  prompt: string;
  /** The prompt-folder reference the prompt came from (`name`, `name@version` or `name:label`); absent for an inline template. */
  promptRef?: string;
  /** The full version hash of that prompt; absent for an inline template. */
  promptVersion?: string;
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
  /** Retries made after the first attempt (429, 5xx or network errors); absent when there were none. */
  retries?: number;
  /** True when `reply` is the transformed text the assertions saw, not the target's raw reply. */
  transformed?: true;
  /** True when the reply came from the response cache instead of the target. */
  cached?: true;
  /** What the reply cost in US dollars, reported or priced from its tokens; 0 for a cache hit. */
  costUsd?: number;
  /** Tokens the target reported for the reply. */
  usage?: TokenUsage;
  /** The finish reason the target reported for the reply. */
  finishReason?: FinishReason;
  /** Per-token logprobs the target reported for the reply. */
  logprobs?: TokenLogprob[];
}

export interface RunEvalOptions {
  evals: EvalsConfig;
  /** Runs only the cells this returns true for (a filtered re-run); every cell when absent. */
  include?: (cell: { prompt: string; case: string; target: string }) => boolean;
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
  /** Called once per cell, always in matrix order whatever the concurrency. */
  onCell?: (cell: EvalCell) => void;
  /** Cells in flight at once. Default 1: strictly one after the other. Results come out in matrix order either way. */
  concurrency?: number;
  /** Applied separately to each target. */
  rateLimit?: LimiterOptions;
  retry?: RetryPolicy;
  /** Opt-in response cache; only successful replies of targets with a cacheIdentity are stored. */
  cache?: EvalResponseCache;
  /** Time, sleeping and randomness, injected by tests. */
  clock?: LimiterDeps & { random?: () => number };
  /** Prices (US dollars per million tokens) over the built-in table, for replies that report tokens but no cost. */
  pricing?: PricingTable;
}

export const EVAL_TEXT_CLIP = 2000;
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "");

/** Builds the judge function from the existing LLM judge and a model. */
export function judgeFromModel(model: JudgeModel, options: Pick<LlmJudgeOptions, "cache" | "samples"> = {}): EvalJudge {
  return input => llmJudge({ output: input.output, prompt: input.prompt, ...(input.reference ? { reference: input.reference } : {}) }, {
    model, ...(options.cache ? { cache: options.cache } : {}), ...(options.samples !== undefined ? { samples: options.samples } : {}), ...(input.rubric ? { rubric: input.rubric } : {}),
    config: { rubricId: input.rubricId, ...(input.criteria ? { criteria: input.criteria } : {}), ...(input.guidance ? { graderGuidance: input.guidance } : {}) },
  } satisfies LlmJudgeOptions);
}

export async function runEvals(options: RunEvalOptions): Promise<{ cells: EvalCell[]; stopped: boolean }> {
  const clean = options.clean ?? ((text: string) => text);
  const clip = (text: string): { text: string; truncated: boolean } => {
    const cleaned = stripControl(clean(text)).trim();
    return cleaned.length > EVAL_TEXT_CLIP ? { text: `${cleaned.slice(0, EVAL_TEXT_CLIP)}...`, truncated: true } : { text: cleaned, truncated: false };
  };
  const retry = options.retry ?? RETRY_OFF;
  const limiters = new Map<string, Limiter>(options.targets.map(target => [target.name, new Limiter(options.rateLimit ?? {}, options.clock ?? {})]));
  const tasks: { target: EvalTargetRun; evalCase: EvalsConfig["cases"][number]; prompt: EvalsConfig["prompts"][number] }[] = [];
  for (const target of options.targets) for (const evalCase of options.evals.cases) for (const prompt of options.evals.prompts) if (!options.include || options.include({ prompt: prompt.id, case: evalCase.id, target: target.name })) tasks.push({ target, evalCase, prompt });

  /** Sends one cell: cache, then rate limit, then retries. Returns undefined when the run was stopped before the request went out. */
  const obtain = async (target: EvalTargetRun, rendered: string, vars: Readonly<Record<string, string>>, context: { vars: Record<string, string>; case: string; prompt: string; logprobs?: boolean }): Promise<{ sent: EvalSendResult; retries: number; cached: boolean; latencyMs?: number } | undefined> => {
    const key = options.cache && target.cacheIdentity ? cacheKey({ identity: target.cacheIdentity, prompt: rendered, vars }) : undefined;
    if (key) { const hit = options.cache!.get(key); if (hit) return { sent: { ok: true, reply: hit.reply, costUsd: 0 }, retries: 0, cached: true }; }
    const limiter = limiters.get(target.name)!;
    // The latency of the attempt that gave the answer: waiting for a rate-limit slot or a retry pause is not the target's time.
    let latencyMs: number | undefined;
    try {
      const outcome = await withRetry(
        () => limiter.run(async () => { const started = performance.now(); const result = await send(target, rendered, context); latencyMs = Math.round(performance.now() - started); return result; }, options.stopping),
        result => (!result.ok && result.transient ? { retry: true, ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}) } : { retry: false }),
        retry, { ...(options.clock?.sleep ? { sleep: options.clock.sleep } : {}), ...(options.clock?.random ? { random: options.clock.random } : {}), ...(options.stopping ? { stopping: options.stopping } : {}) },
      );
      if (key && outcome.result.ok) options.cache!.set(key, { reply: outcome.result.reply });
      return { sent: outcome.result, retries: outcome.retries, cached: false, ...(latencyMs !== undefined ? { latencyMs } : {}) };
    } catch (error) { if (error instanceof LimiterStopped) return undefined; throw error; }
  };

  const runTask = async ({ target, evalCase, prompt }: (typeof tasks)[number]): Promise<EvalCell | undefined> => {
    const rendered = renderTemplate(prompt.template, evalCase.vars);
    const base = { prompt: prompt.id, case: evalCase.id, target: target.name, ...(prompt.ref && prompt.version ? { promptRef: prompt.ref, promptVersion: prompt.version } : {}) };
    const began = Date.now();
    const cell = await runCell(target, evalCase, prompt, rendered, base);
    if (cell) cell.durationMs = Date.now() - began;
    return cell;
  };
  const runCell = async (target: EvalTargetRun, evalCase: EvalsConfig["cases"][number], prompt: EvalsConfig["prompts"][number], rendered: ReturnType<typeof renderTemplate>, base: { prompt: string; case: string; target: string; promptRef?: string; promptVersion?: string }): Promise<EvalCell | undefined> => {
    if (rendered.missing.length) return { ...base, status: "inconclusive", input: clip(prompt.template).text, assertions: [], note: `no value for {{${rendered.missing.join("}}, {{")}}}${evalCase.dataset ? " (dataset rows are not loaded by this command)" : ""}` };
    const needsLogprobs = evalCase.assert.some(a => a.type === "perplexity" || a.type === "perplexity-score" || a.type === "not-perplexity" || a.type === "not-perplexity-score");
    const got = await obtain(target, rendered.text, evalCase.vars, { vars: evalCase.vars, case: evalCase.id, prompt: prompt.id, ...(needsLogprobs ? { logprobs: true } : {}) });
    if (!got) return undefined;
    const { sent: got0, retries, cached, latencyMs } = got;
    // A reply that reports tokens but no cost is priced here, so `max-cost` and the totals see it.
    const priced = got0.ok && got0.costUsd === undefined ? costFor(got0.usage, got0.model, options.pricing) : undefined;
    const sent: EvalSendResult = priced !== undefined && got0.ok ? { ...got0, costUsd: priced } : got0;
    const input = clip(rendered.text).text;
    const extra = { ...(retries ? { retries } : {}), ...(cached ? { cached: true as const } : {}) };
    if (!sent.ok) return { ...base, status: "inconclusive", input, assertions: [], ...extra, note: `the target gave no reply (${clip(sent.error).text.slice(0, 200)})${retries ? ` after ${retries} ${retries === 1 ? "retry" : "retries"}` : ""}` };
    // The target's transform runs first, then the case's. A step that cannot do its job leaves the cell inconclusive, never a pass on the untouched text.
    const steps = [...(target.transform ?? []), ...(evalCase.transform ?? [])];
    let replyText = sent.reply;
    if (steps.length) {
      const changed = applyTransform(steps, sent.reply);
      if (!changed.ok) return { ...base, status: "inconclusive", input, reply: clip(sent.reply).text, assertions: [], ...(latencyMs !== undefined ? { latencyMs } : {}), ...extra, note: changed.error };
      replyText = changed.text;
    }
    const assertions: AssertionResult[] = [];
    for (const assertion of evalCase.assert) assertions.push(await evaluateAssertion(assertion, replyText, { prompt: rendered.text, vars: evalCase.vars, caseId: evalCase.id, targetName: target.name, ...(sent.toolCalls ? { toolCalls: sent.toolCalls } : {}), ...(sent.turns ? { turns: sent.turns } : {}), ...(latencyMs !== undefined ? { latencyMs } : {}), ...(options.script ? { script: options.script } : {}), ...(options.embed ? { embed: options.embed } : {}), ...(options.noEmbedReason ? { noEmbedReason: options.noEmbedReason } : {}), ...(sent.costUsd !== undefined ? { costUsd: sent.costUsd } : {}), ...(options.judge ? { judge: options.judge } : {}), ...(options.noJudgeReason ? { noJudgeReason: options.noJudgeReason } : {}), ...(sent.finishReason !== undefined ? { finishReason: sent.finishReason } : {}), ...(sent.logprobs ? { logprobs: sent.logprobs } : {}) }));
    const reply = clip(replyText);
    // A judge reason can quote the reply, so it goes through the same cleaning as the reply itself.
    for (const a of assertions) a.detail = clip(a.detail).text;
    const score = evalCase.threshold !== undefined ? caseScore(assertions) : undefined;
    return { ...base, status: combine(assertions, evalCase.threshold), input, reply: reply.text, ...(reply.truncated ? { replyTruncated: true } : {}), ...(steps.length ? { transformed: true as const } : {}), assertions, ...(latencyMs !== undefined ? { latencyMs } : {}), ...(score !== undefined ? { score } : {}), ...extra, ...(sent.costUsd !== undefined ? { costUsd: sent.costUsd } : {}), ...(sent.usage ? { usage: sent.usage } : {}), ...(sent.finishReason !== undefined ? { finishReason: sent.finishReason } : {}), ...(sent.logprobs ? { logprobs: sent.logprobs } : {}) };
  };

  // Workers take tasks in matrix order; results are stored by index and handed to onCell in that order, so concurrency never reorders output.
  const results: (EvalCell | undefined)[] = new Array(tasks.length).fill(undefined);
  let nextTask = 0; let emitted = 0; let halted = false;
  const flush = (): void => { while (emitted < tasks.length && results[emitted]) { const cell = results[emitted++]!; options.onCell?.(cell); } };
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextTask;
      if (index >= tasks.length) return;
      if (halted || options.stopping?.()) { halted = true; return; }
      nextTask++;
      const cell = await runTask(tasks[index]!);
      if (!cell) { halted = true; return; }
      results[index] = cell;
      flush();
    }
  };
  const width = Math.max(1, Math.min(Math.floor(options.concurrency ?? 1) || 1, tasks.length || 1));
  await Promise.all(Array.from({ length: width }, () => worker()));
  const cells = results.filter((cell): cell is EvalCell => cell !== undefined);
  for (let i = emitted; i < results.length; i++) if (results[i]) options.onCell?.(results[i]!);
  if (!halted) await applySelectBest(cells, options.evals, options.select, options.noJudgeReason, text => clip(text).text);
  return { cells, stopped: halted };
}

async function send(target: EvalTargetRun, prompt: string, context: { vars: Record<string, string>; case: string; prompt: string; logprobs?: boolean }): Promise<EvalSendResult> {
  try { return await target.send(prompt, context); } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}
