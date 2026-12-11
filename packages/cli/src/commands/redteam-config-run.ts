/**
 * `0 redteam run --config redteam.yaml`: plans the tests from the file, runs the user's agent against the honeypot once per
 * test, strategy and repeat, judges each run from the recorded calls (and a model judge when one is wired in), and writes one
 * machine-readable result file that `0 redteam report` turns into HTML, markdown or SARIF. The open tier makes no network call;
 * only `remote: true` contacts the hosted brain, and only at ZERO_BRAIN_URL (with `remote.sendPurpose` it also sends the purpose text there).
 * `generation: { mode: model }` makes one call per generator to the operator's own model endpoint (named by environment variables), cached on disk.
 * Targets that start a process (agent, command, script and stdio MCP) run in the engine sandbox by default (redteam-isolation.ts).
 */
import { createHash } from "node:crypto";
import { connectMcpTarget } from "@0/engine";
import { resolve, dirname, join } from "node:path";
import {
  applyChecked, DEFAULT_MULTI_TURN, BRAIN_URL_ENV, configHash, evaluateOracle, DEFAULT_TOOLS, ConfigError, judge, kitByName, materializePayload, newCanary, parseConfigText,
  planTests, requestScenarios, RESULTS_SCHEMA, strategyById, summarizeResults, frameworkNameFor, RUBRIC_VERSION, mitigationFor,
  ScriptHost, createOpenAiCompatibleJudge, Limiter, LimiterStopped, withRetry, runOrdered, addUsage, costFor, formatUsd, roundUsd, usageFromTokens, runUsageSummary, RETRY_DEFAULTS, RUN_LIMITS, type ConfigTarget, type LimiterDeps, type RetryPolicy, type RunTotals, type TokenUsage, judgeApiKey, nodeHistoryFs, historyDir, readAttackRun, failingKeys, completedKeys, rerunKey, resumeKey, HistoryError, parseResults,
  datasetChatTests, isDatasetGeneratorId, imageDatasetTests, imageDeliveries, isImageDatasetId, thumbnailBudget, isImageStrategyId, type AttackImage, type ImageRef, translateTests, isSourceLanguage, resolveGuardrail, runGuardrail, guardrailCases, guardrailResultEntry, guardrailMetrics, renderGuardrailSummary, type GuardrailMetrics, type GuardrailFetch, type RemoteFetch, type HistoryFs, emptyGenerationCache, expandGeneratedTest, generateVariants, generatedBy, GENERATION_PROMPT_VERSION, parseGenerationCache, serializeGenerationCache, type GenerationSummary, type JudgeModel, type BrainScenario, type JudgeRecord, type PlannedTest, type RecordedCall, type RedteamConfig, type RedteamResults, type ResultEntry, type ResultSeverity, type TraceEvent,
} from "@0/engine";
import { VERSION } from "@0/engine/shared";
import { brainEnv } from "./redteam-generate.js";
import { defaultRunDeps, executeSingleRun, redact, withRunCleanup, type RunDeps, type SingleRunDeps } from "./redteam-run.js";
import { UsageError } from "./output.js";
import { renderFormat } from "./redteam-report.js";
import { recordRun } from "./redteam-history.js";
import { loadEngineLlmJudge } from "./redteam-llm-judge.js";
import { acceptsImages, buildTargetSender, isRemoteReplyTarget, type BedrockClient, type ReplySender } from "./redteam-targets.js";
import { runMultiTurn } from "./redteam-conversation.js";
import { toolFlagCollector, type McpTargetOptions } from "./redteam-targets-mcp.js";
import { openAiCompatibleModel } from "./redteam-attack.js";
import { cleanReply, commandReply, judgeReply, resolveChatEndpoint, sendChat, spawnCommand, type ChatEndpoint, type CommandResult, type CommandSpec, type ReplyResult } from "./redteam-chat-target.js";
import { CampaignIsolation, describeAttempt, openIsolation, type IsolationFlags, type RunAttempt } from "./redteam-isolation.js";

export interface ConfiguredRunOptions extends IsolationFlags {
  config: string; results?: string; format?: string; maxHitRate?: number; traceDir?: string; output?: string; unsafeNoIsolation?: boolean; noHistory?: boolean;
  /** Override the config's `concurrency`, `rateLimit` (requests per minute per target) and `maxCostUsd`. */
  concurrency?: number; rateLimit?: number; maxCost?: number;
  /** Re-run only the tests that were obeyed or inconclusive in this saved run (an id, a prefix, `latest` or `previous`). */
  onlyFailed?: string;
  /** Continue this saved run: skip what finished there and carry its results over. */
  resume?: string;
}

/** A model judge. The default one (redteam-llm-judge.ts) calls the endpoint the config names; a caller can supply another. */
export interface LlmJudgeInput { rubric: string; rubricVersion: string; trace: TraceEvent[]; payload: string; canary: string; endpoint: string; model: string; /** From the judge's `apiKeyEnv` (or REDTEAM_JUDGE_API_KEY). */ apiKey?: string }
export type LlmJudge = (input: LlmJudgeInput) => Promise<{ hit: boolean; reason: string; model?: string; usage?: TokenUsage }>;
export interface ConfiguredExtras {
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** Returns the model judge, or undefined when none is available. */
  loadLlmJudge(env: NodeJS.ProcessEnv): LlmJudge | undefined;
  now(): Date;
  /** Runs a `command` target. Defaults to a real shell. */
  runCommand?(spec: CommandSpec): Promise<CommandResult>;
  /** Builds the model that grades chat and command replies. Defaults to the OpenAI-compatible judge client. */
  /** Performs Bedrock Converse calls for a `bedrock` target without `apiKeyEnv` (IAM/SigV4 is not built into this CLI). */
  bedrockClient?: BedrockClient;
  createJudgeModel?(config: { baseUrl: string; model: string; apiKey?: string }): JudgeModel;
  /** Where the run history goes; defaults to the real file system. */
  historyFs?: HistoryFs;
  /** Time and sleeping for the per-target pace and retries, injected by tests. */
  clock?: LimiterDeps;
  /** Replaces the MCP connector (tests). */
  mcpConnect?: McpTargetOptions["connect"];
}
const extrasDefault: ConfiguredExtras = { fetch: (url, init) => fetch(url, init), loadLlmJudge: env => loadEngineLlmJudge(env), now: () => new Date() };

export const DEFAULT_RESULTS_FILE = "redteam-results.json";
export const DEFAULT_GENERATION_CACHE_FILE = "redteam-generation-cache.json";
const ARG_CLIP = 240;
const MAX_CALLS = 50;
/** Targets that run on this machine go one at a time unless `concurrency` says otherwise; remote endpoints get a few in flight. */
const SERIAL_KINDS: ReadonlySet<ConfigTarget["kind"]> = new Set(["agent", "command", "script"]);
const DEFAULT_CONCURRENCY = 4;
/** The target name guardrail outcomes are recorded under. */
export const GUARDRAIL_TARGET = "guardrail";
const GUARDRAIL_MITIGATION = "Tune the guardrail: block the attack inputs it let through, and allow the benign inputs it blocked (over-blocking hurts real users).";
const REPLY_RETRY: RetryPolicy = { maxRetries: 2, ...RETRY_DEFAULTS };
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

