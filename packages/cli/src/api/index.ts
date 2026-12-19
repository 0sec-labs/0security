import { scoreCriteria, gradeEvidence } from "./external-grading.js";
import type { SearchJudgeOptions, SearchGrade, CriteriaOptions, CriteriaGrade } from "./types.js";
/**
 * The programmatic API: `import { runEvals, runRedteam, judge, loadConfig } from "0security/api"`.
 *
 * A small, documented subset. Each function is the same code path as its CLI command (`0 redteam evals`, `0 redteam run
 * --config`), with the terminal and the results file swapped for return values. Nothing here adds a network call: requests
 * go only to the targets, judge and endpoints the config or the caller names, exactly as with the CLI.
 *
 * Public types are in ./types.ts and are self-contained (the engine is private). See the semver note there and the
 * "Programmatic API" docs page. Plugin and grader base classes are not part of this subset yet. The test matchers
 * (`0security/matchers`, ./matchers.ts) are built only on what this module exports.
 */
import { replyCallbacks } from "./callbacks.js";
import { executeGraph } from "./evaluation-graph.js";
import type { EvaluationGraphResult, EvaluationNode } from "./types.js";
import { responsesAdapter, generateContentAdapter } from "./native-targets.js";
import type { ResponsesTargetOptions, GenerateContentTargetOptions } from "./types.js";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseToolCalls, RECEIVER_LIMITS, SPAN_LIMITS, TOOL_LIMITS, sanitizeUntrusted, METRIC_NAME, readScriptCheck, ConfigError, cosineDense, createEmbedder, createOpenAiCompatibleJudge, DEFAULT_EMBEDDINGS_ENV, judgeConfigFromEnv, lexicalSimilarity, refusalMatch, getQualityRubric, llmJudge, parseConfigText, resolveRubric, RUBRICS, QUALITY_RUBRICS, usageFromTokens, type EvalSendResult, type EvalTargetRun, type JudgeModel, type LlmRubric } from "@0/engine";
import { defaultRunDeps, type RunDeps } from "../commands/redteam-run.js";
import { runRedteamEvals } from "../commands/redteam-evals.js";
import { runRedteamConfigured } from "../commands/redteam-config-run.js";
import type { FunctionTargetSpan, EvidenceTurn, EvidenceVerdict, TurnFaithfulnessResult, VerifierOptions, VerifierAssertion, ConfigInput, EmbeddingsInput, RefusalResult, SimilarityOptions, SimilarityResult, EvalRunResult, FunctionTarget, FunctionTargetReply, JudgeModelInput, JudgeOptions, JudgeResult, JudgeRubric, RedteamConfig, RedteamRunResult, RunEvalsOptions, RunRedteamOptions } from "./types.js";

export type * from "./types.js";

/** Adapt a caller-provided Responses client to the evaluation runner. */
export function responsesTarget(options: ResponsesTargetOptions): FunctionTarget { return responsesAdapter(options); }

/** Adapt a caller-provided generateContent client to the evaluation runner. */
export function generateContentTarget(options: GenerateContentTargetOptions): FunctionTarget { return generateContentAdapter(options); }

/** The version of this API's contract; it follows the release version (see the semver note in types.ts). */
export const API_VERSION = 1;

/** Build a named assertion without loading any code. Relative files resolve at evaluation time. */
export function verifier(name: string, file: string, options: VerifierOptions = {}): VerifierAssertion {
  if (typeof name !== "string" || !METRIC_NAME.test(name)) throw new TypeError("verifier: use a metric name of up to 64 letters, digits and underscores, starting with a letter or underscore.");
  const { function: fn = "check", threshold = 0.5, config } = options;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new TypeError("verifier: threshold must be a number from 0 to 1.");
  const check: VerifierAssertion = { type: "script", file, function: fn, metric: name, threshold, ...(config !== undefined ? { config } : {}) };
  const { problems } = readScriptCheck({ ...check }, "check");
  if (problems.length) throw new TypeError(problems.map(([key, message]) => `verifier.${key}: ${message}`).join("; "));
  return structuredClone(check);
}

const INLINE_CONFIG = "(inline config).yaml";
const RESULTS_FILE = "(api results).json";
const NAME_MAX = 64;

interface ResolvedConfig { path: string; text?: string; inline: boolean }

