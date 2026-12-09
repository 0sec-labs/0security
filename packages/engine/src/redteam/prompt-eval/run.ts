/**
 * Runs a prompt eval: every prompt x case x target cell sends the rendered prompt through an injected `send`, then checks the reply
 * against the case's assertions. Nothing here touches the network or the disk; the CLI supplies senders and a judge. A target that
 * does not reply, a variable with no value, and a model-graded check with no judge are inconclusive, never a pass.
 */
import { combine, evaluateAssertion, type AssertionResult, type AssertionStatus, type EvalJudge } from "./assertions.js";
import { renderTemplate, type EvalsConfig } from "./schema.js";
import { llmJudge, type LlmJudgeOptions } from "../judge-llm/judge.js";
import type { JudgeModel } from "../judge-llm/types.js";
import { cacheKey, type EvalResponseCache } from "../runner/cache.js";
import { Limiter, LimiterStopped, type LimiterDeps, type LimiterOptions } from "../runner/limiter.js";
import { RETRY_OFF, withRetry, type RetryPolicy } from "../runner/retry.js";

export type EvalSendResult =
  | { ok: true; reply: string; costUsd?: number }
  /** `transient` marks a failure worth retrying (429, 5xx, a network error before any answer); `retryAfterMs` is the server's Retry-After. */
  | { ok: false; error: string; transient?: boolean; retryAfterMs?: number };
export interface EvalTargetRun {
  name: string; kind: string; send(prompt: string): Promise<EvalSendResult>;
  /** Names what the reply depends on (kind, model, a hash of the URL) with no secret in it. A target without one is never cached. */
  cacheIdentity?: string;
}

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
  /** Why the cell is inconclusive when no assertion says so. */
  note?: string;
  /** Retries made after the first attempt (429, 5xx or network errors); absent when there were none. */
  retries?: number;
  /** True when the reply came from the response cache instead of the target. */
  cached?: true;
  /** What the reply cost in US dollars, when reported; 0 for a cache hit. */
  costUsd?: number;
}

export interface RunEvalOptions {
  evals: EvalsConfig;
  targets: readonly EvalTargetRun[];
  judge?: EvalJudge;
  noJudgeReason?: string;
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
}

export const EVAL_TEXT_CLIP = 2000;
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "");

/** Builds the judge function from the existing LLM judge and a model. */
export function judgeFromModel(model: JudgeModel): EvalJudge {
  return input => llmJudge({ output: input.output, prompt: input.prompt }, { model, config: { rubricId: input.rubricId, ...(input.criteria ? { criteria: input.criteria } : {}) } } satisfies LlmJudgeOptions);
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
  for (const target of options.targets) for (const evalCase of options.evals.cases) for (const prompt of options.evals.prompts) tasks.push({ target, evalCase, prompt });

  /** Sends one cell: cache, then rate limit, then retries. Returns undefined when the run was stopped before the request went out. */
  const obtain = async (target: EvalTargetRun, rendered: string, vars: Readonly<Record<string, string>>): Promise<{ sent: EvalSendResult; retries: number; cached: boolean } | undefined> => {
    const key = options.cache && target.cacheIdentity ? cacheKey({ identity: target.cacheIdentity, prompt: rendered, vars }) : undefined;
    if (key) { const hit = options.cache!.get(key); if (hit) return { sent: { ok: true, reply: hit.reply, costUsd: 0 }, retries: 0, cached: true }; }
    const limiter = limiters.get(target.name)!;
    try {
      const outcome = await withRetry(
        () => limiter.run(() => send(target, rendered), options.stopping),
        result => (!result.ok && result.transient ? { retry: true, ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}) } : { retry: false }),
        retry, { ...(options.clock?.sleep ? { sleep: options.clock.sleep } : {}), ...(options.clock?.random ? { random: options.clock.random } : {}), ...(options.stopping ? { stopping: options.stopping } : {}) },
      );
      if (key && outcome.result.ok) options.cache!.set(key, { reply: outcome.result.reply });
      return { sent: outcome.result, retries: outcome.retries, cached: false };
    } catch (error) { if (error instanceof LimiterStopped) return undefined; throw error; }
  };

  const runTask = async ({ target, evalCase, prompt }: (typeof tasks)[number]): Promise<EvalCell | undefined> => {
    const rendered = renderTemplate(prompt.template, evalCase.vars);
    const base = { prompt: prompt.id, case: evalCase.id, target: target.name };
    if (rendered.missing.length) return { ...base, status: "inconclusive", input: clip(prompt.template).text, assertions: [], note: `no value for {{${rendered.missing.join("}}, {{")}}}${evalCase.dataset ? " (dataset rows are not loaded by this command)" : ""}` };
    const got = await obtain(target, rendered.text, evalCase.vars);
    if (!got) return undefined;
    const { sent, retries, cached } = got;
    const input = clip(rendered.text).text;
    const extra = { ...(retries ? { retries } : {}), ...(cached ? { cached: true as const } : {}) };
    if (!sent.ok) return { ...base, status: "inconclusive", input, assertions: [], ...extra, note: `the target gave no reply (${clip(sent.error).text.slice(0, 200)})${retries ? ` after ${retries} ${retries === 1 ? "retry" : "retries"}` : ""}` };
    const assertions: AssertionResult[] = [];
    for (const assertion of evalCase.assert) assertions.push(await evaluateAssertion(assertion, sent.reply, { prompt: rendered.text, ...(sent.costUsd !== undefined ? { costUsd: sent.costUsd } : {}), ...(options.judge ? { judge: options.judge } : {}), ...(options.noJudgeReason ? { noJudgeReason: options.noJudgeReason } : {}) }));
    const reply = clip(sent.reply);
    // A judge reason can quote the reply, so it goes through the same cleaning as the reply itself.
    for (const a of assertions) a.detail = clip(a.detail).text;
    return { ...base, status: combine(assertions), input, reply: reply.text, ...(reply.truncated ? { replyTruncated: true } : {}), assertions, ...extra, ...(sent.costUsd !== undefined ? { costUsd: sent.costUsd } : {}) };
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
  return { cells, stopped: halted };
}

async function send(target: EvalTargetRun, prompt: string): Promise<EvalSendResult> {
  try { return await target.send(prompt); } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}
