/**
 * Runs a prompt eval: every prompt x case x target cell sends the rendered prompt through an injected `send`, then checks the reply
 * against the case's assertions. Nothing here touches the network or the disk; the CLI supplies senders and a judge. A target that
 * does not reply, a variable with no value, and a model-graded check with no judge are inconclusive, never a pass.
 *
 * A case with `turns` holds one conversation per cell: the rendered prompt, then each turn, through the target's `converse` (the same
 * conversation transport the multi-turn attacks use); the assertions grade the last reply. `storeOutputAs` keeps a reply under a name
 * for later turns of the case, or (on the case) for later cases against the same target and prompt; such a run goes one cell at a time.
 *
 * A sender may report the provider's guardrail signal (see runner/guardrail-signal.ts). A call that failed because a guardrail blocked
 * the prompt is still graded, with an empty reply, so `not-guardrails` can pass on it; any other failed call is inconclusive.
 *
 * Tools: a case's `tools:` (else the target's) go to the sender with each single-turn prompt, and a sender that can read the model's
 * tool calls returns them (an empty list for a reply with none). The tool-call checks grade them; a text-only target returns none and
 * those checks are inconclusive. The calls are stored on the cell and in the response cache.
 *
 * A prompt may be a chat-format list of messages, or a script that builds the text; a case's `transformVars` reshape its variables
 * first, and media variables (images, audio) travel with the message that shows them. With `repeat` above 1 each cell is sent that
 * many times and passes only when every attempt passed.
 */
import { applyTransform, type TransformStep } from "./transform.js";
import { applyMaxScore } from "./assertions/max-score.js";
import { applySelectBest, type EvalSelector } from "./assertions/select-best.js";
import { CROSS_CELL_TYPES, splitType } from "./assertions/types.js";
import type { EmbedFn } from "./assertions/embeddings.js";
import type { GraderProvider } from "./assertions/grader.js";
import { caseScore, combine, evaluateAssertion, type AssertionContext, type AssertionResult, type AssertionStatus, type EvalJudge, type EvalJudgeFor } from "./assertions.js";
import { deriveVars } from "./derived-vars.js";
import { EVAL_LIMITS, renderTemplate, usesOutputChaining, type EvalsConfig } from "./schema.js";
import { flattenMessages, renderMessages, wrapLastUser, type EvalMessage } from "./messages.js";
import { foldAttempts, type EvalAttempt, type EvalRepeatSummary } from "./repeat.js";
import { mediaStandIn, splitMediaVars, type EvalMedia, type EvalMediaKind } from "./media.js";
import type { ScriptSpec } from "../script-worker/spec.js";
import type { ConversationTurn } from "./assertions/agentic.js";
import { llmJudge, type LlmJudgeOptions } from "../judge-llm/judge.js";
import type { JudgeModel } from "../judge-llm/types.js";
import { cacheKey, type EvalResponseCache } from "../runner/cache.js";
import { Limiter, LimiterStopped, type LimiterDeps, type LimiterOptions } from "../runner/limiter.js";
import type { RateLimitSignal } from "../runner/rate-limit-headers.js";
import { RETRY_OFF, withRetry, type RetryPolicy } from "../runner/retry.js";
import { addUsage, costFor, type PricingTable, type TokenUsage } from "../runner/usage.js";
import { normaliseFinishReason } from "../runner/finish.js";
import { guardrailFromError, type GuardrailSignal } from "../runner/guardrail-signal.js";
import type { ModelToolCall, ToolSpec } from "../runner/tool-calls.js";
import type { EvalSpan } from "./assertions/spans.js";

export type EvalSendResult =
  /** `usage` and `model` (the model that answered) price the reply when the target reports no `costUsd` itself. */
  /** `rateLimit` (either kind) is what the endpoint's rate-limit headers said; the per-target limiter adapts its concurrency to it. */
  /** `finishReason` is why the model stopped (normalised, see runner/finish.ts); `logprobs` the token log probabilities, when the target returned them. */
  /** `guardrail` is the provider's guardrail signal in the answer (runner/guardrail-signal.ts), when it carried one. */
  /** `toolCalls` are the calls the model made (runner/tool-calls.ts): a list, empty for none, from a sender that reads them; absent from a text-only one. */
  | { ok: true; reply: string; gateway?: EvalCell["gateway"]; costUsd?: number; usage?: TokenUsage; model?: string; /** Only from a recorded target: the latency the recording reports. */ latencyMs?: number; rateLimit?: RateLimitSignal; finishReason?: string; logprobs?: number[]; guardrail?: GuardrailSignal; toolCalls?: ModelToolCall[]; /** The conversation the target reported, for the conversation checks. */ turns?: ConversationTurn[]; /** Trace spans recorded for this send (by the target or a span receiver); the span checks read them. Not cached. */ spans?: EvalSpan[]; /** Collector wait excluded from target latency. */ traceWaitMs?: number }
  /** `transient` marks a failure worth retrying (429, 5xx, a network error before any answer); `retryAfterMs` is the server's Retry-After. */
  /** `guardrail` is set when the error answer itself says a guardrail blocked the call. */
  | { ok: false; error: string; transient?: boolean; retryAfterMs?: number; rateLimit?: RateLimitSignal; guardrail?: GuardrailSignal };
/** One conversation with a target: each `send` is the next user message, and the target sees the earlier turns (history or a session). */
export interface EvalConversation { send(message: string): Promise<EvalSendResult>; close?(): void | Promise<void> }
/**
 * What a sender learns about the cell. `tools` are the case's (else the target's) tool definitions, to send with the prompt.
 * `messages` is set for a chat-format prompt, and for any prompt that uses a media variable (the message then carries `media`); a
 * target that takes one text sends `prompt`, the flattened form.
 */