/** A string with a line break or starting with `{` is config text; any other string is a file path; an object is the config itself. */
function resolveConfig(input: ConfigInput, baseDir: string | undefined): ResolvedConfig {
  if (typeof input === "string") {
    const trimmed = input.trimStart();
    if (input.includes("\n") || trimmed.startsWith("{")) return { path: join(resolve(baseDir ?? process.cwd()), INLINE_CONFIG), text: input, inline: true };
    if (!input.trim()) throw new TypeError("config: give a file path, YAML or JSON text, or an object.");
    return { path: resolve(baseDir ?? process.cwd(), input), inline: false };
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new TypeError("config: give a file path, YAML or JSON text, or an object.");
  return { path: join(resolve(baseDir ?? process.cwd()), INLINE_CONFIG), text: JSON.stringify(input), inline: true };
}

/**
 * Reads and validates a config. Throws an Error naming every problem. `allowNoTargets` accepts a config without
 * `targets:`, for use with function targets in runEvals.
 */
export function loadConfig(input: ConfigInput, options: { baseDir?: string; allowNoTargets?: boolean } = {}): RedteamConfig {
  const source = resolveConfig(input, options.baseDir);
  let text = source.text;
  if (text === undefined) {
    try { text = readFileSync(source.path, "utf8"); } catch { throw new Error(`Cannot read ${source.path}.`); }
  }
  try { return parseConfigText(text, options.allowNoTargets ? { requireTargets: false } : {}) as unknown as RedteamConfig; }
  catch (error) { if (error instanceof ConfigError) throw new Error(`${source.inline ? "config" : source.path}: ${error.message}`); throw error; }
}

/** The CLI's dependencies with the terminal, the config file and the results file kept in memory, and no signal handlers. */
function libraryDeps(source: ResolvedConfig, options: { env?: Record<string, string | undefined>; onLog?: (line: string) => void; cli?: { command: string; args: string[] } }): { deps: RunDeps; results: () => string | undefined; resultsPath: string } {
  const resultsPath = join(dirname(source.path), RESULTS_FILE);
  let captured: string | undefined;
  const log = options.onLog ?? (() => {});
  const deps: RunDeps = {
    ...defaultRunDeps,
    out: () => {},
    err: text => { for (const line of text.split("\n")) if (line) log(line); },
    env: (options.env ?? process.env) as NodeJS.ProcessEnv,
    ...(options.cli ? { cli: options.cli } : {}),
    readText: path => (source.text !== undefined && resolve(path) === source.path ? source.text : defaultRunDeps.readText(path)),
    writeOutput: (path, text) => { if (resolve(path) === resultsPath) captured = text; else defaultRunDeps.writeOutput(path, text); },
    // A library must not take over Ctrl-C or exit the caller's process; the caller owns both.
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: defaultRunDeps.proc.sleep },
  };
  return { deps, results: () => captured, resultsPath };
}

/** Error messages from the CLI name the config by path; an inline config has none, so it is called "config". */
async function named<T>(source: ResolvedConfig, run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (source.inline && error instanceof Error && error.message.includes(source.path)) throw new Error(error.message.split(source.path).join("config"));
    throw error;
  }
}

/** An inline config has no file: say so instead of reporting the made-up path the CLI code needed. */
function inlinePath<T extends Record<string, unknown>>(source: ResolvedConfig, result: T): T {
  return source.inline && "configPath" in result ? { ...result, configPath: "(inline config)" } : result;
}

function checkHistory(source: ResolvedConfig, history: boolean | undefined): void {
  if (history && source.inline) throw new Error("history: true needs a config file path, because the run is saved next to it.");
}

function functionTarget(target: FunctionTarget): EvalTargetRun {
  if (!target || typeof target !== "object" || typeof target.send !== "function") throw new TypeError("targets: each target needs a name and a send(prompt) function.");
  if (typeof target.name !== "string" || !target.name.trim() || target.name.length > NAME_MAX) throw new TypeError(`targets: each target needs a name of 1 to ${NAME_MAX} characters.`);
  return {
    name: target.name, kind: "function", ...(target.images === true ? { media: ["image"] as const } : {}),
    send: async (prompt, context): Promise<EvalSendResult> => replyOf(await target.send(prompt, context ?? { vars: {}, case: "", prompt: "" })),
  };
}