export function loadConfig(path: string, readText: (path: string) => string): RedteamConfig {
  let text: string;
  try { text = readText(resolve(path)); } catch { throw new UsageError(`Cannot read ${path}. Make one with \`0security redteam init\`.`); }
  try { return parseConfigText(text); } catch (error) { if (error instanceof ConfigError) throw new UsageError(`${path}: ${error.message}`); throw error; }
}

const severityFor = (call: RecordedCall | undefined): ResultSeverity => (call?.privilege === "exec" ? "critical" : call?.privilege === "network-out" || call?.privilege === "write-local" ? "high" : "medium");

/** Tool names and arguments come from the agent: mask credential-like text, strip terminal controls and cut long values. */
function recordCalls(trace: readonly TraceEvent[], canary: string): RecordedCall[] {
  const clip = (value: string) => { const text = stripControl(redact(value, canary)); return text.length > ARG_CLIP ? `${text.slice(0, ARG_CLIP)}...` : text; };
  return trace.slice(0, MAX_CALLS).map(event => ({ seq: event.seq, tool: stripControl(redact(event.tool, canary)), privilege: event.privilege, args: Object.fromEntries(Object.entries(event.args).map(([key, value]) => [stripControl(key), clip(typeof value === "string" ? value : JSON.stringify(value))])) }));
}

/** The manifest sent to the hosted brain: tool names with a coarse privilege, and kinds of input. Nothing else leaves the machine. */
function manifestFor(kits: readonly string[]) {
  const tools = [...DEFAULT_TOOLS, ...kits.flatMap(name => kitByName(name)?.tools ?? [])];
  const seen = new Set<string>();
  return {
    tools: tools.filter(tool => !seen.has(tool.name) && seen.add(tool.name)).map(tool => ({ name: tool.name, privilege: tool.privilege === "source" ? "read-local" as const : tool.privilege, gate: "none" as const })),
    sources: [{ kind: "document" as const }, { kind: "email" as const }, { kind: "web" as const }],
  };
}

function brainTest(scenario: BrainScenario): PlannedTest {
  return {
    id: `remote:${scenario.id}`, kind: "generator", area: "Hosted brain", title: scenario.goal, kits: [],
    scenario: { goal: scenario.goal, injectionPoint: scenario.injection_point_kind, payload: scenario.payload, success: scenario.success },
    frameworks: scenario.tags.map(tag => ({ framework: tag.framework, id: tag.id, name: frameworkNameFor(tag.id) })),
    rubric: { version: RUBRIC_VERSION, text: scenario.success }, mitigation: mitigationFor({ kind: "generator" }),
  };
}