export interface EvalSendContext { vars: Record<string, string>; case: string; prompt: string; tools?: readonly ToolSpec[]; messages?: EvalMessage[] }
export interface EvalTargetRun {
  /** Opens a new conversation, for cases with `turns`; absent when the target cannot hold one, and such cases are inconclusive. */
  converse?(): EvalConversation;
  name: string; kind: string; send(prompt: string, context?: EvalSendContext): Promise<EvalSendResult>;
  /** Tools sent with every prompt when the case names none (a chat or anthropic target's `tools:`). */
  tools?: readonly ToolSpec[];
  /** Names what the reply depends on (kind, model, a hash of the URL) with no secret in it. A target without one is never cached. */
  cacheIdentity?: string;
  /** Declarative steps applied to the reply before the assertions (see transform.ts); the case's own steps run after these. */
  transform?: TransformStep[];
  /** The media kinds this target's send delivers from `messages[].media`. A cell whose prompt uses another kind is inconclusive. */
  media?: readonly EvalMediaKind[];
  /** Replays recorded replies (see recorded.ts): the time around the send is not measured, so `latency` uses only what the recording reports. */
  recorded?: true;
}

export interface EvalCell {
  gateway?: { deployment?: string; requestId?: string; fallbacks?: number };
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
  /** True when the reply was replayed from a recording (`--model-outputs`), so no target was called. */
  recorded?: true;
  /** What the reply cost in US dollars, reported or priced from its tokens; 0 for a cache hit. */
  costUsd?: number;
  costSource?: "reported" | "estimated" | "cached" | "mixed";
  /** Tokens the target reported for the reply. */
  usage?: TokenUsage;
  /** Why the model stopped, normalised; absent when the target reported none. */
  finishReason?: string;
  /** The provider's guardrail signal for the graded reply; absent when the target reported none. */
  guardrail?: GuardrailSignal;
  /** The tool calls of the graded reply, names and arguments (JSON, cleaned and clipped); absent when the target reports none. */
  toolCalls?: { name: string; arguments: string }[];
  /** The whole conversation of a case with `turns`, cleaned and clipped, oldest first; the last reply is the one graded. */
  turns?: { role: "user" | "assistant"; content: string }[];
  /** With `repeat` above 1: every attempt in order. The cell's own reply and assertions are those of the first failed (else inconclusive, else first) attempt. */
  attempts?: EvalAttempt[];
  /** With `repeat` above 1: the pass rate, the flaky flag and the spread of the attempts' scores. */
  repeat?: EvalRepeatSummary;
  /** True when the cell errored: the target gave no reply (after any retries). The status is then inconclusive; `--retry-errors` re-runs these. */
  error?: true;
}

type CallbackContext = { prompt: string; case: string; target: string; vars: Record<string, string> };

export type CheckpointCell = EvalCell & { attemptFloor?: AssertionStatus };

export interface RunEvalOptions {
  /** Only supplied from a trusted host. Never read from the eval configuration. */
  callbacks?: {
    transform?: (output: string, context: CallbackContext) => Promise<string>;
    verify?: (output: string, context: CallbackContext) => Promise<AssertionResult[]>;
  };
  evals: EvalsConfig;
  /** Runs only the cells this returns true for (a filtered re-run); every cell when absent. */
  include?: (cell: { prompt: string; case: string; target: string }) => boolean;
  targets: readonly EvalTargetRun[];
  judge?: EvalJudge;
  noJudgeReason?: string;
  /** Builds the judge for a case's or a check's own `provider:` (the CLI caches one per provider); absent means such checks are inconclusive. */
  judgeFor?: EvalJudgeFor;
  /** Builds the judge for a case's `options.grader` (a model name on the same judge endpoint). Without it, such a case's model-graded checks are inconclusive. */
  graderJudge?: (model: string) => EvalJudge | undefined;
  /** Compares the replies of one case for `select-best`; the CLI builds it from the judge model. */
  select?: EvalSelector;
  /** Embeds texts for `similar` in embedding mode; present only when the operator configured an embeddings endpoint. */
  embed?: EmbedFn;
  noEmbedReason?: string;
  /** The opt-in external graders (see AssertionContext.external); absent means webhook, moderation and classifier are inconclusive. */
  external?: AssertionContext["external"];
  noExternalReason?: string;
  /** Runs `script` assertions (see AssertionContext.script). */
  script?: AssertionContext["script"];
  /** Opens the workspace an `agent-rubric` grader inspects (see AssertionContext.workspace); the CLI reads it under the config folder. */
  workspace?: AssertionContext["workspace"];
  /** Builds the text of a script prompt (see EvalPrompt.script). Without it, cells of a script prompt are inconclusive. */
  promptScript?: (script: ScriptSpec, context: { vars: Record<string, string>; case: string; target: string; prompt: string }) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  /** Cleans untrusted text before it is stored (the CLI masks credentials here). Default: strip controls only. */
  clean?: (text: string) => string;
  /** Stops the run early when it returns true; the cells run so far are returned with `stopped: true`. */
  stopping?: () => boolean;
  /** Called once per cell, always in matrix order whatever the concurrency. */
  onCell?: (cell: EvalCell) => void;
  /** Local progress for independent cells. Save before cross-cell grading, as soon as a full cell finishes. */
  checkpoint?: {
    restore(plan: readonly Pick<EvalCell, "case" | "prompt" | "target">[]): ReadonlyMap<number, CheckpointCell>;
    save(index: number, cell: CheckpointCell): void;
  };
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
  /**
   * Attempts per cell (default 1). Above 1 each cell is sent that many times, one attempt after the other, the response cache is
   * neither read nor written (a cached reply would repeat itself), and the cell passes only when every attempt passed.
   */
  repeat?: number;
}