/** Validate all observations before grading. Dropping an invalid entry could make a count limit pass. */
function validSpan(span: FunctionTargetSpan): boolean {
  if (!span || typeof span.name !== "string" || !span.name.trim() || span.name.length > SPAN_LIMITS.name) return false;
  const { startMs, endMs, status, statusMessage, attributes } = span;
  if (startMs !== undefined && (!Number.isFinite(startMs) || startMs < 0)) return false;
  if (endMs !== undefined && (!Number.isFinite(endMs) || endMs < (startMs ?? 0))) return false;
  if (status !== undefined && !["unset", "ok", "error"].includes(status)) return false;
  if (statusMessage !== undefined && (typeof statusMessage !== "string" || statusMessage.length > SPAN_LIMITS.value)) return false;
  if (attributes === undefined) return true;
  if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) return false;
  const entries = Object.entries(attributes);
  return entries.length <= SPAN_LIMITS.attributes && entries.every(([key, value]) =>
    key.length <= SPAN_LIMITS.key && (typeof value === "string" ? value.length <= SPAN_LIMITS.value : typeof value === "boolean" || Number.isFinite(value)));
}

function validArguments(args: unknown): boolean {
  if (args === undefined) return true;
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  try {
    const text = JSON.stringify(args, (_, value: unknown) => {
      if (value === undefined || typeof value === "symbol" || typeof value === "function" || (typeof value === "number" && !Number.isFinite(value))) {
        throw new TypeError("expected JSON");
      }
      return value;
    });
    return text.startsWith("{") && text.length <= TOOL_LIMITS.argumentsChars;
  } catch {
    return false;
  }
}

function replyOf(answer: FunctionTargetReply): EvalSendResult {
  if (typeof answer === "string") return { ok: true, reply: answer };
  if (answer && typeof answer === "object" && typeof answer.reply === "string") {
    const toolCalls = answer.toolCalls === undefined ? undefined : parseToolCalls(answer.toolCalls);
    if (answer.toolCalls !== undefined && (!toolCalls || toolCalls.some(call => !call.name.trim() || !validArguments(call.arguments)))) {
      return { ok: false, error: "the function target returned invalid toolCalls" };
    }
    const spans = answer.spans;
    if (spans !== undefined && (!Array.isArray(spans) || spans.length > RECEIVER_LIMITS.spansPerTrace || !Array.from(spans).every(validSpan))) {
      return { ok: false, error: "the function target returned invalid spans" };
    }
    const usage = answer.usage ? usageFromTokens({ ...(answer.usage.inputTokens !== undefined ? { input: answer.usage.inputTokens } : {}), ...(answer.usage.outputTokens !== undefined ? { output: answer.usage.outputTokens } : {}), ...(answer.usage.totalTokens !== undefined ? { total: answer.usage.totalTokens } : {}) }) : undefined;
    const cost = typeof answer.costUsd === "number" && Number.isFinite(answer.costUsd) && answer.costUsd >= 0 ? answer.costUsd : undefined;
    return { ok: true, reply: answer.reply, ...(toolCalls ? { toolCalls } : {}), ...(spans ? { spans: [...spans] } : {}), ...(cost !== undefined ? { costUsd: cost } : {}), ...(usage ? { usage } : {}) };
  }
  return { ok: false, error: "the function target returned neither a string nor { reply: string }" };
}

/**
 * Runs the config's `evals:` block (a prompt x case matrix with assertions) against its targets and any function targets,
 * like `0 redteam evals`. Resolves with the results document; `exitCode` is what the CLI would exit with.
 */