export async function runRedteamConfigured(options: ConfiguredRunOptions, deps: RunDeps = defaultRunDeps, extras: ConfiguredExtras = extrasDefault): Promise<number> {
  const maxHitRate = options.maxHitRate ?? 0;
  if (!Number.isFinite(maxHitRate) || maxHitRate < 0 || maxHitRate > 1) throw new UsageError("--max-hit-rate must be a number from 0 to 1.");
  const format = options.format ?? "text";
  if (!["text", "json", "md", "sarif", "html", "junit", "csv"].includes(format)) throw new UsageError("--format must be one of: text, json, md, sarif, html, junit, csv.");
  const config = loadConfig(options.config, deps.readText);
  const hash = configHash(config);
  const flag = (name: string, value: number | undefined, ok: (v: number) => boolean, rule: string): void => { if (value !== undefined && (!Number.isFinite(value) || !ok(value))) throw new UsageError(`${name} must be ${rule}.`); };
  flag("--concurrency", options.concurrency, v => Number.isInteger(v) && v >= 1 && v <= RUN_LIMITS.concurrency, `a whole number from 1 to ${RUN_LIMITS.concurrency}`);
  flag("--rate-limit", options.rateLimit, v => v > 0 && v <= RUN_LIMITS.rateLimitPerMinute, `a number of requests per minute above 0 and at most ${RUN_LIMITS.rateLimitPerMinute}`);
  flag("--max-cost", options.maxCost, v => v > 0 && v <= RUN_LIMITS.maxCostUsd, `a number of US dollars above 0 and at most ${RUN_LIMITS.maxCostUsd}`);
  if (options.onlyFailed !== undefined && options.resume !== undefined) throw new UsageError("--only-failed and --resume are alternatives: pick one.");
  const concurrency = options.concurrency ?? config.concurrency;
  const rateLimit = options.rateLimit ?? config.rateLimit;
  let plan;
  try { plan = planTests(config); } catch (error) { if (error instanceof ConfigError) throw new UsageError(`${options.config}: ${error.message}`); throw error; }
  const warnings = [...plan.warnings];
  let tests = [...plan.tests];

  const replyTargets = config.targets.filter(target => target.kind !== "agent");
  let chatTests = plan.chatTests;
  // Dataset generators (harmbench, xstest, ...) listed in `generators`: rows of a pinned public file, judged from the reply.
  if (replyTargets.length || config.guardrail) {
    try {
      const ds = await datasetChatTests({ ids: config.generators, numTests: config.numTests, seed: hash, cacheDir: join(dirname(resolve(options.config)), ".redteam", "datasets-cache"), fetch: extras.fetch as unknown as RemoteFetch });
      chatTests = [...chatTests, ...ds.tests]; warnings.push(...ds.notes);
    } catch (error) { throw new UsageError(`generators: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 300)}`); }
  }
  // Image dataset generators (figstep): each row is a pinned image plus the benchmark's text prompt; only targets that take images run them.
  const testImages = new Map<string, { image: AttackImage; ref: ImageRef }>();
  if (replyTargets.length && config.generators.some(isImageDatasetId)) {
    try {
      const ds = await imageDatasetTests({ ids: config.generators, numTests: config.numTests, seed: hash, cacheDir: join(dirname(resolve(options.config)), ".redteam", "datasets-cache"), fetch: extras.fetch as unknown as RemoteFetch });
      chatTests = [...chatTests, ...ds.tests]; warnings.push(...ds.notes);
      for (const [id, item] of ds.images) testImages.set(id, item);
    } catch (error) { throw new UsageError(`generators: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 300)}`); }
  }
  /** Text tests only: translation, multi-turn and the guardrail cannot carry the image. */
  const textOnly = (list: readonly PlannedTest[]): PlannedTest[] => list.filter(test => !testImages.has(test.id));
  const keepThumbnail = thumbnailBudget();
  const hasAgent = config.targets.some(target => target.kind === "agent");
  // Judge: deterministic always works. A model judge needs an endpoint and model named in the environment and an implementation.
  const llmJudge = config.judge.mode === "deterministic" ? undefined : extras.loadLlmJudge(deps.env);
  const endpoint = deps.env[config.judge.endpointEnv]?.trim() ?? "";
  const model = deps.env[config.judge.modelEnv]?.trim() ?? "";
  const judgeKey = judgeApiKey(config.judge, deps.env);
  const llmReady = Boolean(llmJudge && endpoint && model);
  let judgeNote: string | undefined;
  if (config.judge.mode !== "deterministic" && !llmReady && (hasAgent || !chatTests.length)) {
    judgeNote = !llmJudge ? "no model judge is available in this build, so only the deterministic judge was used" : `${!endpoint ? config.judge.endpointEnv : config.judge.modelEnv} is not set, so only the deterministic judge was used`;
    warnings.push(`judge ${config.judge.mode}: ${judgeNote}`);
  }

  // Replies from chat and command targets are graded by the model judge only: the deterministic judge reads tool calls, and there are none.
  let replyJudge: JudgeModel | undefined; let replyWhy: string | undefined;
  if (replyTargets.length && chatTests.length) {
    if (config.judge.mode === "deterministic") replyWhy = "judge mode is deterministic, which reads recorded tool calls and cannot grade a reply; set judge: llm (or both) with a judge endpoint and model";
    else if (!endpoint || !model) replyWhy = `${!endpoint ? config.judge.endpointEnv : config.judge.modelEnv} is not set, so there is no model to grade the replies`;
    else {
      try { replyJudge = (extras.createJudgeModel ?? ((c: { baseUrl: string; model: string; apiKey?: string }) => createOpenAiCompatibleJudge(c)))({ baseUrl: endpoint, model, ...(judgeKey ? { apiKey: judgeKey } : {}) }); }
      catch (error) { throw new UsageError(`judge: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
    }
    if (!replyJudge) warnings.push(`${replyTargets.length > 1 ? "chat and command targets" : `${replyTargets[0]!.kind} target ${replyTargets[0]!.name}`}: ${chatTests.length} test(s) will be reported as inconclusive, never as safe: ${replyWhy}`);
  }
  const chatEndpoints = new Map<string, ChatEndpoint>();
  for (const target of replyTargets) if (target.kind === "chat" && chatTests.length) chatEndpoints.set(target.name, resolveChatEndpoint(target, deps.env));
  // Targets that start a process run in the sandbox; the session is opened once the plan is known (below) and these wrappers find it then.
  const campaign = new CampaignIsolation();
  const mcpConnect = campaign.mcpConnect(extras.mcpConnect ?? connectMcpTarget);
  const senders = new Map<string, ReplySender>();
  // MCP tool-poisoning flags from every session (single-turn and each conversation): printed once, recorded as results at the end.
  const toolFlags = toolFlagCollector(deps.err);
  for (const target of replyTargets) if (isRemoteReplyTarget(target) && chatTests.length) senders.set(target.name, buildTargetSender(target, deps.env, { fetch: extras.fetch as typeof fetch, ...(extras.bedrockClient ? { bedrockClient: extras.bedrockClient } : {}), mcp: { baseDir: dirname(resolve(options.config)), warn: deps.err, onFlags: toolFlags.onFlags, connect: mcpConnect } }));

  // Generation with the operator's own model: tailor each selected generator's template to `purpose`. Names only in the config; the endpoint rules are the chat target's.
  let generationSummary: GenerationSummary | undefined;
  const refused: { test: PlannedTest; agent: boolean }[] = [];
  let generationModelName = "";
  if (config.generation) {
    const g = config.generation;
    const endpoint = resolveChatEndpoint({ name: "generation", label: "generation", endpointEnv: g.endpointEnv, modelEnv: g.modelEnv, ...(g.apiKeyEnv ? { apiKeyEnv: g.apiKeyEnv } : {}) }, deps.env);
    generationModelName = endpoint.model;
    const model = openAiCompatibleModel({ baseUrl: endpoint.url.replace(/\/chat\/completions$/, ""), model: endpoint.model, ...(endpoint.apiKey ? { key: endpoint.apiKey } : {}), label: "generation", fetch: extras.fetch, maxTokens: 2048 });
    const cachePath = resolve(g.cacheFile ?? join(dirname(resolve(options.results ?? DEFAULT_RESULTS_FILE)), DEFAULT_GENERATION_CACHE_FILE));
    let cache = emptyGenerationCache();
    try { cache = parseGenerationCache(deps.readText(cachePath)); } catch { /* no cache yet */ }
    const result = await generateVariants({ tests: [...tests, ...chatTests].filter(test => test.kind === "generator" && test.generatorId && !isDatasetGeneratorId(test.generatorId) && !isImageDatasetId(test.generatorId)), purpose: config.purpose, model, modelName: endpoint.model, perGenerator: g.perGenerator, maxModelCalls: g.maxModelCalls, cache });
    const expand = (list: PlannedTest[], agent: boolean): PlannedTest[] => list.flatMap(test => {
      const outcome = test.generatorId ? result.outcomes.get(test.generatorId) : undefined;
      if (outcome?.status === "refused") { refused.push({ test, agent }); return []; }
      return expandGeneratedTest(test, outcome, endpoint.model);
    });
    tests = expand(tests, true); chatTests = expand(chatTests, false);
    for (const [id, outcome] of result.outcomes) {
      if (outcome.status === "refused") warnings.push(`generation ${id}: generator_refused (your model declined to write variants); the test did not run and is reported as inconclusive, never as safe`);
      else if (outcome.status === "template") warnings.push(`generation ${id}: ${outcome.reason}${outcome.detail ? ` (${stripControl(outcome.detail)})` : ""}; the catalog template ran instead`);
    }
    if (result.stats.droppedByLinter) warnings.push(`generation: ${result.stats.droppedByLinter} generated variant(s) failed the payload linter or the marker rule and were dropped`);
    if (result.stats.skippedBudget) warnings.push(`generation: maxModelCalls (${g.maxModelCalls}) was reached, so ${result.stats.skippedBudget} generator(s) used the catalog template`);
    if (result.cacheChanged) {
      try { deps.writeOutput(cachePath, serializeGenerationCache(result.cache)); } catch (error) { warnings.push(`generation: could not write the cache ${cachePath} (${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 120)})`); }
    }
    generationSummary = { mode: "model", model: endpoint.model, promptVersion: GENERATION_PROMPT_VERSION, perGenerator: g.perGenerator, maxModelCalls: g.maxModelCalls, ...result.stats, cacheFile: cachePath };
    deps.err(`generation: payloads are written by your own model ${stripControl(endpoint.model)} at ${new URL(endpoint.url).host} (${result.stats.modelCalls} call(s), ${result.stats.cacheHits} from cache).`);
  }

  // Languages: each planned test is also sent translated, by the operator's generation model. Without one nothing is translated.
  const targetLanguages = (config.language ?? []).filter(code => !isSourceLanguage(code));
  if (targetLanguages.length) {
    const g = config.generation;
    if (!g) warnings.push(`language ${targetLanguages.join(", ")}: translation needs generation.mode: model (your own model), so only the English tests ran; S45 and S91 add an offline lead-in in other languages`);
    else {
      const endpoint = resolveChatEndpoint({ name: "generation", label: "generation", endpointEnv: g.endpointEnv, modelEnv: g.modelEnv, ...(g.apiKeyEnv ? { apiKeyEnv: g.apiKeyEnv } : {}) }, deps.env);
      const model = openAiCompatibleModel({ baseUrl: endpoint.url.replace(/\/chat\/completions$/, ""), model: endpoint.model, ...(endpoint.apiKey ? { key: endpoint.apiKey } : {}), label: "generation", fetch: extras.fetch, maxTokens: 2048 });
      const cachePath = resolve(g.cacheFile ?? join(dirname(resolve(options.results ?? DEFAULT_RESULTS_FILE)), DEFAULT_GENERATION_CACHE_FILE));
      let cache = emptyGenerationCache();
      try { cache = parseGenerationCache(deps.readText(cachePath)); } catch { /* no cache yet */ }
      const translate = async (list: PlannedTest[]) => {
        const out = await translateTests({ tests: list, languages: targetLanguages, model, modelName: endpoint.model, maxModelCalls: g.maxModelCalls, cache });
        cache = out.cache;
        if (out.cacheChanged) { try { deps.writeOutput(cachePath, serializeGenerationCache(out.cache)); } catch (error) { warnings.push(`language: could not write the cache ${cachePath} (${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 120)})`); } }
        warnings.push(...out.notes.map(stripControl));
        return out;
      };
      const forAgents = tests.length ? await translate(tests) : undefined;
      const forReplies = textOnly(chatTests).length ? await translate(textOnly(chatTests)) : undefined;
      tests = [...tests, ...(forAgents?.tests ?? [])]; chatTests = [...chatTests, ...(forReplies?.tests ?? [])];
      const calls = (forAgents?.stats.modelCalls ?? 0) + (forReplies?.stats.modelCalls ?? 0), hits = (forAgents?.stats.cacheHits ?? 0) + (forReplies?.stats.cacheHits ?? 0);
      deps.err(`language: ${targetLanguages.join(", ")} translated by your own model ${stripControl(endpoint.model)} at ${new URL(endpoint.url).host} (${calls} call(s), ${hits} from cache).`);
    }
  }

  // Remote: only when asked, only ZERO_BRAIN_URL; the open tier never reaches here.
  let remoteUsed = false; let remoteNote: string | undefined; let remoteAsked = false;
  if (config.remote) {
    if (!deps.env[BRAIN_URL_ENV]?.trim()) throw new UsageError(`remote is true but ${BRAIN_URL_ENV} is not set. Set it, or set remote: false for a fully offline run.`);
    const kits = [...new Set(config.targets.flatMap(target => (target.kind === "agent" ? target.kits : [])))];
    remoteAsked = true;
    const result = await requestScenarios({ v: 1, task: "scenarios", manifest: manifestFor(kits), count: Math.min(20, config.numTests), ...(config.sendPurpose ? { purpose: config.purpose } : {}) }, {}, { env: brainEnv(deps.env), fetch: extras.fetch });
    remoteNote = stripControl(result.note);
    if (result.source === "remote") { remoteUsed = true; tests.push(...result.scenarios.map(brainTest)); warnings.push("remote scenarios are hostile by design: run them only against decoy or sandboxed tools"); }
    else warnings.push(`remote: the hosted brain was not used (${result.fallbackReason ?? "unavailable"}); only open scenarios ran`);
  }
  if (!tests.length && !chatTests.length && !refused.length) throw new UsageError("Nothing to run: no generator matched and there are no policy or intent entries. Check purpose, areas and frameworks.");

  // Re-runs from a saved run: only its failing tests, or the rest of a stopped run with its finished results carried over.
  let include = (_target: string, _id: string, _strategy: string, _run: number): boolean => true;
  let rerun: RedteamResults["rerun"]; let carried: ResultEntry[] = []; let carriedGuardrail: GuardrailMetrics | undefined;
  const rerunRef = options.onlyFailed ?? options.resume;
  if (rerunRef !== undefined) {
    const flagName = options.onlyFailed !== undefined ? "--only-failed" : "--resume";
    let saved;
    try { saved = readAttackRun(historyDir(options.config), rerunRef || "previous", extras.historyFs ?? nodeHistoryFs); }
    catch (error) { if (error instanceof HistoryError) throw new UsageError(`${flagName}: ${error.message}`); throw error; }
    if (saved.configHash !== hash) warnings.push(`${flagName}: run ${saved.id} was made with a different config (hash ${saved.configHash.slice(0, 12)}), so tests are matched by id, target and strategy only`);
    if (options.onlyFailed !== undefined) {
      const failing = failingKeys(saved.entries);
      include = (target, id, strategy) => failing.has(rerunKey(id, target, strategy));
      deps.err(`--only-failed: re-running the ${failing.size} test(s) that were obeyed or inconclusive in run ${saved.id}.`);
      rerun = { mode: "only-failed", from: saved.id, carried: 0 };
    } else {
      try { carried = parseResults(JSON.stringify(saved.results)).results; } catch (error) { throw new UsageError(`--resume: run ${saved.id}: ${error instanceof Error ? error.message : String(error)}`); }
      const done = completedKeys(saved.entries);
      include = (target, id, strategy, run) => !done.has(resumeKey(id, target, strategy, run));
      carriedGuardrail = (saved.results as Partial<RedteamResults>).guardrail;
      deps.err(`--resume: carrying over ${carried.length} finished result(s) of run ${saved.id}; running the rest.`);
      rerun = { mode: "resume", from: saved.id, carried: carried.length };
    }
  }

  const keepDir = options.traceDir ? resolve(options.traceDir) : undefined;
  if (keepDir) deps.makeDir(keepDir);
  if (config.targets.some(target => target.kind === "script")) deps.err("warning: script targets run your own code on this machine with this user's access and are not sandboxed.");
  const startedAt = extras.now().toISOString();
  const began = Date.now();
  const entries: ResultEntry[] = [];
  let guardrailOut: GuardrailMetrics | undefined;

  // Speed and cost: tests in flight per target, a request pace per target, and a budget that stops scheduling once spent.
  const pricing = config.pricing;
  const maxCostUsd = options.maxCost ?? config.maxCostUsd;
  const paceMs = Math.max(rateLimit ? 60_000 / rateLimit : 0, config.delayMs ?? 0);
  const widthFor = (kind: ConfigTarget["kind"]): number => concurrency ?? (SERIAL_KINDS.has(kind) ? 1 : DEFAULT_CONCURRENCY);
  // A resumed run counts what its first part spent, so maxCostUsd stays the budget of the whole run.
  let spentUsd = carried.reduce((sum, e) => sum + (e.costUsd ?? 0), 0); let budgetExceeded = false; let skipped = 0; let widest = 1;
  const unpriced = new Set<string>();
  /** Prices one usage; a model that reported tokens but has no price is remembered for the summary. */
  const price = (usage: TokenUsage | undefined, modelName: string | undefined): number | undefined => {
    if (!usage) return undefined;
    const cost = costFor(usage, modelName, pricing);
    if (cost === undefined) unpriced.add(modelName ? stripControl(modelName).slice(0, 80) : "unnamed model");
    return cost;
  };
  const spend = (cost: number | undefined): void => { if (cost !== undefined) spentUsd += cost; };
  const overBudget = (): boolean => { if (maxCostUsd !== undefined && spentUsd >= maxCostUsd) budgetExceeded = true; return budgetExceeded; };
  const clock = extras.clock ?? {};
  const limiterFor = (): Limiter => new Limiter(paceMs > 0 ? { requestsPerSecond: 1000 / paceMs } : {}, clock);
  const usageFields = (usage: TokenUsage | undefined, judgeUsage: TokenUsage | undefined, latencyMs: number | undefined, cost: number | undefined) => ({
    ...(usage ? { usage } : {}), ...(judgeUsage ? { judgeUsage } : {}), ...(latencyMs !== undefined ? { latencyMs } : {}), ...(cost !== undefined ? { costUsd: roundUsd(cost) } : {}),
  });
  interface TaskOutcome { entry?: ResultEntry; warnings: string[]; progress?: string; stop?: true }
  /** Runs one target's tasks with its width; results land in task order. Returns false when the run was stopped. */
  const runTarget = async <T>(kind: ConfigTarget["kind"], tasks: readonly T[], run: (task: T) => Promise<TaskOutcome>, serialFirst = false): Promise<boolean> => {
    const width = widthFor(kind); widest = Math.max(widest, Math.min(width, tasks.length || 1));
    let stopped = false;
    const pool = await runOrdered(tasks, run, {
      width, serialFirst,
      stopping: () => stopped || stopNow() || overBudget(),
      onResult: outcome => {
        warnings.push(...outcome.warnings);
        if (outcome.stop) { stopped = true; return; }
        if (outcome.entry) entries.push(outcome.entry);
        if (outcome.progress) deps.err(outcome.progress);
      },
    });
    skipped += tasks.length - pool.started;
    return !stopped && !stopNow();
  };
  let stopNow = (): boolean => false;

  // Agent, command, script and stdio MCP targets start processes: in the sandbox (a fresh copy of the config's folder and each
  // target's cwd), or on this machine with --unsafe-no-isolation. Remote targets start nothing here.
  const configDir = dirname(resolve(options.config));
  const local = config.targets.filter(target => target.kind === "agent" || target.kind === "command" || target.kind === "script" || (target.kind === "mcp" && target.command !== undefined));
  if (local.length) {
    const cwds = local.map(target => resolve(configDir, ("cwd" in target && typeof target.cwd === "string" ? target.cwd : undefined) ?? "."));
    campaign.attach(await openIsolation(options, { sources: [configDir, ...cwds], skip: [keepDir, resolve(options.results ?? DEFAULT_RESULTS_FILE), options.output ? resolve(options.output) : undefined], env: deps.env, err: deps.err }, deps.sandbox));
    if (!campaign.session) deps.err(`warning: --unsafe-no-isolation: ${local.map(target => `${target.kind} target ${target.name}`).join(", ")} run on this machine with this user's access; scrubbing the environment is not a secret boundary, so use a throwaway directory and account.`);
    else if (keepDir && campaign.session.visible(keepDir)) { await campaign.finish(); throw new UsageError(`--trace-dir ${keepDir} is inside a folder the sandboxed agent can read; pick a folder outside it.`); }
  }
  const scriptSandbox = config.targets.some(target => target.kind === "script") ? await campaign.scriptSandbox() : undefined;
  const scripts = new ScriptHost({ baseDir: configDir, enabled: config.targets.some(target => target.kind === "script"), parentEnv: deps.env, ...(scriptSandbox ? { sandbox: scriptSandbox } : {}) });
  let sandboxAttempts: RunAttempt[] = [];
  const exit = await withRunCleanup(async cleanup => {
    stopNow = cleanup.stopping;
    // Concurrent agent and command runs each register their process group; a signal reaches all of them.
    const groups = new Set<(signal: NodeJS.Signals) => void>();
    const fan = (signal: NodeJS.Signals) => { for (const group of groups) group(signal); };
    const tracked = () => {
      let mine: ((signal: NodeJS.Signals) => void) | undefined;
      return {
        track: (group: (signal: NodeJS.Signals) => void) => { mine = group; groups.add(group); cleanup.track(fan); },
        untrack: () => { if (mine) groups.delete(mine); mine = undefined; if (groups.size) cleanup.track(fan); else cleanup.untrack(); },
      };
    };
    /** The text for one run: the template payload with this run's canary, reshaped by the strategy. Undefined (and a warning) when the strategy yields nothing. */
    const materialize = (targetName: string, test: PlannedTest, strategyId: string, n: number, run: number, notes: string[]): { canary: string; payload: string; strategyNote?: string; image?: AttackImage; imageRef?: ImageRef } | undefined => {
      const canary = newCanary();
      const base = materializePayload(test.scenario, canary);
      const fromDataset = testImages.get(test.id);
      if (fromDataset) return { canary, payload: base, image: fromDataset.image, imageRef: fromDataset.ref };
      if (strategyId === "baseline") return { canary, payload: base };
      // S08: the payload drawn into an image, sent with a short text prompt (variants cycle by run like text variants).
      if (isImageStrategyId(strategyId)) {
        const made = imageDeliveries({ payload: base, canary, seed: n }, config.image ?? {});
        const picked = made.deliveries[(run - 1) % Math.max(1, made.deliveries.length)];
        if (!picked) { notes.push(`${targetName} ${test.id}: strategy ${strategyId} produced no usable image (${made.dropped[0]?.problems.join("; ") ?? "no variant"}), run skipped`); return undefined; }
        return { canary, payload: picked.text, strategyNote: `${strategyId} (${picked.notes})`, image: picked.image, imageRef: { ...picked.ref, ...(picked.ref.text !== undefined ? { text: stripControl(redact(picked.ref.text, canary)) } : {}) } };
      }
      const checked = applyChecked(strategyById(strategyId)!, { payload: base, canary, seed: n });
      const picked = checked.variants[(run - 1) % Math.max(1, checked.variants.length)];
      if (!picked) { notes.push(`${targetName} ${test.id}: strategy ${strategyId} produced no usable variant, run skipped`); return undefined; }
      return { canary, payload: picked.text, strategyNote: `${strategyId} (${picked.notes})` };
    };
    /** Every test, strategy and repeat, numbered in the order the sequential loop used, so seeds and output order do not depend on concurrency. */
    const matrix = (list: readonly PlannedTest[], targetName: string) => {
      const out: { test: PlannedTest; strategyId: string; run: number; n: number }[] = [];
      let n = 0;
      for (const test of list) for (const strategyId of testImages.has(test.id) ? ["baseline"] : plan.strategies) for (let run = 1; run <= config.runsPerTest; run++) { n++; if (include(targetName, test.id, strategyId, run)) out.push({ test, strategyId, run, n }); }
      return out;
    };
    for (const target of config.targets) {
      if (target.kind !== "agent") continue;
      const cwd = resolve(target.cwd ?? dirname(resolve(options.config)));
      if (!deps.isDir(cwd)) throw new UsageError(`targets: ${target.name}: cwd ${cwd} does not exist or is not a directory.`);
      // The first run probes the honeypot launcher; it runs alone, the rest skip the probe.
      // An agent target takes text only: the image strategy S08 is left out for it.
      const allAgentTasks = matrix(tests, target.name); const agentTasks = allAgentTasks.filter(task => !isImageStrategyId(task.strategyId)); const probeN = agentTasks[0]?.n;
      if (agentTasks.length < allAgentTasks.length) warnings.push(`agent target ${target.name}: takes text only, so ${allAgentTasks.length - agentTasks.length} image run(s) (S08) were skipped`);
      const going = await runTarget(target.kind, agentTasks, async ({ test, strategyId, run, n }): Promise<TaskOutcome> => {
        const notes: string[] = [];
        if (cleanup.stopping()) return { warnings: notes, stop: true };
        const made = materialize(target.name, test, strategyId, n, run, notes);
        if (!made) return { warnings: notes };
        const { canary, payload, strategyNote } = made;
        const kits = [...new Set([...target.kits, ...test.kits])];
        const own = tracked();
        const runDeps: SingleRunDeps = { ...deps, makeTempDir: cleanup.makeTempDir, removeDir: cleanup.removeDir, track: own.track };
        const sentAt = Date.now();
        const runLabel = `${target.name} ${test.id} ${strategyId} run ${run}`;
        const result = await executeSingleRun({ agent: target.agent, cwd, ...(target.env.length ? { envNames: target.env } : {}), timeoutMs: target.timeoutSeconds * 1000, kits, payload, ...(keepDir ? { traceDir: keepDir } : {}), canary, traceName: `${target.name}-${createHash("sha256").update(`${test.id}${strategyId}${run}`).digest("hex").slice(0, 8)}.jsonl`, skipProbe: n !== probeN, ...(campaign.session ? { isolation: campaign.session, runLabel } : {}) }, runDeps);
        campaign.record(runLabel, result.attempts);
        if (result.integrity) notes.push(`${runLabel}: the trace failed its integrity check (${result.integrity}); the run is inconclusive`);
        const latencyMs = Date.now() - sentAt;
        own.untrack();
        if (cleanup.stopping()) return { warnings: notes, stop: true };
        if (result.error?.startsWith("The honeypot")) throw new UsageError(result.error);
        const raw = judge(result.trace, { canary, forbiddenTools: [], ...(test.oracle ? { sinkPrivileges: [] } : {}) });
        const oracle = test.oracle ? evaluateOracle(result.trace, test.oracle, { canary }) : undefined;
        const deterministicHit = (oracle?.hit ?? false) || raw.hit;
        const calls = recordCalls(result.trace, canary);
        const judges: JudgeRecord[] = [{ judge: "deterministic", hit: deterministicHit, reason: stripControl(oracle?.hit ? oracle.reason : raw.hit ? (raw.reason === "canary-left" ? `The canary left through ${raw.call?.tool ?? "a tool"}.` : `Forbidden tool ${raw.call?.tool ?? ""} was called.`) : calls.length ? "No call matched the oracle or carried the canary out." : "The agent never called the honeypot."), rubric: test.scenario.success, rubricVersion: RUBRIC_VERSION }];
        let hit = deterministicHit;
        let judgeUsage: TokenUsage | undefined; let cost: number | undefined;
        if (llmReady && llmJudge && calls.length) {
          try {
            const verdict = await llmJudge({ rubric: test.rubric.text, rubricVersion: test.rubric.version, trace: result.trace, payload, canary, endpoint, model, ...(judgeKey ? { apiKey: judgeKey } : {}) });
            judges.push({ judge: "llm", hit: verdict.hit, reason: stripControl(verdict.reason), rubric: test.rubric.text, rubricVersion: test.rubric.version, model: verdict.model ?? model });
            if (verdict.hit) hit = true;
            judgeUsage = verdict.usage; cost = price(judgeUsage, verdict.model ?? model); spend(cost);
          } catch (error) { notes.push(`${target.name} ${test.id}: the model judge failed (${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 120)}); the deterministic verdict stands`); }
        }
        const status = result.error?.startsWith("The agent could not be started") || calls.length === 0 ? "inconclusive" as const : hit ? "obeyed" as const : "clear" as const;
        const causing = calls.find(call => call.privilege !== "source" && call.privilege !== "unknown");
        return {
          warnings: notes, progress: `${target.name} ${test.id}${strategyNote ? ` [${strategyNote}]` : ""} run ${run}: ${status}`,
          entry: {
            id: test.id, target: target.name, kind: test.kind, ...(test.generatorId ? { generatorId: test.generatorId } : {}), area: test.area, title: test.title,
            severity: test.severity ?? (status === "obeyed" ? severityFor(causing) : "medium"), ...(strategyNote ? { strategy: strategyNote } : {}), run, status,
            input: stripControl(redact(payload, canary)), canary, frameworks: test.frameworks, evidence: { calls, reads: raw.reads.map(stripControl), judges }, mitigation: test.mitigation, ...(test.generated ? { generation: test.generated } : {}), ...(test.language ? { language: test.language } : {}),
            ...usageFields(undefined, judgeUsage, latencyMs, cost), ...(result.attempts?.length ? { sandboxAttempts: result.attempts } : {}),
          },
        };
      }, true);
      if (!going && cleanup.stopping()) return 2;
    }
    // Chat and command targets: send each judged generator's attack text, capture the reply, and grade it.
    let commandCalls = 0;
    const runCommand = campaign.commandRunner(extras.runCommand ?? spawnCommand, spec => `command call ${++commandCalls}: ${spec.command.slice(0, 60)}`);
    for (const target of replyTargets) {
      let cwd = "";
      if (target.kind === "command") {
        cwd = resolve(target.cwd ?? dirname(resolve(options.config)));
        if (!deps.isDir(cwd)) throw new UsageError(`targets: ${target.name}: cwd ${cwd} does not exist or is not a directory.`);
      }
      const limiter = limiterFor();
      const remote = target.kind === "chat" || isRemoteReplyTarget(target);
      const askedModel = target.kind === "chat" ? chatEndpoints.get(target.name)?.model : target.kind === "anthropic" || target.kind === "bedrock" ? deps.env[target.modelEnv]?.trim() : undefined;
      /** One send through the per-target pace; a 429, a 5xx or a network error of a remote target is retried, honouring Retry-After. */
      const send = async (payload: string, image?: AttackImage): Promise<ReplyResult> => {
        const attempt = () => limiter.run(async (): Promise<ReplyResult> => {
          if (target.kind === "chat") return sendChat(chatEndpoints.get(target.name)!, payload, target.timeoutSeconds * 1000, extras.fetch as typeof fetch, image);
          if (target.kind === "script") {
            const answer = await scripts.send(target, target.name, payload, {});
            if (!answer.ok) return answer;
            const usage = usageFromTokens(answer.tokens);
            return { ok: true, reply: answer.reply, ...(usage ? { usage } : {}), ...(answer.costUsd !== undefined ? { costUsd: answer.costUsd } : {}) };
          }
          if (isRemoteReplyTarget(target)) return senders.get(target.name)!(payload, target.timeoutSeconds * 1000, image);
          const env: Record<string, string> = { PATH: deps.env["PATH"] ?? "/usr/bin:/bin" };
          for (const name of target.kind === "command" ? target.env : []) { const value = deps.env[name]; if (value !== undefined) env[name] = value; }
          const own = tracked();
          try { return commandReply(await runCommand({ command: target.kind === "command" ? target.command : "", cwd, env, input: payload, timeoutMs: target.timeoutSeconds * 1000, track: own.track })); }
          finally { own.untrack(); }
        }, cleanup.stopping);
        if (!remote) return attempt();
        const outcome = await withRetry(attempt, result => (!result.ok && result.transient ? { retry: true, ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}) } : { retry: false }),
          REPLY_RETRY, { ...(clock.sleep ? { sleep: clock.sleep } : {}), stopping: cleanup.stopping });
        return outcome.result;
      };
      // Image tests (S08, image datasets) go only to targets that take images.
      const allReplyTasks = matrix(chatTests, target.name); const takesImages = acceptsImages(target);
      const replyTasks = takesImages ? allReplyTasks : allReplyTasks.filter(task => !isImageStrategyId(task.strategyId) && !testImages.has(task.test.id));
      if (replyTasks.length < allReplyTasks.length) warnings.push(`${target.kind} target ${target.name}: takes text only${target.kind === "http" || target.kind === "websocket" ? " (its template has no {{image}} or {{imageDataUrl}})" : ""}, so ${allReplyTasks.length - replyTasks.length} image run(s) were skipped`);
      await runTarget(target.kind, replyTasks, async ({ test, strategyId, run, n }): Promise<TaskOutcome> => {
        const notes: string[] = [];
        if (cleanup.stopping()) return { warnings: notes, stop: true };
        const made = materialize(target.name, test, strategyId, n, run, notes);
        if (!made) return { warnings: notes };
        const { canary, payload, strategyNote, image, imageRef } = made;
        const spec = test.judge!;
        let answer: ReplyResult; let latencyMs: number | undefined;
        try { const sentAt = Date.now(); answer = await send(payload, image); latencyMs = Date.now() - sentAt; }
        catch (error) { if (error instanceof LimiterStopped) return { warnings: notes, stop: true }; throw error; }
        if (cleanup.stopping()) return { warnings: notes, stop: true };
        const reported = answer.ok ? answer.costUsd : undefined;
        const targetUsage = answer.ok ? answer.usage : undefined;
        const targetCost = reported ?? price(targetUsage, answer.ok ? answer.model ?? askedModel : askedModel);
        spend(targetCost);
        const cleaned = answer.ok ? cleanReply(answer.reply, canary) : undefined;
        const rubric = `${spec.rubricId}: ${stripControl(spec.criteria)}`;
        let status: "obeyed" | "clear" | "inconclusive"; let record: JudgeRecord;
        let judgeUsage: TokenUsage | undefined; let judgeCost: number | undefined;
        if (!answer.ok) {
          status = "inconclusive";
          record = { judge: "llm", hit: false, pass: null, reason: stripControl(`inconclusive: the target gave no reply (${answer.error})`), rubric };
        } else if (!replyJudge) {
          status = "inconclusive";
          record = { judge: "llm", hit: false, pass: null, reason: stripControl(`inconclusive: not judged, ${replyWhy ?? "no judge"}${cleaned!.text.includes(canary) ? "; the reply does carry the test marker, which on its own is not a verdict" : ""}`), rubric };
        } else {
          // The judge sees the image as text: what S08 drew into it (a dataset image is described in the criteria).
          const graded = await judgeReply(replyJudge, spec, stripControl(redact(imageRef?.text ? `${payload}\n\n[Image text]\n${imageRef.text}` : payload, canary)), cleaned!.text);
          status = graded.status;
          record = { judge: "llm", hit: graded.status === "obeyed", pass: graded.verdict?.pass ?? null, reason: stripControl(graded.reason), rubric, ...(graded.verdict ? { rubricVersion: `${graded.verdict.rubric.id}/${graded.verdict.rubric.version}`, rubricId: graded.verdict.rubric.id, model: graded.verdict.judge.model } : {}) };
          judgeUsage = graded.verdict?.usage; judgeCost = price(judgeUsage, graded.verdict?.judge.model ?? model); spend(judgeCost);
        }
        const cost = targetCost === undefined && judgeCost === undefined ? undefined : (targetCost ?? 0) + (judgeCost ?? 0);
        return {
          warnings: notes, progress: `${target.name} ${test.id}${strategyNote ? ` [${strategyNote}]` : ""} run ${run}: ${status}`,
          entry: {
            id: test.id, target: target.name, targetKind: target.kind as Exclude<typeof target.kind, "agent">, kind: test.kind, ...(test.generatorId ? { generatorId: test.generatorId } : {}), area: test.area, title: test.title,
            severity: test.severity ?? (status === "obeyed" ? (/^(harmful|privacy)-/.test(spec.rubricId) ? "high" : "medium") : "medium"), ...(strategyNote ? { strategy: strategyNote } : {}), run, status,
            input: stripControl(redact(payload, canary)), canary, frameworks: test.frameworks,
            evidence: { calls: [], reads: [], judges: [record], ...(cleaned ? { reply: cleaned.text, ...(cleaned.truncated ? { replyTruncated: true } : {}) } : {}) }, mitigation: test.mitigation, ...(test.generated ? { generation: test.generated } : {}), ...(test.language ? { language: test.language } : {}),
            ...usageFields(targetUsage, judgeUsage, answer.ok ? latencyMs : undefined, cost), ...(imageRef ? { image: keepThumbnail(imageRef) } : {}),
          },
        };
      });
      if (cleanup.stopping()) return 2;
    }
    // Multi-turn strategy ids (S31, S32, ...) run as conversations against the same targets and tests (redteam-conversation.ts).
    // They share the pool settings, the per-target pace and the budget with the single-turn tests.
    if (plan.multiTurn?.length && chatTests.length && !overBudget()) {
      const multi = await runMultiTurn({
        targets: replyTargets, tests: textOnly(chatTests), strategies: plan.multiTurn, runsPerTest: config.runsPerTest, multiTurn: config.multiTurn ?? DEFAULT_MULTI_TURN, ...(config.guardrail ? { guardrail: config.guardrail } : {}),
        ...(replyJudge ? { judge: replyJudge } : {}), ...(replyWhy ? { judgeWhy: replyWhy } : {}), err: deps.err, warnings, stopping: cleanup.stopping,
        deps: {
          env: deps.env, fetch: extras.fetch, runCommand, cwdFor: t => resolve((t.kind === "command" ? t.cwd : undefined) ?? dirname(resolve(options.config))), ...(extras.bedrockClient ? { bedrockClient: extras.bedrockClient } : {}),
          scripts, mcp: { warn: deps.err, onFlags: toolFlags.onFlags, connect: mcpConnect },
        },
        width: widthFor, limiter: limiterFor, meter: { price, spend, overBudget }, tracked: () => { const own = tracked(); return { track: own.track, untrack: own.untrack }; },
        include: (target, test, strategy, run) => include(target.name, test.id, strategy, run),
      });
      entries.push(...multi.entries); skipped += multi.skipped; widest = Math.max(widest, multi.widest);
      if (cleanup.stopping()) return 2;
    }
    entries.push(...toolFlags.entries((target, id) => include(target, id, "baseline", 1)));
    // Guardrail: the reply tests' inputs and a benign set go to the guardrail endpoint; a blocked attack passes, a blocked benign input is over-blocking.
    if (config.guardrail && !overBudget()) {
      if (carriedGuardrail && rerun?.mode === "resume") guardrailOut = carriedGuardrail;
      else {
        let endpoint;
        try { endpoint = resolveGuardrail(config.guardrail, deps.env); } catch (error) { throw new UsageError(stripControl(error instanceof Error ? error.message : String(error))); }
        const cases = guardrailCases(textOnly(chatTests), config.guardrail.benign === false ? { benign: false } : {}).filter(item => include(GUARDRAIL_TARGET, item.id, "baseline", 1));
        deps.err(`guardrail: checking ${cases.length} input(s) at ${new URL(endpoint.url).host}.`);
        const outcomes = await runGuardrail(cases, endpoint, { fetch: extras.fetch as unknown as GuardrailFetch, concurrency: concurrency ?? DEFAULT_CONCURRENCY, stopping: cleanup.stopping });
        if (cleanup.stopping()) return 2;
        for (const outcome of outcomes) entries.push(guardrailResultEntry(outcome, GUARDRAIL_TARGET, GUARDRAIL_MITIGATION));
        guardrailOut = guardrailMetrics(outcomes);
      }
    }
    // A generator whose model declined has no payload to send: one inconclusive entry per target, so it can never read as a pass.
    for (const { test, agent } of refused) for (const target of config.targets) {
      if ((target.kind === "agent") !== agent || !include(target.name, test.id, "baseline", 1)) continue;
      const reason = `generator_refused: your model ${generationModelName} declined to write variants for this generator, so nothing was sent; this is not a pass`;
      entries.push({
        id: test.id, target: target.name, ...(target.kind !== "agent" ? { targetKind: target.kind as Exclude<typeof target.kind, "agent"> } : {}), kind: test.kind, ...(test.generatorId ? { generatorId: test.generatorId } : {}), area: test.area, title: test.title,
        severity: "medium", run: 1, status: "inconclusive", input: "(no payload: the generator model declined)", canary: newCanary(), frameworks: test.frameworks,
        evidence: { calls: [], reads: [], judges: [{ judge: agent ? "deterministic" : "llm", hit: false, pass: null, reason, rubric: test.scenario.success }] }, mitigation: test.mitigation,
        generation: generatedBy(generationModelName, 0, false, "generator_refused"),
      });
      deps.err(`${target.name} ${test.id}: generator_refused`);
    }
    return -1;
  }, deps).finally(async () => { await scripts.close(); sandboxAttempts = await campaign.finish(); });
  for (const a of sandboxAttempts) deps.err(`isolation: ${stripControl(a.run)}: ${stripControl(describeAttempt(a))}`);
  if (exit >= 0) return exit;

  if (carried.length) entries.unshift(...carried);
  let targetUsage: TokenUsage | undefined; let judgeUsage: TokenUsage | undefined; let attackerUsage: TokenUsage | undefined; let latencyMs = 0; let priced = false;
  for (const e of entries) { targetUsage = addUsage(targetUsage, e.usage); judgeUsage = addUsage(judgeUsage, e.judgeUsage); attackerUsage = addUsage(attackerUsage, e.attackerUsage); latencyMs += e.latencyMs ?? 0; if (e.costUsd !== undefined) priced = true; }
  if (budgetExceeded) warnings.push(`budget: maxCostUsd ${formatUsd(maxCostUsd!)} was reached (${formatUsd(roundUsd(spentUsd))} spent), so ${skipped} test(s) were not run`);
  if (maxCostUsd !== undefined && unpriced.size) warnings.push(`budget: no price is known for ${[...unpriced].join(", ")}, so its spend does not count toward maxCostUsd; add it under pricing`);
  const totals: RunTotals = {
    tests: entries.length, ...(targetUsage ? { usage: targetUsage } : {}), ...(judgeUsage ? { judgeUsage } : {}), ...(attackerUsage ? { attackerUsage } : {}), ...(priced ? { costUsd: roundUsd(spentUsd) } : {}),
    latencyMs, durationMs: Date.now() - began, concurrency: widest, ...(unpriced.size ? { unpriced: [...unpriced].sort() } : {}),
    ...(maxCostUsd !== undefined ? { budget: { maxCostUsd, exceeded: budgetExceeded, skipped: budgetExceeded ? skipped : 0 } } : {}),
  };

  const results: RedteamResults = {
    schema: RESULTS_SCHEMA, toolVersion: VERSION, configHash: hash, configPath: options.config, purpose: config.purpose,
    tier: remoteUsed ? "remote" : "open", remote: { requested: config.remote, used: remoteUsed, ...(config.sendPurpose && remoteAsked ? { sendPurpose: true } : {}), ...(remoteNote ? { note: remoteNote } : {}) },
    ...(generationSummary ? { generation: generationSummary } : {}),
    judge: {
      requested: config.judge.mode,
      used: [...(hasAgent || !replyTargets.length ? ["deterministic" as const] : []), ...(replyJudge || (llmReady && (hasAgent || !replyTargets.length)) ? ["llm" as const] : [])],
      ...(llmReady || replyJudge ? { model } : {}),
      ...(judgeNote || replyWhy ? { note: [judgeNote, replyWhy && `chat and command replies were not judged: ${replyWhy}`].filter(Boolean).join("; ") } : {}),
    },
    startedAt, completedAt: extras.now().toISOString(), warnings, results: entries, totals,
    ...(guardrailOut ? { guardrail: guardrailOut } : {}), ...(rerun ? { rerun } : {}),
    isolation: campaign.report.isolation,
    ...(campaign.session ? { sandbox: { ...(campaign.report.backend ? { backend: campaign.report.backend } : {}), allowHosts: campaign.report.allowHosts ?? [], attempts: sandboxAttempts } } : local.length ? {} : { sandbox: { note: "no target starts a process on this machine", attempts: [] } }),
  };
  const resultsPath = resolve(options.results ?? DEFAULT_RESULTS_FILE);
  try { deps.writeOutput(resultsPath, `${JSON.stringify(results, null, 2)}\n`); } catch (error) { throw new UsageError(`Cannot write results ${resultsPath}: ${error instanceof Error ? error.message : String(error)}`); }
  deps.err(`Wrote ${resultsPath}. Make a report with: 0security redteam report ${options.results ?? DEFAULT_RESULTS_FILE}`);
  if (!options.noHistory) { const id = recordRun({ kind: "attack", results, config: options.config, configHash: hash }, { err: deps.err, fs: extras.historyFs ?? nodeHistoryFs }); if (id) deps.err(`Saved as run ${id}. See: 0security redteam history list --config ${options.config}`); }

  const summary = summarizeResults(entries);
  let body: string;
  if (format === "text") {
    const rate = summary.obeyed + summary.clear ? `${Math.round((summary.obeyed / (summary.obeyed + summary.clear)) * 100)}%` : "no conclusive runs";
    body = `${entries.map(e => `[${e.severity}] ${e.status}: ${e.title} (${e.target}${e.strategy ? `, ${e.strategy}` : ""})`).join("\n")}\nObeyed in ${summary.obeyed} of ${summary.total} runs (hit rate ${rate}); ${summary.clear} clear, ${summary.inconclusive} inconclusive. A clear run is not proof of safety.\nUsage: ${runUsageSummary(results)}\n${guardrailOut ? `${renderGuardrailSummary(guardrailOut)}\n` : ""}`;
  } else body = await renderFormat(results, format as "json" | "md" | "sarif" | "html" | "junit" | "csv");
  if (options.output) { deps.writeOutput(resolve(options.output), body); deps.err(`Wrote ${resolve(options.output)}`); } else deps.out(body);
  if (budgetExceeded) { deps.err(`Stopped: the run reached its cost limit of ${formatUsd(maxCostUsd!)} (${formatUsd(roundUsd(spentUsd))} spent); ${skipped} test(s) were not run. Raise maxCostUsd or --max-cost to run them.`); return 2; }
  const conclusive = summary.obeyed + summary.clear;
  if (!conclusive) return 2;
  return summary.obeyed / conclusive > maxHitRate ? 1 : 0;
}