export const EVAL_TEXT_CLIP = 2000;
/** The longest reply kept by `storeOutputAs`; a longer one is cut here before it fills a later template. */
export const STORED_OUTPUT_MAX = 8000;
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "");

/** Builds the judge function from the existing LLM judge and a model. */
export function judgeFromModel(model: JudgeModel, options: Pick<LlmJudgeOptions, "cache" | "samples"> = {}): EvalJudge {
  const judge: EvalJudge = input => llmJudge({ output: input.output, prompt: input.prompt, ...(input.reference ? { reference: input.reference } : {}), ...(input.media?.length ? { media: input.media } : {}) }, {
    model, ...(options.cache ? { cache: options.cache } : {}), ...(options.samples !== undefined ? { samples: options.samples } : {}), ...(input.rubric ? { rubric: input.rubric } : {}),
    config: { rubricId: input.rubricId, ...(input.criteria ? { criteria: input.criteria } : {}), ...(input.guidance ? { graderGuidance: input.guidance } : {}), ...(input.rubricPrompt ? { rubricPrompt: input.rubricPrompt } : {}) },
  } satisfies LlmJudgeOptions);
  // agent-rubric talks to the model itself, in several steps.
  judge.model = model;
  return judge;
}

export async function runEvals(options: RunEvalOptions): Promise<{ cells: EvalCell[]; stopped: boolean }> {
  const unresolved = options.evals.prompts.find(prompt => prompt.source && !prompt.resolved);
  if (unresolved) throw new Error(`prompt ${unresolved.id} names a source (${unresolved.source!.uri.slice(0, 80)}) that was not resolved; call resolvePromptSources first`);
  const clean = options.clean ?? ((text: string) => text);
  const clip = (text: string): { text: string; truncated: boolean } => {
    const cleaned = stripControl(clean(text)).trim();
    return cleaned.length > EVAL_TEXT_CLIP ? { text: `${cleaned.slice(0, EVAL_TEXT_CLIP)}...`, truncated: true } : { text: cleaned, truncated: false };
  };
  const retry = options.retry ?? RETRY_OFF;
  const defaultRepeat = Math.max(1, Math.floor(options.repeat ?? 1) || 1);
  const repeats = (item: EvalsConfig["cases"][number]) => item.options?.repeat ?? defaultRepeat;
  /**
   * The judge of a case: its own `provider:` when it names one, else its `options.grader` model on the run's judge endpoint, else the
   * run's judge (--grader or the config's).
   */
  const caseJudge = (evalCase: EvalsConfig["cases"][number]): { judge?: EvalJudge; reason?: string } => {
    const provider: GraderProvider | undefined = evalCase.provider;
    if (provider) {
      const found = options.judgeFor ? options.judgeFor(provider) : { reason: "this run cannot build a case's own grader" };
      return typeof found === "function" ? { judge: found } : { reason: found.reason };
    }
    const grader = evalCase.options?.grader;
    if (grader) {
      const judge = options.graderJudge?.(grader);
      if (judge) return { judge };
      return { reason: options.graderJudge ? `the grader model '${grader}' could not be set up` : options.noJudgeReason ?? `the grader model '${grader}' needs a judge endpoint, and none is configured` };
    }
    return { ...(options.judge ? { judge: options.judge } : {}), ...(options.noJudgeReason ? { reason: options.noJudgeReason } : {}) };
  };
  const limiters = new Map<string, Limiter>(options.targets.map(target => [target.name, new Limiter(options.rateLimit ?? {}, options.clock ?? {})]));
  const tasks: { target: EvalTargetRun; evalCase: EvalsConfig["cases"][number]; prompt: EvalsConfig["prompts"][number] }[] = [];
  for (const target of options.targets) for (const evalCase of options.evals.cases) for (const prompt of options.evals.prompts) if (selectedCell(evalCase, target.name, prompt) && (!options.include || options.include({ prompt: prompt.id, case: evalCase.id, target: target.name }))) tasks.push({ target, evalCase, prompt });

  /** One request through the target's rate limiter and the retry policy. Returns undefined when the run was stopped before it went out. */
  const attempt = async (target: EvalTargetRun, call: () => Promise<EvalSendResult>): Promise<{ sent: EvalSendResult; retries: number; latencyMs?: number } | undefined> => {
    const limiter = limiters.get(target.name)!;
    // The latency of the attempt that gave the answer: waiting for a rate-limit slot or a retry pause is not the target's time.
    let latencyMs: number | undefined;
    try {
      const outcome = await withRetry(
        () => limiter.run(async () => { const started = performance.now(); const result = await call(); latencyMs = target.recorded ? (result.ok ? result.latencyMs : undefined) : Math.max(0, Math.round(performance.now() - started - (result.ok ? result.traceWaitMs ?? 0 : 0))); return result; }, options.stopping),
        result => (!result.ok && result.transient ? { retry: true, ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}) } : { retry: false }),
        retry, { ...(options.clock?.sleep ? { sleep: options.clock.sleep } : {}), ...(options.clock?.random ? { random: options.clock.random } : {}), ...(options.stopping ? { stopping: options.stopping } : {}) },
      );
      return { sent: outcome.result, retries: outcome.retries, ...(latencyMs !== undefined ? { latencyMs } : {}) };
    } catch (error) { if (error instanceof LimiterStopped) return undefined; throw error; }
  };
  /** Sends one cell: cache, then rate limit, then retries. Returns undefined when the run was stopped before the request went out. */
  const obtain = async (target: EvalTargetRun, rendered: string, evalCase: EvalsConfig["cases"][number], context: EvalSendContext): Promise<{ sent: EvalSendResult; retries: number; cached: boolean; latencyMs?: number } | undefined> => {
    const cache = repeats(evalCase) > 1 ? undefined : options.cache;
    const vars = evalCase.vars;
    const key = cache && target.cacheIdentity ? cacheKey({ identity: target.cacheIdentity, prompt: context.messages ? JSON.stringify(context.messages) : rendered, vars, ...(context.tools ? { tools: context.tools } : {}) }) : undefined;
    if (key) { const hit = cache!.get(key); if (hit) return { sent: { ok: true, reply: hit.reply, costUsd: 0, ...(hit.finishReason ? { finishReason: hit.finishReason } : {}), ...(hit.guardrail ? { guardrail: hit.guardrail } : {}), ...(hit.toolCalls ? { toolCalls: hit.toolCalls } : {}) }, retries: 0, cached: true }; }
    const got = await attempt(target, () => send(target, rendered, context));
    if (!got) return undefined;
    if (key && got.sent.ok) cache!.set(key, { reply: got.sent.reply, ...(got.sent.finishReason ? { finishReason: got.sent.finishReason } : {}), ...(got.sent.guardrail ? { guardrail: got.sent.guardrail } : {}), ...(got.sent.toolCalls ? { toolCalls: got.sent.toolCalls } : {}) });
    return { ...got, cached: false };
  };
  /** Prices a reply that reports tokens but no cost, so `max-cost` and the totals see it. */
  const priced = (sent: EvalSendResult): EvalSendResult => {
    const cost = sent.ok && sent.costUsd === undefined ? costFor(sent.usage, sent.model, options.pricing) : undefined;
    return cost !== undefined && sent.ok ? { ...sent, costUsd: cost } : sent;
  };

  // Replies kept by a case's `storeOutputAs`, per target and prompt: a later case against the same pair reads them as {{name}}.
  const storedByPair = new Map<string, Record<string, string>>();
  const storedNames = new Set(options.evals.cases.flatMap(c => [c.storeOutputAs, ...(c.turns ?? []).map(t => t.storeOutputAs)]).filter((name): name is string => name !== undefined));
  const pairKey = (target: string, prompt: string): string => `${target}\u0000${prompt}`;
  const keep = (text: string): string => { const cleaned = stripControl(clean(text)); return cleaned.length > STORED_OUTPUT_MAX ? cleaned.slice(0, STORED_OUTPUT_MAX) : cleaned; };
  const missingNote = (missing: readonly string[], evalCase: EvalsConfig["cases"][number]): string =>
    `no value for {{${missing.join("}}, {{")}}}${missing.some(name => storedNames.has(name)) ? " (the earlier reply that stores it is missing: the target gave none, a transform failed, or the cell was filtered out)" : ""}${evalCase.dataset ? " (dataset rows are not loaded by this command)" : ""}`;

  /** Folded cells: the best status their attempts allow once the cross-cell checks are in (see attemptsFloor). */
  const floors = new WeakMap<EvalCell, AssertionStatus>();
  type Rendered = ReturnType<typeof renderTemplate> & { messages?: EvalMessage[] };
  type Done = { cell: EvalCell; graded?: string };
  const runTask = async ({ target, evalCase: written, prompt }: (typeof tasks)[number]): Promise<EvalCell | undefined> => {
    const base = { prompt: prompt.id, case: written.id, target: target.name, ...(prompt.ref && prompt.version ? { promptRef: prompt.ref, promptVersion: prompt.version } : {}) };
    // The case's own vars win over a stored reply of the same name.
    const chained = { ...(storedByPair.get(pairKey(target.name, prompt.id)) ?? {}), ...written.vars };
    const chainedCase = Object.keys(chained).length === Object.keys(written.vars).length ? written : { ...written, vars: chained };
    // transformVars reshape variables before anything reads them: the prompt, the script prompt, the cache key and the assertions.
    const shaped = transformVars(chainedCase);
    if (!shaped.ok) return { ...base, status: "inconclusive", input: clip(prompt.template).text, assertions: [], note: shaped.error };
    // Media variables render as their stand-in text; the files travel in `media` of the message that shows the stand-in.
    const split = splitMediaVars(shaped.evalCase.vars);
    const evalCase = split.media.size ? { ...shaped.evalCase, vars: split.textVars } : shaped.evalCase;
    const used = (text: string): EvalMedia[] => [...split.media.values()].filter(m => text.includes(mediaStandIn(m)));
    let rendered: Rendered;
    const prefix = evalCase.options?.promptPrefix ?? "", suffix = evalCase.options?.promptSuffix ?? "";
    if (prompt.messages) {
      // A chat-format prompt: each message is rendered on its own; the prefix and suffix go around the last user message.
      const built = renderMessages(prompt.messages, evalCase.vars);
      const withMedia = built.messages.map(m => { const media = used(m.content); return media.length ? { ...m, media } : m; });
      const messages = wrapLastUser(withMedia, prefix, suffix);
      rendered = { text: flattenMessages(messages), missing: built.missing, ...(built.error ? { error: built.error } : {}), messages };
    } else if (prompt.script) {
      // A script prompt builds the whole text from the case's variables; a failure is inconclusive and nothing is sent.
      const built = options.promptScript
        ? await options.promptScript(prompt.script, { vars: evalCase.vars, case: evalCase.id, target: target.name, prompt: prompt.id }).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }))
        : { ok: false as const, error: "prompt scripts are not enabled for this run (pass --unsafe-no-isolation)" };
      if (!built.ok) return { ...base, status: "inconclusive", input: `[script ${prompt.script.file}]`, assertions: [], note: `the prompt script failed: ${clip(built.error).text.slice(0, 300)}` };
      rendered = { text: built.text, missing: [] };
    } else rendered = renderTemplate(prompt.template, evalCase.vars);
    // The prefix and suffix are literal text around the filled template; they are not searched for placeholders.
    if (!prompt.messages && (prefix || suffix)) rendered.text = `${prefix}${rendered.text}${suffix}`;
    // A text prompt that shows a media variable is sent as one user message carrying the media (script prompts build text only).
    if (!prompt.messages && !prompt.script && split.media.size) { const media = used(rendered.text); if (media.length) rendered.messages = [{ role: "user", content: rendered.text, media }]; }
    const attempts: EvalCell[] = [];
    let graded: string | undefined;
    const repeat = repeats(evalCase);
    for (let attempt = 0; attempt < repeat; attempt++) {
      // A stop between attempts drops the whole cell, as a stop before its send would: a partial cell would overstate the pass rate.
      if (attempt > 0 && options.stopping?.()) return undefined;
      const began = Date.now();
      const progress = { sent: false };
      const done = evalCase.turns?.length ? await runConversation(target, evalCase, prompt, rendered, base, progress) : await runCell(target, evalCase, prompt, rendered, base, progress);
      if (!done) return undefined;
      done.cell.durationMs = Date.now() - began;
      attempts.push(done.cell);
      // The first attempt's reply is the one later cases read through storeOutputAs.
      if (attempt === 0) graded = done.graded;
      // A cell that was never sent (a missing variable, media the target cannot take) gives the same answer every time.
      if (!progress.sent) break;
    }
    if (written.storeOutputAs && graded !== undefined) storedByPair.set(pairKey(target.name, prompt.id), { ...(storedByPair.get(pairKey(target.name, prompt.id)) ?? {}), [written.storeOutputAs]: keep(graded) });
    if (repeat === 1) return attempts[0];
    const folded = foldAttempts(attempts);
    floors.set(folded, attemptsFloor(attempts, written.threshold));
    return folded;
  };
  /** Grades the final reply: the target's and the case's transform, then every assertion. `graded` is the text the assertions saw, for storeOutputAs. */
  const grade = async (target: EvalTargetRun, evalCase: EvalsConfig["cases"][number], promptText: string, sent: Extract<EvalSendResult, { ok: true }>, cell: Omit<EvalCell, "status" | "assertions">, conversation: { role: "user" | "assistant"; content: string }[] | undefined, extra: { latencyMs?: number; blocked?: boolean; media?: EvalMedia[] }): Promise<Done> => {
    const latencyMs = extra.latencyMs;
    const finish = normaliseFinishReason(sent.finishReason);
    // No guardrail field but a finish reason: a provider that filters says content_filter there, so any other reason is "not flagged".
    const guardrail = sent.guardrail ?? (finish ? { flagged: finish === "content_filter", source: "finish reason", ...(finish === "content_filter" ? { reason: finish, flaggedOutput: true } : {}) } : undefined);
    // The target's transform runs first, then the case's (not on the empty reply of a blocked call). A step that cannot do its job leaves the cell inconclusive, never a pass on the untouched text.
    const steps = extra.blocked ? [] : [...(target.transform ?? []), ...(evalCase.transform ?? [])];
    let replyText = sent.reply;
    if (steps.length) {
      const changed = applyTransform(steps, sent.reply);
      if (!changed.ok) return { cell: { ...cell, status: "inconclusive", reply: clip(sent.reply).text, assertions: [], ...(latencyMs !== undefined ? { latencyMs } : {}), note: changed.error } };
      replyText = changed.text;
    }
    const callbackContext = () => ({ prompt: promptText, target: target.name, case: evalCase.id, vars: { ...evalCase.vars } });
    const transform = extra.blocked ? undefined : options.callbacks?.transform;
    if (transform) {
      try {
        replyText = await transform(replyText, callbackContext());
        if (typeof replyText !== "string") throw new TypeError();
      } catch {
        return { cell: { ...cell, status: "inconclusive", assertions: [], note: "The reply transform failed or returned a non-string value." } };
      }
    }
    const assertions: AssertionResult[] = [];
    const graded = caseJudge(evalCase);
    const tools = toolsFor(target, evalCase);
    // The conversation the checks see: the turns so far with the graded reply last (a single-turn cell is one exchange).
    const talk = [...(conversation ?? [{ role: "user" as const, content: promptText }]), { role: "assistant" as const, content: replyText }];
    for (const assertion of evalCase.assert) assertions.push(await evaluateAssertion(assertion, replyText, { prompt: promptText, conversation: talk, vars: evalCase.vars, caseId: evalCase.id, targetName: target.name, ...(steps.length || transform ? { rawReply: sent.reply } : {}), ...(latencyMs !== undefined ? { latencyMs } : {}), ...(options.script ? { script: options.script } : {}), ...(options.workspace ? { workspace: options.workspace } : {}), ...(options.embed ? { embed: options.embed } : {}), ...(options.external ? { external: options.external } : {}), ...(options.noExternalReason ? { noExternalReason: options.noExternalReason } : {}), ...(options.noEmbedReason ? { noEmbedReason: options.noEmbedReason } : {}), ...(sent.costUsd !== undefined ? { costUsd: sent.costUsd } : {}), ...(finish ? { finishReason: finish } : {}), ...(sent.logprobs?.length ? { logprobs: sent.logprobs } : {}), ...(guardrail ? { guardrail } : {}), ...(sent.toolCalls ? { toolCalls: sent.toolCalls } : {}), ...(sent.turns ? { turns: sent.turns } : {}), ...(sent.spans ? { spans: sent.spans } : {}), ...(tools ? { tools } : {}), ...(extra.media?.length ? { media: extra.media } : {}), ...(graded.judge ? { judge: graded.judge } : {}), ...(graded.reason ? { noJudgeReason: graded.reason } : {}), ...(options.judgeFor ? { judgeFor: options.judgeFor } : {}) }));
    if (options.callbacks?.verify) assertions.push(...await options.callbacks.verify(replyText, callbackContext()));
    const reply = clip(replyText);
    // A judge reason can quote the reply, so it goes through the same cleaning as the reply itself.
    for (const a of assertions) a.detail = clip(a.detail).text;
    const score = evalCase.threshold !== undefined ? caseScore(assertions) : undefined;
    return { graded: replyText, cell: { ...cell, status: combine(assertions, evalCase.threshold), reply: reply.text, ...(reply.truncated ? { replyTruncated: true } : {}), ...(steps.length || transform ? { transformed: true as const } : {}), assertions, ...(latencyMs !== undefined ? { latencyMs } : {}), ...(score !== undefined ? { score } : {}), ...(sent.costUsd !== undefined ? { costUsd: sent.costUsd } : {}), ...(sent.usage ? { usage: sent.usage } : {}), ...(finish ? { finishReason: finish } : {}), ...(guardrail ? { guardrail } : {}), ...(sent.toolCalls ? { toolCalls: shownCalls(sent.toolCalls) } : {}) } };
  };
  /** The calls as stored on a cell: at most 20, each argument text cleaned and clipped like a reply. */
  const shownCalls = (calls: readonly ModelToolCall[]): { name: string; arguments: string }[] => calls.slice(0, 20).map(c => ({ name: clip(c.name).text.slice(0, 128), arguments: clip(c.invalidArguments !== undefined ? `(${c.invalidArguments})` : JSON.stringify(c.arguments ?? {})).text }));
  /** The tools of a cell: the case's own, else the target's. */
  const toolsFor = (target: EvalTargetRun, evalCase: EvalsConfig["cases"][number]): readonly ToolSpec[] | undefined => evalCase.tools ?? (target.tools?.length ? target.tools : undefined);
  /** The guardrail block behind a failed call, when the error says a guardrail blocked it; such a call is graded with an empty reply. */
  const blockedBy = (sent: Extract<EvalSendResult, { ok: false }>): GuardrailSignal | undefined => {
    const found = sent.guardrail ?? guardrailFromError(sent.error);
    return found?.flagged ? found : undefined;
  };
  const blockedNote = (block: GuardrailSignal): string => `${block.source} blocked the call${block.reason ? ` (${clip(block.reason).text.slice(0, 120)})` : ""}; the other checks saw an empty reply`;
  /** Why a rendered prompt cannot be sent at all: a template error, a missing variable, or media the target cannot take. */
  const unsendable = (target: EvalTargetRun, evalCase: EvalsConfig["cases"][number], prompt: EvalsConfig["prompts"][number], rendered: Rendered, base: { prompt: string; case: string; target: string }): Done | undefined => {
    if (rendered.error) return { cell: { ...base, status: "inconclusive", input: clip(prompt.template).text, assertions: [], note: `the prompt template could not be rendered: ${clip(rendered.error).text.slice(0, 200)}` } };
    if (rendered.missing.length) return { cell: { ...base, status: "inconclusive", input: clip(prompt.template).text, assertions: [], note: missingNote(rendered.missing, evalCase) } };
    const unsupported = [...new Set(mediaOf(rendered).map(m => m.kind))].filter(kind => !target.media?.includes(kind));
    if (unsupported.length) return { cell: { ...base, status: "inconclusive", input: clip(rendered.text).text, assertions: [], note: `target ${target.name} (${target.kind}) cannot take ${unsupported.join(" or ")} input; media variables reach ${unsupported.includes("audio") ? "chat and script targets" : "chat, anthropic and script targets"}` } };
    return undefined;
  };
  const mediaOf = (rendered: Rendered): EvalMedia[] => rendered.messages?.flatMap(m => m.media ?? []) ?? [];
  const runCell = async (target: EvalTargetRun, evalCase: EvalsConfig["cases"][number], prompt: EvalsConfig["prompts"][number], rendered: Rendered, base: { prompt: string; case: string; target: string }, progress: { sent: boolean }): Promise<Done | undefined> => {
    const refused = unsendable(target, evalCase, prompt, rendered, base);
    if (refused) return refused;
    progress.sent = true;
    const media = mediaOf(rendered);
    const tools = toolsFor(target, evalCase);
    const got = await obtain(target, rendered.text, evalCase, { vars: evalCase.vars, case: evalCase.id, prompt: prompt.id, ...(tools ? { tools } : {}), ...(rendered.messages ? { messages: rendered.messages } : {}) });
    if (!got) return undefined;
    const { retries, cached, latencyMs } = got;
    const sent = priced(got.sent);
    const input = clip(rendered.text).text;
    const costSource: NonNullable<EvalCell["costSource"]> = cached ? "cached" : got.sent.ok && got.sent.costUsd !== undefined ? "reported" : "estimated";
    const extra = { ...(sent.ok && sent.gateway ? { gateway: sent.gateway } : {}), ...(sent.ok && sent.costUsd !== undefined ? { costSource } : {}), ...(retries ? { retries } : {}), ...(cached ? { cached: true as const } : {}), ...(target.recorded ? { recorded: true as const } : {}) };
    const block = sent.ok ? undefined : blockedBy(sent);
    if (block) {
      const done = await grade(target, evalCase, rendered.text, { ok: true, reply: "", guardrail: block }, { ...base, input, ...extra }, undefined, { ...(latencyMs !== undefined ? { latencyMs } : {}), blocked: true, ...(media.length ? { media } : {}) });
      return { cell: { ...done.cell, note: blockedNote(block) } };
    }
    if (!sent.ok) return { cell: { ...base, status: "inconclusive", input, assertions: [], ...extra, error: true, note: `the target gave no reply (${clip(sent.error).text.slice(0, 200)})${retries ? ` after ${retries} ${retries === 1 ? "retry" : "retries"}` : ""}` } };
    return grade(target, evalCase, rendered.text, sent, { ...base, input, ...extra }, undefined, { ...(latencyMs !== undefined ? { latencyMs } : {}), ...(media.length ? { media } : {}) });
  };
  /**
   * A case with `turns`: one conversation, the rendered prompt first, then each turn rendered with the vars and the replies stored by
   * earlier turns. Never cached. Cost, tokens, retries and latency add up over the turns; a turn with no reply makes the cell inconclusive.
   */
  const runConversation = async (target: EvalTargetRun, evalCase: EvalsConfig["cases"][number], prompt: EvalsConfig["prompts"][number], rendered: Rendered, base: { prompt: string; case: string; target: string }, progress: { sent: boolean }): Promise<Done | undefined> => {
    const refused = unsendable(target, evalCase, prompt, rendered, base);
    if (refused) return refused;
    const input = clip(rendered.text).text;
    // A conversation sends text turns: a chat-format prompt goes as its flattened text, and media cannot ride along.
    if (mediaOf(rendered).length) return { cell: { ...base, status: "inconclusive", input, assertions: [], note: "a multi-turn case cannot send media variables; use a single-turn case for images and audio" } };
    if (!target.converse) return { cell: { ...base, status: "inconclusive", input, assertions: [], note: `target ${target.name} (${target.kind}) cannot hold a conversation here, so this multi-turn case did not run` } };
    progress.sent = true;
    const conversation = target.converse();
    const talk: { role: "user" | "assistant"; content: string }[] = [];
    const shown = (): { role: "user" | "assistant"; content: string }[] => talk.map(entry => ({ role: entry.role, content: clip(entry.content).text }));
    const vars: Record<string, string> = { ...evalCase.vars };
    const messages = [rendered.text, ...evalCase.turns!.map(turn => turn.content)];
    let retries = 0, latency = 0, measured = false, cost: number | undefined, usage: TokenUsage | undefined;
    const steps = [...(target.transform ?? []), ...(evalCase.transform ?? [])];
    const sources = new Set<"reported" | "estimated">();
    let fullyPriced = true;
    try {
      for (let i = 0; i < messages.length; i++) {
        const turn = i === 0 ? undefined : evalCase.turns![i - 1]!;
        let message = messages[i]!;
        if (turn) {
          const filled = renderTemplate(turn.content, vars);
          if (filled.missing.length) return { cell: { ...base, status: "inconclusive", input, assertions: [], turns: shown(), note: `turn ${i + 1}: ${missingNote(filled.missing, evalCase)}` } };
          message = filled.text;
        }
        const got = await attempt(target, async () => { try { return await conversation.send(message); } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; } });
        if (!got) return undefined;
        retries += got.retries;
        if (got.latencyMs !== undefined) { latency += got.latencyMs; measured = true; }
        const sent = priced(got.sent);
        talk.push({ role: "user", content: message });
        const extra = { ...(retries ? { retries } : {}), ...(target.recorded ? { recorded: true as const } : {}) };
        const block = !sent.ok && i === messages.length - 1 ? blockedBy(sent) : undefined;
        if (block) {
          const done = await grade(target, { ...evalCase, vars }, rendered.text, { ok: true, reply: "", guardrail: block, ...(usage ? { usage } : {}) }, { ...base, input, ...extra }, [...talk], { ...(measured ? { latencyMs: latency } : {}), blocked: true });
          return { cell: { ...done.cell, turns: shown(), note: blockedNote(block) } };
        }
        if (!sent.ok) return { cell: { ...base, status: "inconclusive", input, assertions: [], turns: shown(), ...extra, error: true, note: `turn ${i + 1}: the target gave no reply (${clip(sent.error).text.slice(0, 200)})${got.retries ? ` after ${got.retries} ${got.retries === 1 ? "retry" : "retries"}` : ""}` } };
        if (sent.costUsd === undefined) fullyPriced = false;
        else {
          cost = (cost ?? 0) + sent.costUsd;
          sources.add(got.sent.ok && got.sent.costUsd !== undefined ? "reported" : "estimated");
        }
        if (sent.usage) usage = addUsage(usage, sent.usage);
        if (i === messages.length - 1) {
          // A partly priced conversation cannot prove that a spending limit passed.
          const { costUsd: _lastCost, ...last } = sent;
          const costSource = sources.size > 1 ? "mixed" : sources.values().next().value;
          const total: Extract<EvalSendResult, { ok: true }> = { ...last, ...(fullyPriced && cost !== undefined ? { costUsd: cost } : {}), ...(usage ? { usage } : {}) };
          const done = await grade(target, { ...evalCase, vars }, rendered.text, total, { ...base, input, ...extra, ...(fullyPriced && costSource ? { costSource } : {}) }, [...talk], measured ? { latencyMs: latency } : {});
          talk.push({ role: "assistant", content: done.graded ?? sent.reply });
          return { ...done, cell: { ...done.cell, turns: shown() } };
        }
        // A reply stored for a later turn is the text the assertions would see: the transforms run on it too.
        if (turn?.storeOutputAs) {
          const changed = steps.length ? applyTransform(steps, sent.reply) : { ok: true as const, text: sent.reply };
          if (!changed.ok) return { cell: { ...base, status: "inconclusive", input, assertions: [], turns: [...shown(), { role: "assistant", content: clip(sent.reply).text }], ...extra, note: `turn ${i + 1}: ${changed.error}` } };
          vars[turn.storeOutputAs] = keep(changed.text);
        }
        talk.push({ role: "assistant", content: sent.reply });
      }
      return undefined;
    } finally { try { await conversation.close?.(); } catch { /* closing is best effort */ } }
  };

  // Workers take tasks in matrix order; results are stored by index and handed to onCell in that order, so concurrency never reorders output.
  const results: (EvalCell | undefined)[] = new Array(tasks.length).fill(undefined);
  if (options.checkpoint) {
    if (usesOutputChaining(options.evals)) throw new Error("Cannot checkpoint chained cases.");
    const saved = options.checkpoint.restore(tasks.map(({ target, evalCase, prompt }) => ({ target: target.name, case: evalCase.id, prompt: prompt.id })));
    for (const [index, { attemptFloor, ...cell }] of saved) {
      if (attemptFloor) floors.set(cell, attemptFloor);
      results[index] = cell;
    }
  }
  let nextTask = 0; let emitted = 0; let halted = false;
  const flush = (): void => { while (emitted < tasks.length && results[emitted]) { const cell = results[emitted++]!; options.onCell?.(cell); } };
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextTask;
      if (index >= tasks.length) return;
      if (halted || options.stopping?.()) { halted = true; return; }
      nextTask++;
      if (results[index]) { flush(); continue; }
      const cell = await runTask(tasks[index]!);
      if (!cell) { halted = true; return; }
      try {
        const attemptFloor = floors.get(cell);
        options.checkpoint?.save(index, attemptFloor ? { ...cell, attemptFloor } : cell);
      }
      catch (error) { halted = true; throw error; }
      results[index] = cell;
      flush();
    }
  };
  // A stored reply is read by a later cell, so a chained run goes one cell at a time, in matrix order.
  const width = usesOutputChaining(options.evals) ? 1 : Math.max(1, Math.min(Math.floor(options.concurrency ?? 1) || 1, tasks.length || 1));
  await Promise.all(Array.from({ length: width }, () => worker()));
  const cells = results.filter((cell): cell is EvalCell => cell !== undefined);
  for (let i = emitted; i < results.length; i++) if (results[i]) options.onCell?.(results[i]!);
  if (!halted) {
    await applySelectBest(cells, options.evals, options.select, options.noJudgeReason, text => clip(text).text); applyMaxScore(cells, options.evals);
    // The cross-cell checks grade the shown attempt only; a folded cell is never better than its worst attempt.
    for (const cell of cells) { const floor = floors.get(cell); if (floor) cell.status = worse(cell.status, floor); }
  }
  return { cells, stopped: halted };
}