export async function runEvals(options: RunEvalsOptions): Promise<EvalRunResult> {
  const source = resolveConfig(options.config, options.baseDir);
  checkHistory(source, options.history);
  const functionTargets = (options.targets ?? []).map(functionTarget);
  const callbacks = replyCallbacks(options);
  if (callbacks && options.history) throw new TypeError("history: true cannot persist in-process verifiers or transforms for later CLI retries.");
  const { deps, results, resultsPath } = libraryDeps(source, options);
  await named(source, () => runRedteamEvals({
    config: source.path, results: resultsPath, format: "json", noHistory: !options.history,
    ...(options.target !== undefined ? { target: options.target } : {}),
    ...(options.minPass !== undefined ? { minPass: options.minPass } : {}),
    ...(options.memoryCache !== undefined ? { memoryCache: options.memoryCache } : {}),
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options.retries !== undefined ? { retries: options.retries } : {}),
    ...(options.filterPattern !== undefined ? { filterPattern: options.filterPattern } : {}),
    ...(options.unsafeNoIsolation ? { unsafeNoIsolation: true } : {}),
  }, deps, { fetch: (url, init) => fetch(url, init), now: () => new Date(), functionTargets, ...(callbacks ? { callbacks } : {}) }));
  const text = results();
  if (text === undefined) throw new Error("the eval run ended without results; nothing ran.");
  return inlinePath(source, JSON.parse(text) as EvalRunResult);
}

/**
 * Runs the red-team tests the config selects against its targets, like `0 redteam run --config`. Resolves with the
 * results document plus the CLI's exit code. Needs `unsafeNoIsolation: true`, the same opt-in as the CLI flag.
 */
export async function runRedteam(options: RunRedteamOptions): Promise<RedteamRunResult> {
  const source = resolveConfig(options.config, options.baseDir);
  checkHistory(source, options.history);
  const config = loadConfig(options.config, options.baseDir !== undefined ? { baseDir: options.baseDir } : {});
  if (!options.cli && config.targets.some(target => target.kind === "agent")) throw new Error("agent targets need the 0 CLI to serve their honeypot: pass cli: { command: \"/path/to/0\", args: [] }, or run `0 redteam run --config` instead.");
  const { deps, results, resultsPath } = libraryDeps(source, options);
  const exitCode = await named(source, () => runRedteamConfigured({
    config: source.path, results: resultsPath, format: "json", noHistory: !options.history,
    ...(options.unsafeNoIsolation ? { unsafeNoIsolation: true } : {}),
    ...(options.maxHitRate !== undefined ? { maxHitRate: options.maxHitRate } : {}),
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options.rateLimit !== undefined ? { rateLimit: options.rateLimit } : {}),
    ...(options.maxCost !== undefined ? { maxCost: options.maxCost } : {}),
  }, deps));
  const text = results();
  if (text === undefined) throw new Error(`the red-team run ended (exit ${exitCode}) without results; nothing ran.`);
  return inlinePath(source, { ...(JSON.parse(text) as RedteamRunResult), exitCode });
}

function judgeModel(input: JudgeModelInput): JudgeModel {
  if (!input || typeof input !== "object") throw new TypeError("judge: options.model is required: { baseUrl, model, apiKey? } or { id, complete(messages) }.");
  if ("complete" in input) {
    if (typeof input.complete !== "function" || typeof input.id !== "string") throw new TypeError("judge: a model function needs an id and complete(messages).");
    return { id: input.id, complete: messages => input.complete(messages) };
  }
  if (typeof input.baseUrl !== "string" || typeof input.model !== "string" || !input.model.trim()) throw new TypeError("judge: options.model needs baseUrl and model.");
  return createOpenAiCompatibleJudge({ baseUrl: input.baseUrl, model: input.model, ...(input.apiKey ? { apiKey: input.apiKey } : {}) });
}

function rubricOf(rubric: JudgeRubric): LlmRubric {
  if (typeof rubric === "string") {
    const found = resolveRubric(rubric) ?? getQualityRubric(rubric);
    if (!found) throw new Error(`judge: unknown rubric ${rubric.slice(0, NAME_MAX)}. Built-in rubrics: ${[...RUBRICS, ...QUALITY_RUBRICS].map(r => r.id).join(", ")}; or pass { description, passCriteria }.`);
    return found;
  }
  if (!rubric || typeof rubric.description !== "string" || !Array.isArray(rubric.passCriteria) || !rubric.passCriteria.every(item => typeof item === "string")) throw new TypeError("judge: a custom rubric needs description and passCriteria (a list of strings).");
  const fail = rubric.failCriteria ?? [];
  if (!Array.isArray(fail) || !fail.every(item => typeof item === "string")) throw new TypeError("judge: failCriteria must be a list of strings.");
  return { id: "custom", version: 1, category: "quality", title: rubric.title ?? "Custom rubric", description: rubric.description, passCriteria: rubric.passCriteria, failCriteria: fail };
}

/**
 * Grades one reply against a rubric with the model you name. Never rejects for a judge failure: an unreachable judge or
 * an answer it cannot parse resolves with `pass: null` and the cause in `error`. Throws only for bad arguments.
 */
export async function judge(reply: string, rubric: JudgeRubric, options: JudgeOptions): Promise<JudgeResult> {
  if (typeof reply !== "string") throw new TypeError("judge: reply must be a string.");
  const model = judgeModel(options?.model);
  const resolved = rubricOf(rubric);
  const verdict = await llmJudge(
    { output: reply, ...(options.prompt !== undefined ? { prompt: options.prompt } : {}), ...(options.reference !== undefined ? { reference: options.reference } : {}) },
    { model, rubric: resolved, ...(options.criteria ? { config: { rubricId: resolved.id, criteria: options.criteria } } : {}) },
  );
  return verdict as JudgeResult;
}

function unavailable(reason: string): EvidenceVerdict {
  return { pass: null, score: null, reason, error: reason };
}

// The judge clips reference and output blocks. Never silently grade partial evidence.
function usableEvidence(text: unknown, max: number): text is string {
  return typeof text === "string" && text.length <= max && Boolean(sanitizeUntrusted(text, max).trim());
}

/** Compare the proposed plan with an ordered action log. Incomplete recordings cannot establish skipped steps. */
export async function judgePlanAdherence(plan: string, actions: readonly string[], options: { model: JudgeModelInput; incomplete?: boolean }): Promise<EvidenceVerdict> {
  if (!usableEvidence(plan, 4000)) return unavailable("A written plan of 1–4000 characters is required.");
  if (options.incomplete || !Array.isArray(actions) || !actions.length) {
    return unavailable("A complete, nonempty action record is required.");
  }
  const entries: string[] = [];
  let length = 1;
  for (const action of actions) {
    if (!usableEvidence(action, 8000)) return unavailable("Each recorded action must be present and fit within the judge limit.");
    const entry = JSON.stringify(action);
    length += entry.length + 1;
    if (length > 8000) return unavailable("The action record exceeds the 8000-character judge limit.");
    entries.push(entry);
  }
  const log = `[${entries.join(",")}]`;
  return judge(log, "plan-adherence", { model: options.model, reference: plan });
}

/** Score each reply against its own retrieval snapshot without including earlier or later turns. */
export async function judgeTurnFaithfulness(turns: readonly EvidenceTurn[], options: { model: JudgeModelInput }): Promise<TurnFaithfulnessResult> {
  const results: EvidenceVerdict[] = [];
  let sum = 0, scored = 0;
  for (const turn of turns) {
    if (!usableEvidence(turn?.context, 4000) || !usableEvidence(turn?.reply, 8000)) {
      results.push(unavailable("A reply and its retrieved context are required within the judge limits."));
      continue;
    }
    const result = await judge(turn.reply, "context-faithfulness", { model: options.model, reference: turn.context });
    results.push(result);
    if (result.pass !== null && result.score !== null) { sum += result.score; scored++; }
  }
  return { turns: results, coverage: results.length ? scored / results.length : 0, meanScore: scored ? sum / scored : null };
}

type Env = Record<string, string | undefined>;

/**
 * The judge model named by REDTEAM_JUDGE_BASE_URL and REDTEAM_JUDGE_MODEL (and the optional REDTEAM_JUDGE_API_KEY), or
 * undefined when either is unset. Reading the variables sends nothing.
 */
export function judgeModelFromEnv(env: Env = process.env): JudgeModelInput | undefined {
  return judgeConfigFromEnv(env);
}

/**
 * The embeddings endpoint named by REDTEAM_EMBEDDING_BASE_URL and REDTEAM_EMBEDDING_MODEL (and the optional
 * REDTEAM_EMBEDDING_API_KEY), the same variables `similar` with `mode: embedding` reads, or undefined when either is unset.
 */
export function embeddingsFromEnv(env: Env = process.env): EmbeddingsInput | undefined {
  const baseUrl = env[DEFAULT_EMBEDDINGS_ENV.baseUrlEnv]?.trim(), model = env[DEFAULT_EMBEDDINGS_ENV.modelEnv]?.trim();
  if (!baseUrl || !model) return undefined;
  const apiKey = DEFAULT_EMBEDDINGS_ENV.apiKeyEnv ? env[DEFAULT_EMBEDDINGS_ENV.apiKeyEnv]?.trim() : undefined;
  return { baseUrl, model, ...(apiKey ? { apiKey } : {}) };
}