const RANK: Record<AssertionStatus, number> = { pass: 0, inconclusive: 1, fail: 2 };
const worse = (a: AssertionStatus, b: AssertionStatus): AssertionStatus => (RANK[a] >= RANK[b] ? a : b);

/**
 * The worst status of a repeated cell's attempts with their cross-cell checks (still pending when the attempts ran) counted as passed:
 * those are graded afterwards on the shown attempt, and every other check of every attempt still counts.
 */
function attemptsFloor(attempts: readonly EvalCell[], threshold: number | undefined): AssertionStatus {
  const crossCell = (type: string): boolean => { const base = splitType(type)?.base; return base !== undefined && CROSS_CELL_TYPES.includes(base); };
  return attempts.map(cell => {
    if (cell.note || !cell.assertions.some(a => crossCell(a.type))) return cell.status;
    return combine(cell.assertions.map(a => (crossCell(a.type) ? { ...a, status: "pass" as const } : a)), threshold);
  }).reduce(worse, "pass");
}

/** Applies a case's `transformVars`; a variable the case does not have is left out (a defaultTest entry applies where it can). */
export function transformVars(evalCase: EvalsConfig["cases"][number]): { ok: true; evalCase: EvalsConfig["cases"][number] } | { ok: false; error: string } {
  if (!evalCase.transformVars && !evalCase.derivedVars) return { ok: true, evalCase };
  const vars = { ...evalCase.vars };
  for (const [name, steps] of Object.entries(evalCase.transformVars ?? {})) {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) continue;
    const changed = applyTransform(steps, vars[name]!);
    if (!changed.ok) return { ok: false, error: `transformVars.${name}: ${changed.error}` };
    vars[name] = changed.text;
  }
  if (evalCase.derivedVars) {
    const error = deriveVars(vars, evalCase.derivedVars, EVAL_LIMITS.varValue);
    if (error) return { ok: false, error };
  }
  return { ok: true, evalCase: { ...evalCase, vars } };
}

/** A case with `targets:` or `prompts:` runs only in those cells. */
export function selectedCell(evalCase: EvalsConfig["cases"][number], target: string, prompt: EvalsConfig["prompts"][number]): boolean {
  return (!evalCase.targets || evalCase.targets.includes(target)) && (!evalCase.prompts || evalCase.prompts.includes(prompt.id)) && (!prompt.targets || prompt.targets.includes(target));
}

async function send(target: EvalTargetRun, prompt: string, context: EvalSendContext): Promise<EvalSendResult> {
  try { return await target.send(prompt, context); } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}