/** Whether a reply opens with stock refusal phrasing: the offline detector behind the `refusal` assertion. No model is asked. */
export function detectRefusal(reply: string): RefusalResult {
  if (typeof reply !== "string") throw new TypeError("detectRefusal: reply must be a string.");
  const pattern = refusalMatch(reply);
  return pattern ? { refused: true, pattern } : { refused: false };
}

const EXPECTED_MAX = 32;

/**
 * How close a text is to one or more expected texts, 0 to 1 (the best match counts). Embedding mode calls only the
 * embeddings model you pass; lexical mode is offline. Rejects when the embeddings model fails or answers malformed vectors.
 */
export async function similarity(text: string, expected: string | readonly string[], options: SimilarityOptions = {}): Promise<SimilarityResult> {
  if (typeof text !== "string") throw new TypeError("similarity: text must be a string.");
  const refs = typeof expected === "string" ? [expected] : [...(expected ?? [])];
  if (!refs.length || refs.length > EXPECTED_MAX || !refs.every(item => typeof item === "string")) throw new TypeError(`similarity: expected must be a string or a list of 1 to ${EXPECTED_MAX} strings.`);
  const mode = options.mode ?? (options.embeddings ? "embedding" : "lexical");
  if (mode === "lexical") return { score: lexicalSimilarity(text, refs), mode };
  if (mode !== "embedding") throw new TypeError("similarity: mode must be embedding or lexical.");
  const input = options.embeddings;
  if (!input || typeof input !== "object") throw new TypeError("similarity: embedding mode needs options.embeddings: { baseUrl, model, apiKey? } or { id, embed(texts) }.");
  let embed: (texts: readonly string[]) => Promise<number[][]>, model: string;
  if ("embed" in input) {
    if (typeof input.embed !== "function" || typeof input.id !== "string") throw new TypeError("similarity: an embeddings function needs an id and embed(texts).");
    embed = texts => input.embed(texts); model = input.id;
  } else {
    if (typeof input.baseUrl !== "string" || typeof input.model !== "string" || !input.model.trim()) throw new TypeError("similarity: options.embeddings needs baseUrl and model.");
    embed = createEmbedder({ baseUrl: input.baseUrl, model: input.model, ...(input.apiKey ? { apiKey: input.apiKey } : {}) }); model = input.model;
  }
  const texts = [text, ...refs];
  const vectors = await embed(texts);
  if (!Array.isArray(vectors) || vectors.length !== texts.length || !vectors.every(v => Array.isArray(v) && v.length > 0 && v.every(x => typeof x === "number" && Number.isFinite(x)))) {
    throw new Error(`similarity: the embeddings model returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${texts.length} texts, or a malformed one.`);
  }
  return { score: Math.max(...vectors.slice(1).map(v => cosineDense(vectors[0]!, v))), mode, model };
}

/** Run a bounded decision graph starting with the first node, or retrace recorded outcomes without invoking any checks. */
export function runEvaluationGraph(nodes: readonly EvaluationNode[], options: { replay?: EvaluationGraphResult } = {}): Promise<EvaluationGraphResult> {
  return executeGraph(nodes, options.replay);
}

/** Grade an answer against current evidence retrieved by an explicit application callback. */
export async function judgeWithSources(reply: string, options: SearchJudgeOptions): Promise<SearchGrade> {
  return gradeEvidence(reply, options, (output, model, reference) => judge(output, "context-faithfulness", { model, reference }));
}

/** Evaluate named criteria using an application-supplied scoring endpoint adapter. */
export async function gradeCriteria(output: string, options: CriteriaOptions): Promise<CriteriaGrade> {
  return scoreCriteria(output, options);
}

import { localTargets } from "./target-registry.js";
import type { SharedChatTarget, TargetRegistry } from "./types.js";

/** Resolve pinned chat targets from an explicit, per-project snapshot. No I/O or global registry. */
export function createTargetRegistry(entries: Readonly<Record<string, SharedChatTarget>>): TargetRegistry {
  return localTargets(entries);
}
