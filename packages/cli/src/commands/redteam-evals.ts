/**
 * `0 redteam evals --config redteam.yaml`: runs the prompt x case matrix from the config's `evals:` block against every chat, http,
 * anthropic, bedrock and command target (or the ones named by --target and --filter-targets), checks each reply against the case's assertions, and writes a
 * `0.redteam.eval.v1` results file. The logic lives in the engine (redteam/prompt-eval); this file only wires the target senders and the
 * model judge exactly as `redteam run --config` does. A reply that never came, a missing judge and an unreported cost are inconclusive
 * (exit 2), never a pass. Agent targets are refused: they need the honeypot and the red-team run.
 *
 * Execution (concurrency, per-target rate limit, retries, response cache, repeats) is off by default; see redteam-evals-exec.ts.
 * Ad-hoc inputs (--model-outputs, --var, --prompt, --prompt-prefix/--prompt-suffix, --target-config, --tests) are read in
 * redteam-evals-adhoc.ts. With --model-outputs no target is called: the recorded replies are graded on this machine.
 *
 * Tools: a case's `tools:` (else a chat or anthropic target's) go with the prompt in the request's `tools` field, and those two senders
 * return the model's tool calls for is-valid-function-call and tool-call-f1; the other kinds report none (those checks are inconclusive).
 *
 * Outbound: one request per cell (one per turn for a case with `turns`) to the endpoint a target names in its environment variables, and, for model-graded assertions only (llm-rubric, agent-rubric,
 * factuality, answer-relevance, context-faithfulness, context-relevance, context-recall, conversation-relevance, g-eval, model-graded-closedqa, select-best), judge requests to the endpoint the config's judge names, and, for
 * `similar` with `mode: embedding` only, one request to the operator's own embeddings endpoint (the variables `evals.embeddings` names), and,
 * for the opt-in `webhook`, `moderation` and `classifier` assertions only, one request per assertion and cell to the URL the variable
 * that assertion names holds (the `redteam-evals` entry in scripts/egress-inventory.json).
 * `-o sheets://<id>[/<tab>]` only: the result table is written to that Google spreadsheet (`redteam-eval-sheets-output`).
 */
import { resolve, dirname } from "node:path";
import { judgeAuth } from "./redteam-targets-vertex.js";
import { assertionHelp, compareEvalBaseline, createDiskJudgeCache, defaultJudgeCacheDir, judgeCacheEnabled, MAX_JUDGE_SAMPLES, parseEvalBaseline, toEvalBaseline, type JudgeVerdictCache, REPEAT_MAX, CaseGeneratorError, expandCaseGenerators, mcpStartsProcess, requestTransformUsesScript, connectMcpTarget, buildResults, googleSheetsToken, isSheetsDestination, parseSheetsDestination, SheetsError, tabularRows, writeSheet, loadWorkspace, createEmbedder, createOpenAiCompatibleJudge, EXTERNAL_TYPES, type ExternalGraders, nodeHistoryFs, configHash, DEFAULT_EMBEDDINGS_ENV, JUDGE_API_KEY_ENV, judgeFromModel, evalResultsToSuites, renderEvalXml, renderEvalHtml, renderEvalReport, renderTabular, runEvals, ScriptHost, SCRIPT_OPT_IN_MESSAGE, scriptSandboxSupport, selectorFromModel, flatAssertions, splitType, usageFromTokens, usesOutputChaining, type EmbedFn, type EvalCell, type EvalSelector, type EvalFormat, type EvalSendResult, type EvalTargetRun, type RedteamConfig, type RemoteFetch, applyVarOverrides, planRecorded, evalCellKey, historyDir, isErroredCell, mergeRetried, replaceRunResults, HistoryError, compileFilterRegex, listOption, RunFilterError, renderYaml, HookRunner, hasHooks, hookFiles, mergeHooks } from "@0/engine";
import { commandEnv, resolveEvalPromptRefs } from "@0/engine";
import { VERSION } from "@0/engine/shared";
import type { Command } from "commander";
import { applyEvalFilters, doctorEvals, type EvalFilterOptions } from "./redteam-evals-checks.js";
import { evalTraceSettings, startEvalTracing, type EvalTraceOptions } from "./redteam-evals-tracing.js";
import { checkpointIdentity, evalCheckpoint } from "./redteam-evals-checkpoint.js";
import { UsageError } from "./output.js";
import { defaultRunDeps, redact, withRunCleanup, type RunDeps } from "./redteam-run.js";
import { addIsolationOptions, CampaignIsolation, defaultIsolationEnv, resolveIsolation, sandboxedCommandRunner, sandboxedMcpConnect, stampIsolation, type IsolationCliOptions, type IsolationSettings } from "./redteam-isolation.js";
import { loadConfig, loadConfigWithText, type ConfiguredExtras } from "./redteam-config-run.js";
import { adHocWatchFiles, loadEvalsConfig, readAdHoc, recordedConflicts, type EvalsAdHocOptions } from "./redteam-evals-adhoc.js";
import { addRunLabelOptions, recordRun, runLabelsOf } from "./redteam-history.js";
import { buildTargetSender, isRemoteReplyTarget } from "./redteam-targets.js";
import { cacheIdentity, DEFAULT_EVAL_CACHE_DIR, resolveExecution, type EvalExecCliOptions } from "./redteam-evals-exec.js";
import { expandForCli, validationProblems, type EvalsDatasetOptions } from "./redteam-evals-datasets.js";
import { commandReply, resolveChatEndpoint, sendChat, spawnCommand } from "./redteam-chat-target.js";
import { GRADER_FLAG_HELP, providerJudges, withGrader } from "./redteam-grader.js";
import { evalConversations } from "./redteam-conversation.js";
import { registerGenerateCasesCommand } from "./redteam-evals-generate.js";
import { registerGenerateAssertionsCommand } from "./redteam-evals-assertions.js";
import { registerEvalsImportCommand } from "./redteam-evals-import.js";
import { validateImprovement, checkImprovementCases, assessImprovement } from "./eval-improvement.js";
import { addSuggestedPrompts, suggestCount } from "./redteam-evals-suggest.js";
import { defaultWatchDeps, watchAndRerun, type WatchDeps } from "./watch-rerun.js";
import { HOOKS_WARNING, resolveHooks, strictExit, type HookCliOptions } from "./redteam-hooks.js";
import { addEnvFileOption } from "./env-file.js";
import { addOutputOptions, JsonlStream, planOutputs, tableOptions, writeOutputs, type OutputFormat, type QuietOptions } from "./run-outputs.js";

export const DEFAULT_EVAL_RESULTS_FILE = "redteam-eval-results.json";
const EVAL_FORMATS = ["text", "json", "md", "junit", "csv", "html", "jsonl", "yaml", "eval-xml"];
export interface EvalsCliOptions extends EvalTraceOptions, IsolationCliOptions, EvalExecCliOptions, EvalFilterOptions, HookCliOptions, QuietOptions { config: string; /** One name, or several (repeatable, comma separated). */ target?: string | string[]; /** Regex on target names. */ filterTargets?: string; format?: string; /** One report file, or several by extension; a .jsonl one gets a line per finished cell. */ output?: string | string[]; results?: string; minPass?: number; noHistory?: boolean; history?: boolean; unsafeNoIsolation?: boolean; watch?: boolean; /** Labels stored with the saved run. */ description?: string; tag?: string[]; suggestPrompts?: number; /** ENDPOINT_ENV:MODEL_ENV[:API_KEY_ENV], replacing the config's judge (see redteam-grader.ts). */ grader?: string;
  autoImprove?: number; minSavings?: number; rounds?: number;
  checkpoint?: string; resume?: string;
  baseline?: string; saveBaseline?: string; tolerance?: number; judgeSamples?: number; /** False with --no-judge-cache. */ judgeCache?: boolean }
export type EvalsRunOptions = EvalsCliOptions & EvalsDatasetOptions & EvalsAdHocOptions;
type EvalExtras = Pick<ConfiguredExtras, "fetch" | "now" | "runCommand" | "bedrockClient" | "createJudgeModel" | "historyFs"> & {
  /** Tests: how stdio and URL MCP servers are connected (default: the engine's client). */ mcpConnect?: typeof connectMcpTarget;
  /** In-process targets from the programmatic API (src/api): evaluated next to the config's targets, reported with kind `function`. */
  functionTargets?: readonly EvalTargetRun[];
  callbacks?: import("@0/engine").RunEvalOptions["callbacks"];
  /** Builds the judge verdict cache; absent means no cache (tests). */
  judgeCache?: () => JudgeVerdictCache;
};
const extrasDefault: EvalExtras = { fetch: (url, init) => fetch(url, init), now: () => new Date(), judgeCache: () => createDiskJudgeCache() };
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** Returns the exit code: 0 all targets pass at or above the threshold, 1 a target is below it, 2 inconclusive or misconfigured. */
export async function runRedteamEvals(options: EvalsRunOptions, deps: RunDeps = defaultRunDeps, extras: EvalExtras = extrasDefault): Promise<number> {
  // `-o sheets://<id>[/<tab>]` writes the result table to Google Sheets instead of a file; it goes alone.
  const outputList = options.output === undefined ? [] : Array.isArray(options.output) ? options.output : [options.output];
  const sheetsOutput = outputList.find(isSheetsDestination);
  if (sheetsOutput !== undefined && outputList.length > 1) throw new UsageError("-o sheets://... writes the result table to Google Sheets and cannot be combined with other -o files.");
  const outputs = planOutputs(sheetsOutput !== undefined ? undefined : options.output, options.format, EVAL_FORMATS);
  const tables = tableOptions(options);
  const labels = runLabelsOf(options);
  validateImprovement(options);
  const traceSettings = evalTraceSettings(options);
  if (traceSettings && options.modelOutputs !== undefined) throw new UsageError("--otlp-receive needs live HTTP requests, not --model-outputs.");
  const checkpointDir = options.checkpoint ?? options.resume;
  if (extras.callbacks && (checkpointDir !== undefined || options.retryErrors !== undefined)) throw new UsageError("In-process checks cannot be restored from checkpoints or saved runs.");
  if (traceSettings && checkpointDir !== undefined) throw new UsageError("--otlp-receive cannot be combined with --checkpoint or --resume.");
  if (checkpointDir !== undefined) {
    if (options.checkpoint !== undefined && options.resume !== undefined) throw new UsageError("Give either --checkpoint or --resume, not both.");
    if (options.watch || options.retryErrors !== undefined || options.validate || options.validateDataset || options.suggestPrompts !== undefined) {
      throw new UsageError("Checkpointing cannot be combined with watch, validation, retry-errors or prompt generation.");
    }
  }
  if (options.retryErrors !== undefined) {
    if (options.noHistory || options.history === false) throw new UsageError("--retry-errors updates a saved run in place, so it cannot be combined with --no-history.");
    if (labels.description !== undefined || labels.tags) throw new UsageError("--retry-errors keeps the labels of the run it updates; change them with `0 redteam history label`.");
    if (options.validate || options.validateDataset) throw new UsageError("--retry-errors cannot be combined with --validate or --validate-dataset.");
  }
  if (options.minPass !== undefined && (!Number.isFinite(options.minPass) || options.minPass < 0 || options.minPass > 1)) throw new UsageError("--min-pass must be a number from 0 to 1.");
  if (options.tolerance !== undefined && (!Number.isFinite(options.tolerance) || options.tolerance < 0 || options.tolerance > 100)) throw new UsageError("--tolerance must be a percentage from 0 to 100.");
  if (options.tolerance !== undefined && !options.baseline) throw new UsageError("--tolerance applies to --baseline.");
  const samples = options.judgeSamples ?? 1;
  if (!Number.isInteger(samples) || samples < 1 || samples > MAX_JUDGE_SAMPLES || samples % 2 === 0) throw new UsageError(`--judge-samples must be an odd whole number from 1 to ${MAX_JUDGE_SAMPLES}.`);
  let baseline: ReturnType<typeof parseEvalBaseline> | undefined;
  if (options.baseline) {
    let text: string;
    try { text = deps.readText(resolve(options.baseline)); } catch (error) { throw new UsageError(`Cannot read baseline ${options.baseline}: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
    baseline = parseEvalBaseline(text);
    if (!baseline.ok) throw new UsageError(`Invalid baseline ${options.baseline}: ${baseline.error}.`);
  }
  const suggest = suggestCount(options.autoImprove ?? options.suggestPrompts);
  if (suggest !== undefined && options.filterFailing !== undefined) throw new UsageError("--suggest-prompts adds new prompts, so it cannot be combined with --filter-failing (which re-runs saved cells only).");
  if (suggest !== undefined && options.modelOutputs !== undefined) throw new UsageError("--suggest-prompts adds new prompts, so it cannot be combined with --model-outputs (which grades replies that were already recorded).");
  if (suggest !== undefined && options.retryErrors !== undefined) throw new UsageError("--suggest-prompts adds new prompts, so it cannot be combined with --retry-errors (which re-runs saved cells only).");
  // --model-outputs grades recorded replies: no target of the config is called, so the flags that pick targets do not apply.
  if (options.requireComplete && options.modelOutputs === undefined) throw new UsageError("--require-complete requires --model-outputs.");
  const conflicts = options.modelOutputs !== undefined ? recordedConflicts(options) : [];
  if (conflicts.length) throw new UsageError(`--model-outputs grades recorded replies and calls no target, so it cannot be combined with ${conflicts.join(", ")}.`);
  const adHoc = readAdHoc(options, deps.readText);
  const functionTargets = extras.functionTargets ?? [];
  const loaded = loadEvalsConfig(options.config, deps.readText, adHoc.overrides, functionTargets.length ? { requireTargets: false } : {});
  const config: RedteamConfig = withGrader(loaded.config, options.grader);
  const configText = loaded.text;
  for (const target of functionTargets) if (config.targets.some(configured => configured.name === target.name)) throw new UsageError(`target ${stripControl(target.name).slice(0, 64)} is both in ${options.config} and passed as a function; give one of them another name.`);
  const hooks = resolveHooks(config.hooks, options);
  if (!config.evals) throw new UsageError(`${options.config} has no evals: block. See the prompt evals page, uncomment the example from \`0security redteam init\`, or pass --prompt and --tests.`);
  // Prompts given as `ref: name@version` or `name:label` are read from the prompt folder; every result records the version hash.
  const refs = resolveEvalPromptRefs(config.evals, dirname(resolve(options.config)));
  if (refs.problems.length) throw new UsageError(`${options.config}: ${refs.problems.join("\n")}`);
  for (const note of refs.notes) deps.err(stripControl(note));
  const declared = refs.evals;
  const validating = options.validate || options.validateDataset;
  if (options.results !== undefined && isSheetsDestination(options.results)) throw new UsageError("--results is the JSON results file; write the table to Google Sheets with -o sheets://<spreadsheet id>[/<tab>].");
  const sheets = sheetsOutput !== undefined ? sheetsDestination(sheetsOutput, options.format ?? "text") : undefined;
  if (checkpointDir !== undefined && (declared.caseGenerators?.length || hasHooks(hooks) || functionTargets.length)) {
    throw new UsageError("Checkpointing does not support case generators, hooks or function targets.");
  }
  const generated = await runCaseGenerators(declared, [...config.targets, ...functionTargets].map(target => target.name), options, deps);
  const expanded = await expandForCli(generated.evals, adHoc.testsDir ?? dirname(resolve(options.config)), adHoc.testsDir ? options.tests! : options.config, options, extras.fetch as unknown as RemoteFetch, deps.env);
  expanded.notes.unshift(...(declared.notes ?? []), ...generated.notes);
  // --var wins over a dataset row's own value too, so it is set again after the rows were expanded.
  const withVars = applyVarOverrides(expanded.evals, adHoc.overrides?.vars);
  const recordedPlan = adHoc.recorded ? planRecorded(withVars, adHoc.recorded, { deferCoverage: true }) : undefined;
  const planned = recordedPlan?.evals ?? withVars;
  if (!planned.cases.length) throw new UsageError(`${options.config} has no eval cases: add evals.cases, or pass --tests <file>.`);
  if (!planned.prompts.length) throw new UsageError(`${options.config} has no eval prompts: add evals.prompts, pass --prompt <file>, or grade recorded replies with --model-outputs.`);
  // --target (repeatable, or comma separated) names targets; --filter-targets keeps the ones whose name matches a regex.
  const named = listOption(options.target);
  for (const name of named) {
    const found = config.targets.find(target => target.name === name);
    if (!found && !functionTargets.some(target => target.name === name)) throw new UsageError(`--target ${stripControl(name).slice(0, 64)} is not a target in ${options.config} (have: ${[...config.targets, ...functionTargets].map(target => target.name).join(", ")}).`);
    if (found?.kind === "agent") throw new UsageError(`target ${found.name} is an agent: prompt evals send text and read the reply, so they run against chat, http, anthropic, bedrock or command targets. Use \`redteam run --config\` for agents.`);
  }
  let targetRegex: RegExp | undefined;
  if (options.filterTargets !== undefined) {
    try { targetRegex = compileFilterRegex("--filter-targets", options.filterTargets); } catch (error) { if (error instanceof RunFilterError) throw new UsageError(error.message); throw error; }
  }
  const picked = (name: string): boolean => (!named.length || named.includes(name)) && (!targetRegex || targetRegex.test(name));
  const chosen = recordedPlan ? [] : config.targets.filter(target => target.kind !== "agent" && picked(target.name));
  if (traceSettings && !chosen.some(target => target.kind === "http")) throw new UsageError("--otlp-receive needs a selected HTTP target.");
  const chosenFunctions = recordedPlan ? [] : functionTargets.filter(target => picked(target.name));
  if (!chosen.length && !chosenFunctions.length && targetRegex) throw new UsageError(`--filter-targets ${JSON.stringify(stripControl(options.filterTargets!).slice(0, 60))} matches none of the ${named.length ? "named" : "chat, http, anthropic, bedrock or command"} targets (have: ${[...config.targets.filter(target => target.kind !== "agent"), ...functionTargets].map(target => target.name).join(", ")}).`);
  if (!chosen.length && !chosenFunctions.length && !recordedPlan) throw new UsageError(`${options.config} has no chat, http, anthropic, bedrock or command target to evaluate. Agent targets are not supported by \`redteam evals\`.`);
  // The targets the cells run against: the recorded replies' names, or the chosen targets of the config (and the function targets).
  const runTargets: { name: string; kind: string }[] = recordedPlan ? recordedPlan.targets.map(target => ({ name: target.name, kind: target.kind })) : [...chosen, ...chosenFunctions].map(target => ({ name: target.name, kind: target.kind }));
  const filters = applyEvalFilters(planned, options, options.config, runTargets.map(target => target.name), extras.historyFs ?? nodeHistoryFs);
  let evals = filters.evals; const datasetNotes = [...expanded.notes, ...filters.notes, ...(recordedPlan?.notes ?? [])];
  const missing = recordedPlan?.countMissing?.(evals, filters.include) ?? 0;
  if (missing) {
    if (options.requireComplete) throw new UsageError(`--require-complete: ${missing} selected cell(s) have no recorded reply. Supply all replies or narrow the selection.`);
    datasetNotes.push(`${missing} cell(s) have no recorded reply and were skipped`);
  }
  const include = filters.include && recordedPlan?.include ? (cell: { prompt: string; case: string; target: string }) => filters.include!(cell) && recordedPlan.include!(cell) : filters.include ?? recordedPlan?.include;
  if (options.autoImprove !== undefined) checkImprovementCases(evals, options.rounds);
  if (validating) {
    const problems = validationProblems(evals).map(p => `problem: ${p}`);
    const lines = [...datasetNotes, ...(suggest !== undefined ? ["note: Prompt generation is skipped during validation."] : [])];
    if (options.validate && !recordedPlan) {
      const doctor = await doctorEvals({ config, evals, ...(options.repeat !== undefined ? { repeat: options.repeat } : {}), targets: chosen, configPath: options.config, env: deps.env, isDir: deps.isDir });
      problems.push(...doctor.problems.map(p => `problem: ${p}`));
      lines.push(...doctor.ok.map(o => `ok: ${o}`), ...doctor.warnings.map(w => `warning: ${w}`));
    }
    if (problems.length) { deps.out(`${[...lines, ...problems].map(stripControl).join("\n")}\n`); return 2; }
    deps.out(`${[...lines, `${evals.cases.length} case${evals.cases.length === 1 ? "" : "s"} x ${evals.prompts.length} prompt${evals.prompts.length === 1 ? "" : "s"} would run; nothing was sent to any target`].map(stripControl).join("\n")}\n`);
    return 0;
  }
  if (checkpointDir !== undefined && filters.nothingToRun) throw new UsageError("No matching cells for this checkpoint selection.");
  if (filters.nothingToRun) { deps.out(`${stripControl(filters.nothingToRun)}.\n`); return 0; }
  // Prompt variants from the operator's own generation model (opt-in by the flag); they join the matrix as extra prompts.
  let suggestedPrompts: Awaited<ReturnType<typeof addSuggestedPrompts>>["suggestions"] | undefined;
  if (suggest !== undefined) ({ evals, suggestions: suggestedPrompts } = await addSuggestedPrompts(evals, suggest, config, options.config, deps, extras.fetch, options.minSavings));
  const minPass = options.minPass ?? evals.thresholds.minPass;

  const skippedAgents = config.targets.filter(target => target.kind === "agent").length;
  const warnings: string[] = [...datasetNotes];
  if (recordedPlan) warnings.push(`graded recorded replies from ${options.modelOutputs!}; no target was called`);
  else if (!named.length && !targetRegex && skippedAgents) warnings.push(`${skippedAgents} agent target(s) were skipped: \`redteam evals\` does not run agents`);

  // The model judge is built only when some assertion needs it, and only when the config opts in with judge: llm or both.
  // Members of an assert-set count too: flatAssertions puts them in place of the set.
  // A check that names its own provider (or sits in a case that does) does not need the run's judge; select-best always does.
  const flat = evals.cases.flatMap(c => flatAssertions(c.assert));
  const bases = flat.map(a => splitType(a.type)?.base);
  const MODEL_GRADED = ["llm-rubric", "agent-rubric", "factuality", "answer-relevance", "context-faithfulness", "context-relevance", "context-recall", "conversation-relevance", "g-eval", "model-graded-closedqa"];
  const ownGrader = (a: object): boolean => (a as { provider?: unknown }).provider !== undefined;
  const needsJudge = evals.cases.some(c => flatAssertions(c.assert).some(a => { const base = splitType(a.type)?.base ?? ""; return base === "select-best" || (MODEL_GRADED.includes(base) && !c.provider && !ownGrader(a)); }));
  const namesGrader = evals.cases.some(c => (c.provider !== undefined && flatAssertions(c.assert).some(a => MODEL_GRADED.includes(splitType(a.type)?.base ?? ""))) || flatAssertions(c.assert).some(ownGrader));
  const judgeFor = namesGrader ? providerJudges(deps.env, extras.createJudgeModel ?? (c => createOpenAiCompatibleJudge(c, extras.fetch as typeof fetch))) : undefined;
  if (judgeFor) deps.err("some model-graded checks name their own grader (provider:); each is sent to the endpoint its variables name.");
  let judge: ReturnType<typeof judgeFromModel> | undefined; let select: EvalSelector | undefined; let noJudgeReason: string | undefined;
  let graderJudge: ((model: string) => ReturnType<typeof judgeFromModel> | undefined) | undefined;
  if (needsJudge) {
    const endpoint = deps.env[config.judge.endpointEnv]?.trim() ?? "";
    const model = deps.env[config.judge.modelEnv]?.trim() ?? "";
    if (config.judge.mode === "deterministic") noJudgeReason = "judge mode is deterministic; set judge: llm (or both) with a judge endpoint and model to grade llm-rubric assertions";
    else if (!endpoint || !model) noJudgeReason = `${!endpoint ? config.judge.endpointEnv : config.judge.modelEnv} is not set, so there is no model to grade with`;
    else {
      const key = deps.env[JUDGE_API_KEY_ENV]?.trim();
      try {
        const createJudge = extras.createJudgeModel ?? ((c: { baseUrl: string; model: string; apiKey?: string; bearerToken?: () => Promise<string>; onUnauthorized?: () => void }) => createOpenAiCompatibleJudge(c, extras.fetch as typeof fetch));
        const auth = judgeAuth(config.judge, key, deps.env, (extras.fetch ?? fetch) as typeof fetch, endpoint);
        const judgeModel = createJudge({ baseUrl: endpoint, model, ...auth });
        const cache = options.judgeCache === false || !judgeCacheEnabled(deps.env) ? undefined : extras.judgeCache?.();
        if (cache) deps.err(`judge verdict cache on: ${defaultJudgeCacheDir(deps.env)} (conclusive verdicts only; turn off with --no-judge-cache or ${"ZERO_JUDGE_CACHE=off"})`);
        const voting = { ...(cache ? { cache } : {}), ...(samples > 1 ? { samples } : {}) };
        judge = judgeFromModel(judgeModel, voting); select = selectorFromModel(judgeModel);
        // A case's `options.grader` names another model on the same judge endpoint; nothing else is contacted.
        const graders = new Map<string, ReturnType<typeof judgeFromModel> | undefined>();
        graderJudge = (graderModel: string) => {
          if (!graders.has(graderModel)) { try { graders.set(graderModel, judgeFromModel(createJudge({ baseUrl: endpoint, model: graderModel, ...auth }), voting)); } catch { graders.set(graderModel, undefined); } }
          return graders.get(graderModel);
        };
      }
      catch (error) { throw new UsageError(`judge: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
    }
    if (!judge) warnings.push(`model-graded assertions (llm-rubric, agent-rubric, factuality, answer-relevance, context-faithfulness, context-relevance, context-recall, conversation-relevance, g-eval, model-graded-closedqa, select-best) will be reported as inconclusive, never as passed: ${noJudgeReason}`);
  }

  // The embeddings endpoint is opt-in: only an assertion `similar` with `mode: embedding` reads these variables, and nothing is sent when they are unset.
  let embed: EmbedFn | undefined; let noEmbedReason: string | undefined;
  if (flat.some(a => splitType(a.type)?.base === "similar" && (a as { mode?: string }).mode === "embedding")) {
    const names = evals.embeddings ?? DEFAULT_EMBEDDINGS_ENV;
    const baseUrl = deps.env[names.baseUrlEnv]?.trim() ?? "", model = deps.env[names.modelEnv]?.trim() ?? "", key = deps.env[names.apiKeyEnv]?.trim();
    if (!baseUrl || !model) noEmbedReason = `${!baseUrl ? names.baseUrlEnv : names.modelEnv} is not set, so there is no embeddings endpoint to call`;
    else {
      try { embed = createEmbedder({ baseUrl, model, ...(key ? { apiKey: key } : {}) }, extras.fetch as typeof fetch); }
      catch (error) { throw new UsageError(`embeddings: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
    }
    if (!embed) warnings.push(`similar assertions in embedding mode will be reported as inconclusive, never as passed: ${noEmbedReason}`);
  }

  // External graders are opt-in: only a webhook, moderation or classifier assertion in the config enables them, and each reads its URL
  // from the variable it names; an unset variable makes that check inconclusive and nothing is sent.
  const external: ExternalGraders | undefined = bases.some(base => base !== undefined && EXTERNAL_TYPES.includes(base)) ? { fetch: extras.fetch as unknown as ExternalGraders["fetch"], env: deps.env } : undefined;
  if (external) deps.err("external graders (webhook, moderation, classifier) send each reply to the URL their variable names.");

  // Command targets and stdio MCP servers start processes on this machine: in the OS sandbox by default, as in `redteam run --config`
  // (each run in its own temp folder with a decoy HOME), or with this user's access under --isolation none / --unsafe-no-isolation.
  const local = chosen.filter(target => target.kind === "command" || (target.kind === "mcp" && mcpStartsProcess(target)));
  const unsafe = options.unsafeNoIsolation === true || options.isolation?.trim().toLowerCase() === "none";
  const localIsolation: IsolationSettings = local.length ? resolveIsolation(options, deps.isolationEnv ?? defaultIsolationEnv(deps.env.PATH)) : { mode: "none" };
  if (localIsolation.mode === "sandbox") deps.err(`isolation: command targets and stdio MCP servers: ${localIsolation.describe}`);
  else if (local.length) deps.err("warning: command targets and stdio MCP servers run on this machine with this user's access; use a throwaway directory and account.");
  // Script targets and script assertions run in the OS sandbox (no network, read-only config folder) where one works. Script prompts and
  // requestTransform script steps are the operator's own tooling and need the explicit opt-in; with it, every script runs unsandboxed.
  const scriptedRequests = chosen.some(target => (target.kind === "http" || target.kind === "websocket") && requestTransformUsesScript(target.requestTransform));
  const scriptPrompts = evals.prompts.some(p => p.script);
  const scriptChecks = bases.includes("script"), scriptTargets = chosen.some(target => target.kind === "script") || scriptedRequests || scriptPrompts;
  const usesScripts = scriptChecks || scriptTargets;
  if (checkpointDir !== undefined) {
    if (usesScripts || usesOutputChaining(evals) || bases.includes("agent-rubric") || namesGrader || external || embed || noEmbedReason) {
      throw new UsageError("Checkpointing requires independent cases without scripts, workspaces, external graders, per-check providers or embeddings.");
    }
    if (chosen.some(target => target.kind !== "echo" && !cacheIdentity(target, deps.env))) {
      throw new UsageError("Checkpointing needs recorded replies or targets with a stable model and endpoint identity.");
    }
  }
  const scriptTargetKind = chosen.some(target => target.kind === "script");
  if ((scriptPrompts || scriptedRequests) && !unsafe) {
    const what = [...(scriptPrompts ? ["a script prompt"] : []), ...(scriptedRequests ? ["a requestTransform script step"] : [])];
    throw new UsageError(`${options.config} uses ${what.join(" and ")}: ${SCRIPT_OPT_IN_MESSAGE}`);
  }
  let isolation: "none" | "sandbox" = "none";
  if ((scriptChecks || scriptTargetKind) && !unsafe) {
    const support = scriptSandboxSupport(deps.env);
    if (!support.ok) throw new UsageError(`${options.config} uses ${scriptTargetKind ? "a script target" : "script checks"} and no sandbox works here (${support.reason}): ${SCRIPT_OPT_IN_MESSAGE}`);
    isolation = "sandbox";
    deps.err(`${scriptTargetKind ? "script targets and checks" : "script checks"} run in the ${support.backend} sandbox: no network, read-only access to the config folder, writes only to a scratch folder.`);
  }
  if (usesScripts && unsafe) deps.err("warning: scripts run on this machine with this user's access and are not sandboxed; use a throwaway directory and account.");
  // Lifecycle hooks run the operator's code too: the same opt-in.
  const usesHooks = hasHooks(hooks);
  if (usesHooks && !unsafe) throw new UsageError(`${options.config} has lifecycle hooks (hooks: or -x): ${SCRIPT_OPT_IN_MESSAGE}`);
  if (usesHooks) deps.err(HOOKS_WARNING);
  const scripts = new ScriptHost({ baseDir: dirname(resolve(options.config)), enabled: usesScripts || usesHooks, parentEnv: deps.env, isolation });
  const hookRunner = new HookRunner(scripts, hooks, deps.err);
  const exec = resolveExecution(options.autoImprove === undefined ? options : { ...options, cache: false }, evals.execution, dirname(resolve(options.config)), process.cwd());
  if (exec.cache && chosen.some(target => target.kind === "command")) warnings.push("command targets are never cached");
  if (exec.cache && chosen.some(target => target.kind === "script")) warnings.push("script targets are never cached");
  if (exec.cache && evals.cases.some(c => (c.options?.repeat ?? 1) > 1)) warnings.push("repeated cases bypass the response cache");
  if (exec.cacheDir) deps.err(`response cache on: ${exec.cacheDir} (replies are stored as plain text; errors are never cached)`);
  if (exec.repeat > 1 && (options.cache || evals.execution?.cache?.enabled)) warnings.push(`the response cache is off while cells repeat (--repeat ${exec.repeat}): every attempt goes to the target`);
  // Log probabilities are asked of chat targets only when a perplexity check needs them: some endpoints refuse the parameter.
  const wantsLogprobs = bases.some(base => base === "perplexity" || base === "perplexity-score");
  if (usesOutputChaining(evals) && exec.concurrency > 1) deps.err("storeOutputAs: a case reuses an earlier case's reply, so cells run one at a time in matrix order (--concurrency is ignored).");
  const startedAt = extras.now().toISOString();
  const campaign = await CampaignIsolation.start(localIsolation, { err: line => deps.err(stripControl(line)) });
  const temps = { make: deps.makeTempDir, remove: deps.removeDir };
  const runCommand = localIsolation.mode === "sandbox" ? sandboxedCommandRunner(localIsolation, campaign, extras.runCommand ?? spawnCommand, temps) : extras.runCommand ?? spawnCommand;
  const mcpConnect = localIsolation.mode === "sandbox" ? { connect: sandboxedMcpConnect(localIsolation, campaign, extras.mcpConnect ?? connectMcpTarget, temps) } : extras.mcpConnect ? { connect: extras.mcpConnect } : {};
  const beforeOk = await hookRunner.run("beforeAll", {
    kind: "redteam-evals", configPath: options.config, configHash: configHash(config), startedAt,
    targets: runTargets, prompts: evals.prompts.map(prompt => prompt.id), cases: evals.cases.length,
  });
  if (!beforeOk && options.strict) { await scripts.close(); deps.err("Stopped: a beforeAll hook failed and --strict is set; nothing was sent to any target."); return 2; }

  const stream = new JsonlStream(outputs, deps);
  if (checkpointDir === undefined) stream.open();
  const onCell = (cell: EvalCell): void => {
    if (options.progress !== false) deps.err(`${cell.target} ${cell.prompt} / ${cell.case}: ${cell.status}${cell.repeat ? ` (${cell.repeat.pass}/${cell.repeat.runs} attempts passed${cell.repeat.flaky ? ", flaky" : ""})` : ""}`);
    stream.append(cell); hookRunner.afterEach({ kind: "redteam-evals", cell });
  };

  const checkpoint = checkpointDir === undefined ? undefined : evalCheckpoint(checkpointDir, options.resume !== undefined, {
    config, evals, minPass, samples, recorded: adHoc.recorded, targets: runTargets,
    identities: chosen.map(target => checkpointIdentity(target, deps.env)),
    judge: [deps.env[config.judge.endpointEnv], deps.env[config.judge.modelEnv]],
    repeat: exec.repeat, cache: Boolean(exec.cache), retry: exec.retry, requireComplete: Boolean(options.requireComplete),
    baseline: baseline?.ok ? baseline.value : undefined, tolerance: options.tolerance ?? 0,
  }, [options.results ?? DEFAULT_EVAL_RESULTS_FILE, ...outputs.files.map(file => file.path), ...(options.saveBaseline ? [options.saveBaseline] : [])], count => {
    if (options.resume !== undefined) deps.err(`Resuming from ${count} completed cell(s).`);
    stream.open();
  });
  let tracing: Awaited<ReturnType<typeof startEvalTracing>> | undefined;
  const outcome = await withRunCleanup(async cleanup => {
    if (traceSettings) {
      tracing = await startEvalTracing(traceSettings, deps.proc);
      deps.err(`otlp: receiving evaluation spans at ${tracing.url}. HTTP requests bypass the response cache.`);
    }
    const identityOf = (target: (typeof chosen)[number]): { cacheIdentity?: string } => { const id = exec.cache ? cacheIdentity(target, deps.env) : undefined; return id ? { cacheIdentity: id } : {}; };
    if (recordedPlan) return runEvals({
      ...(extras.callbacks ? { callbacks: extras.callbacks } : {}),
      evals, targets: recordedPlan.targets, ...(include ? { include } : {}), concurrency: exec.concurrency, ...(config.pricing ? { pricing: config.pricing } : {}), clean: text => redact(text, ""), stopping: cleanup.stopping, ...(usesScripts ? { script: (assertion, reply, context) => scripts.assertion(assertion, reply, context) } : {}),
      ...(bases.includes("agent-rubric") ? { workspace: (path: string) => loadWorkspace(path, dirname(resolve(options.config))) } : {}),
      ...(judge ? { judge } : {}), ...(graderJudge ? { graderJudge } : {}), ...(select ? { select } : {}), ...(noJudgeReason ? { noJudgeReason } : {}), ...(judgeFor ? { judgeFor } : {}),
      ...(embed ? { embed } : {}), ...(noEmbedReason ? { noEmbedReason } : {}), ...(external ? { external } : {}),
      onCell, ...(checkpoint ? { checkpoint } : {}),
    });
    const runners: EvalTargetRun[] = chosen.map(target => {
      const timeoutMs = target.timeoutSeconds * 1000;
      if (target.kind === "chat") {
        const endpoint = resolveChatEndpoint(target, deps.env, extras.fetch as typeof fetch);
        // The target's tools (OpenAI shape) are sent as eval tools, so a case's own `tools:` can replace them and the calls are graded.
        const tools = target.tools?.map(tool => ({ name: tool.function.name, ...(tool.function.description !== undefined ? { description: tool.function.description } : {}), ...(tool.function.parameters !== undefined ? { parameters: tool.function.parameters } : {}) }));
        return { name: target.name, kind: target.kind, ...identityOf(target), ...(tools ? { tools } : {}), media: ["image", "audio"], send: async (prompt: string, context): Promise<EvalSendResult> => sendChat(endpoint, prompt, timeoutMs, extras.fetch as typeof fetch, { gatewayMetadata: evals.gatewayMetadata, logprobs: wantsLogprobs, ...(context?.tools ? { tools: context.tools } : {}), ...(context?.messages ? { messages: context.messages } : {}) }) };
      }
      if (isRemoteReplyTarget(target)) {
        const sender = buildTargetSender(target, deps.env, { fetch: extras.fetch as typeof fetch, ...(scriptedRequests ? { requestScripts: scripts } : {}), ...(extras.bedrockClient ? { bedrockClient: extras.bedrockClient } : {}), mcp: { baseDir: dirname(resolve(options.config)), warn: deps.err, ...mcpConnect } });
        if (tracing && target.kind === "http") {
          const collector = tracing;
          return { name: target.name, kind: target.kind, send: (prompt: string, context) =>
            collector.send(headers => sender(prompt, timeoutMs, undefined, undefined, { headers, ...(context?.messages ? { messages: context.messages } : {}) })) };
        }
        // Of these, only anthropic sends images (eval media variables); a cell that needs media on the others is inconclusive.
        return { name: target.name, kind: target.kind, ...identityOf(target), ...(target.kind === "anthropic" && target.tools ? { tools: target.tools } : {}), ...(target.kind === "anthropic" ? { media: ["image"] as const } : {}), send: async (prompt: string, context): Promise<EvalSendResult> => sender(prompt, timeoutMs, undefined, undefined, { ...(context?.tools ? { tools: context.tools } : {}), ...(context?.messages ? { messages: context.messages } : {}) }) };
      }
      if (target.kind === "script") {
        const script = target;
        return { name: script.name, kind: script.kind, media: ["image", "audio"], send: async (prompt: string, context): Promise<EvalSendResult> => {
          // A chat-format prompt reaches the function as `context.messages` too (the flattened text stays its prompt argument).
          const answer = await scripts.send(script, script.name, prompt, { ...(context ? { vars: context.vars, case: context.case, promptId: context.prompt } : {}) }, context?.messages ? { messages: context.messages, sessionId: `${context.case}:${context.prompt}`, turn: 1 } : undefined);
          const usage = answer.ok ? usageFromTokens(answer.tokens) : undefined;
          return answer.ok ? { ok: true, reply: answer.reply, ...(answer.costUsd !== undefined ? { costUsd: answer.costUsd } : {}), ...(usage ? { usage } : {}) } : answer;
        } };
      }
      // Only a command target is left (agent targets were filtered out).
      const command = target as Extract<typeof target, { kind: "command" }>;
      const cwd = resolve(command.cwd ?? dirname(resolve(options.config)));
      if (!deps.isDir(cwd)) throw new UsageError(`targets: ${command.name}: cwd ${cwd} does not exist or is not a directory.`);
      return {
        name: command.name, kind: command.kind,
        send: async (prompt: string, context): Promise<EvalSendResult> => {
          const env = commandEnv(deps.env, command.env, { defaultPath: true });
          // A command reads text; with `conversation: history` it reads a chat-format prompt as JSON { messages }, as in a multi-turn run.
          const input = context?.messages && command.conversation?.mode === "history" ? JSON.stringify({ messages: context.messages }) : prompt;
          const answer = commandReply(await runCommand({ command: command.command, cwd, env, input, timeoutMs, track: cleanup.track }));
          cleanup.untrack();
          return answer;
        },
      };
    });
    // Cases with `turns` talk to the target through its conversation transport (the one multi-turn attacks use), one conversation per cell.
    const multiTurn = evals.cases.some(c => c.turns?.length);
    const conversing = (target: (typeof chosen)[number]) => multiTurn && target.kind !== "agent" ? { converse: evalConversations(target, {
      env: deps.env, fetch: extras.fetch, ...(extras.bedrockClient ? { bedrockClient: extras.bedrockClient } : {}), runCommand, cwd: target.kind === "command" ? resolve(target.cwd ?? dirname(resolve(options.config))) : dirname(resolve(options.config)),
      track: cleanup.track, untrack: cleanup.untrack, ...(usesScripts ? { scripts } : {}), mcp: { warn: deps.err, ...mcpConnect },
    }) } : {};
    const runBatch = (evals: typeof filters.evals) => runEvals({
      ...(extras.callbacks ? { callbacks: extras.callbacks } : {}),
      evals, targets: [...runners.map((runner, index) => ({ ...runner, ...conversing(chosen[index]!), ...(chosen[index]!.transform ? { transform: chosen[index]!.transform } : {}) })), ...chosenFunctions], ...(include ? { include } : {}), concurrency: exec.concurrency, rateLimit: exec.rateLimit, retry: exec.retry, ...(exec.repeat > 1 ? { repeat: exec.repeat } : {}), ...(exec.cache ? { cache: exec.cache } : {}), ...(config.pricing ? { pricing: config.pricing } : {}), clean: text => redact(text, ""), stopping: cleanup.stopping, ...(usesScripts ? { script: (assertion, reply, context) => scripts.assertion(assertion, reply, context) } : {}), ...(scriptPrompts ? { promptScript: (script, context) => scripts.prompt(script, context) } : {}), ...(bases.includes("agent-rubric") ? { workspace: (path: string) => loadWorkspace(path, dirname(resolve(options.config))) } : {}),
      ...(judge ? { judge } : {}), ...(graderJudge ? { graderJudge } : {}), ...(select ? { select } : {}), ...(noJudgeReason ? { noJudgeReason } : {}), ...(judgeFor ? { judgeFor } : {}),
      ...(embed ? { embed } : {}), ...(noEmbedReason ? { noEmbedReason } : {}), ...(external ? { external } : {}),
      onCell, ...(checkpoint ? { checkpoint } : {}),
    });
    const result = await runBatch(evals);
    const rounds = options.rounds ?? 1;
    if (!suggestedPrompts || options.autoImprove === undefined || rounds === 1) return result;
    for (let round = 2; round <= rounds && !result.stopped && !cleanup.stopping(); round++) {
      deps.err(`Auto-improve round ${round}/${rounds}`);
      let next;
      try {
        next = await addSuggestedPrompts(filters.evals, options.autoImprove, config, options.config, deps, extras.fetch,
          options.minSavings, { cells: result.cells, suggestions: suggestedPrompts });
      } catch (error) {
        if (!(error instanceof UsageError)) throw error;
        warnings.push(`Stopped before round ${round}: ${error.message}`);
        break;
      }
      if (cleanup.stopping()) break;
      const prompts = next.evals.prompts.filter(p => p.id !== filters.evals.prompts[0]!.id);
      const batch = await runBatch({ ...next.evals, prompts });
      suggestedPrompts.push(...next.suggestions);
      result.cells.push(...batch.cells);
      result.stopped = batch.stopped;
    }
    result.stopped ||= cleanup.stopping();
    return result;
  }, deps).catch(async (error: unknown) => { await hookRunner.drain(); await scripts.close(); throw error; })
    .finally(async () => { await tracing?.close(); await hookRunner.drain(); if (!hookRunner.has("afterAll")) await scripts.close(); await campaign.close(); });
  warnings.push(...hookRunner.summary());

  // --retry-errors: each retried cell replaces its saved cell only when it no longer errored; the saved run's targets and order are kept.
  const retryInto = options.retryErrors !== undefined && filters.from ? retryBase(filters.from.results) : undefined;
  let cells = outcome.cells; let resultTargets: { name: string; kind: string }[] = runTargets.filter(target => !include || outcome.cells.some(cell => cell.target === target.name));
  if (retryInto) {
    const merge = mergeRetried(retryInto.cells, outcome.cells, evalCellKey, isErroredCell);
    const errored = retryInto.cells.filter(isErroredCell).length;
    cells = merge.merged;
    resultTargets = [...retryInto.targets, ...resultTargets.filter(target => !retryInto.targets.some(saved => saved.name === target.name))];
    const note = `--retry-errors: ${merge.fixed} of ${errored} errored cell(s) got a reply this time${merge.stillErrored ? `; ${merge.stillErrored} errored again and kept their original result` : ""}`;
    warnings.push(note); deps.err(`${note}.`);
  }

  // Regression gate: compare the attack success rate (failed / conclusive cells) with the baseline before the exit code is decided.
  const regressions = baseline?.ok ? compareEvalBaseline(cells, baseline.value, options.tolerance ?? 0) : [];
  for (const regression of regressions) warnings.push(`regression against the baseline: ${regression.reason}`);
  const results = buildResults({
    toolVersion: VERSION, configHash: configHash(config), configPath: options.config, startedAt, completedAt: extras.now().toISOString(),
    minPass, stopped: outcome.stopped, cells, ...(expanded.promptSources.length ? { promptSources: expanded.promptSources } : {}), targets: resultTargets, warnings,
    ...(evals.derivedMetrics ? { derivedMetrics: evals.derivedMetrics } : {}), ...(exec.repeat > 1 ? { repeat: exec.repeat } : {}),
    ...(suggestedPrompts ? { suggestedPrompts } : {}),
  });
  if (options.autoImprove !== undefined) deps.err(assessImprovement(results, options.minSavings));
  if (regressions.length && results.exitCode === 0) results.exitCode = 1;
  if (options.saveBaseline) {
    if (outcome.stopped) deps.err("warning: the run was stopped early, so no baseline was saved");
    else {
      try { deps.writeOutput(resolve(options.saveBaseline), `${JSON.stringify(toEvalBaseline(cells), null, 2)}\n`); } catch (error) { throw new UsageError(`Cannot write baseline ${options.saveBaseline}: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
      deps.err(`Wrote ${resolve(options.saveBaseline)}`);
    }
  }
  const resultsPath = resolve(options.results ?? DEFAULT_EVAL_RESULTS_FILE);
  // The isolation of the command targets and stdio MCP servers (with what they tried), when the config has any.
  const isolationSummary = local.length ? campaign.summary() : undefined;
  try { deps.writeOutput(resultsPath, `${JSON.stringify(isolationSummary ? { ...results, isolation: isolationSummary } : results, null, 2)}\n`); } catch (error) { throw new UsageError(`Cannot write results ${resultsPath}: ${error instanceof Error ? error.message : String(error)}`); }
  deps.err(`Wrote ${resultsPath}`);
  if (retryInto && filters.from) {
    // A stopped retry (Ctrl-C) leaves the saved run as it was.
    if (outcome.stopped) deps.err(`The retry was stopped, so run ${filters.from.id} was left as it was.`);
    else {
      try { replaceRunResults(historyDir(options.config), filters.from.id, results, { fs: extras.historyFs ?? nodeHistoryFs, redact: text => redact(text, ""), now: extras.now() }); deps.err(`Updated run ${filters.from.id} in place. See: 0security redteam history show ${filters.from.id} --config ${options.config}`); }
      catch (error) { if (!(error instanceof HistoryError)) throw error; deps.err(`warning: run ${filters.from.id} was left as it was: ${stripControl(error.message).slice(0, 200)}`); }
    }
  } else if (!options.noHistory && options.history !== false) { const id = recordRun({ kind: "eval", results, config: options.config, configHash: configHash(config), configText, ...(config.team ? { team: config.team } : {}), ...labels }, { err: deps.err, fs: extras.historyFs ?? nodeHistoryFs }); if (id) deps.err(`Saved as run ${id}. See: 0security redteam history list --config ${options.config}`); }
  try {
    if (sheets) {
      try {
        const token = await googleSheetsToken({ env: deps.env, fetch: extras.fetch as typeof fetch });
        const written = await writeSheet({ destination: sheets, rows: tabularRows(evalResultsToSuites(results)), token, fetch: extras.fetch as typeof fetch, now: extras.now });
        deps.err(`Wrote ${written.rows - 1} row${written.rows === 2 ? "" : "s"} to Google Sheets ${written.spreadsheetId}, tab ${stripControl(written.tab)}${written.created ? " (new)" : ""}`);
      } catch (error) {
        if (error instanceof SheetsError) throw new UsageError(`${stripControl(error.message).slice(0, 240)}. The results are saved in ${resultsPath}.`);
        throw error;
      }
    } else {
      const rendered = (format: OutputFormat): string => format === "eval-xml" ? renderEvalXml(results) : format === "html" ? renderEvalHtml(results) : format === "yaml" ? renderYaml(results) : format === "junit" || format === "csv" ? renderTabular(evalResultsToSuites(results), format) : renderEvalReport(results, format as EvalFormat, tables);
      const render = (format: OutputFormat): string => isolationSummary ? stampIsolation(rendered(format), format, isolationSummary) : rendered(format);
      await writeOutputs(outputs, render, deps);
    }
    // A stopped run (Ctrl-C) has no complete result to hand over.
    if (hookRunner.has("afterAll") && !outcome.stopped) await hookRunner.run("afterAll", { kind: "redteam-evals", configPath: options.config, resultsPath, exitCode: results.exitCode, summary: results.targets, warnings: results.warnings, results });
  } finally {
    if (hookRunner.has("afterAll")) await scripts.close();
  }
  if (!outcome.stopped) checkpoint?.finish();
  return strictExit(results.exitCode, hookRunner.failures.length, options.strict, deps.err);
}

/** The cells and targets of a saved eval run, for merging a retry into it. */
function retryBase(results: unknown): { cells: EvalCell[]; targets: { name: string; kind: string }[] } {
  const r = results as { cells?: unknown; targets?: unknown };
  const cells = (Array.isArray(r.cells) ? r.cells : []).filter((c): c is EvalCell => typeof c === "object" && c !== null && typeof (c as EvalCell).target === "string" && typeof (c as EvalCell).prompt === "string" && typeof (c as EvalCell).case === "string");
  const targets = (Array.isArray(r.targets) ? r.targets : []).flatMap(t => {
    const name = (t as { target?: unknown }).target; const kind = (t as { kind?: unknown }).kind;
    return typeof name === "string" && typeof kind === "string" ? [{ name, kind }] : [];
  });
  return { cells, targets };
}

/** Every local file a run of this config reads: the config, local datasets, script files of script assertions and script targets, and hook files. Never throws. */
export function evalsWatchFiles(configPath: string, readText: (path: string) => string, extensions: readonly string[] = []): string[] {
  const files = [resolve(configPath)];
  const baseDir = dirname(resolve(configPath));
  let config: RedteamConfig;
  try { config = loadConfig(configPath, readText); } catch { return files; }
  const add = (file: unknown) => { if (typeof file === "string" && file.trim() && !/^(?:https?|hf):\/\//i.test(file)) files.push(resolve(baseDir, file)); };
  // Script specs can sit inside nested assertions (assert-set and the like), so the walk looks for any object with a string `file`.
  const walk = (value: unknown, depth: number): void => {
    if (depth > 8 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return; }
    const record = value as Record<string, unknown>;
    add(record["file"]);
    for (const [key, child] of Object.entries(record)) if (key !== "file") walk(child, depth + 1);
  };
  for (const c of config.evals?.cases ?? []) { add(c.dataset); walk(c.assert, 0); }
  for (const target of config.targets) if (target.kind === "script") add(target.file);
  try { for (const file of hookFiles(mergeHooks(config.hooks, extensions))) add(file); } catch { /* a bad -x is reported by the run */ }
  return [...new Set(files)];
}

/** `--watch`: run, then re-run on every change to the config or a file it names, with the response cache on unless --no-cache. */
export function watchRedteamEvals(options: EvalsRunOptions, deps: RunDeps = defaultRunDeps, extras: EvalExtras = extrasDefault, watchDeps: WatchDeps = defaultWatchDeps): Promise<number> {
  validateImprovement({ ...options, watch: true });
  if (options.checkpoint !== undefined || options.resume !== undefined) throw new UsageError("--watch cannot be combined with --checkpoint or --resume.");
  if (options.results !== undefined) throw new UsageError(`--watch cannot be combined with --results: watch mode writes each run to ${DEFAULT_EVAL_RESULTS_FILE}. Drop --results, or run once without --watch.`);
  if (options.validate || options.validateDataset) throw new UsageError("--watch cannot be combined with --validate or --validate-dataset.");
  if (options.filterFailing !== undefined || options.filterErrorsOnly !== undefined || options.filterFailingOnly !== undefined) throw new UsageError("--watch cannot be combined with --filter-failing, --filter-errors-only or --filter-failing-only: each re-run would pick a different saved run.");
  if (options.retryErrors !== undefined) throw new UsageError("--watch cannot be combined with --retry-errors.");
  const once: EvalsRunOptions = { ...options, watch: false, cache: options.cache ?? true };
  return watchAndRerun({ files: () => [...new Set([...evalsWatchFiles(options.config, deps.readText, options.extension), ...adHocWatchFiles(options)])], run: () => runRedteamEvals(once, deps, extras) }, watchDeps);
}

/** `-o sheets://...` writes the CSV table, so it goes with the default text format or --format csv. Throws UsageError. */
function sheetsDestination(raw: string, format: string): ReturnType<typeof parseSheetsDestination> {
  if (format !== "text" && format !== "csv") throw new UsageError(`-o ${raw.slice(0, 20)}... writes the result table to Google Sheets; use it with --format csv (or no --format), not ${format}.`);
  try { return parseSheetsDestination(raw); } catch (error) { throw new UsageError(stripControl(error instanceof Error ? error.message : String(error))); }
}

/**
 * Runs the `cases: - script: ...` generators before anything else reads the cases. They run the operator's own code, so they need
 * --unsafe-no-isolation like every other script; the worker is closed as soon as the cases are in.
 */
async function runCaseGenerators(evals: NonNullable<RedteamConfig["evals"]>, targetNames: readonly string[], options: EvalsRunOptions, deps: RunDeps): Promise<{ evals: NonNullable<RedteamConfig["evals"]>; notes: string[] }> {
  if (!evals.caseGenerators?.length) return { evals, notes: [] };
  if (!options.unsafeNoIsolation) throw new UsageError(`${options.config} uses a case generator script: ${SCRIPT_OPT_IN_MESSAGE}`);
  deps.err("warning: case generator scripts run on this machine with this user's access and are not sandboxed; use a throwaway directory and account.");
  const host = new ScriptHost({ baseDir: dirname(resolve(options.config)), enabled: true, parentEnv: deps.env });
  try { return await expandCaseGenerators(evals, generator => host.generate(generator.script, generator.config), { targetNames }); }
  catch (error) { if (error instanceof CaseGeneratorError) throw new UsageError(`${options.config}: ${stripControl(error.message).slice(0, 600)}`); throw error; }
  finally { await host.close(); }
}

export function registerRedteamEvalsCommand(redteam: Command, deps: RunDeps = defaultRunDeps): void {
  registerEvaluationRunner(redteam.command("evals"), deps);
}

export function registerEvaluationRunner(evals: Command, deps: RunDeps, defaultConfig?: string): void {
  addIsolationOptions(evals);
  addOutputOptions(addRunLabelOptions(addEnvFileOption(evals))
    .description(evals.description() || "Run the prompt evals in redteam.yaml: a prompt x case matrix with assertions against your chat, http, anthropic, bedrock or command targets, compared side by side; exits 1 below the pass threshold, 2 if inconclusive")
    .option("--config <file>", defaultConfig ? `Test configuration (default: ${defaultConfig})` : "The redteam.yaml with an evals: block (see `0 redteam init`); required")
    .option("--target <name>", "Evaluate only this target; repeat it (or separate names with commas) for several (default: every target except agents)", (value: string, previous: string[] = []) => [...previous, value])
    .option("--checkpoint <dir>", "Save each completed evaluation cell in a new private local directory (up to 10000 cells and 64 MiB)")
    .option("--resume <dir>", "Resume an interrupted evaluation from a trusted local checkpoint with the same settings")
    .option("--filter-targets <regex>", "Evaluate only targets whose name matches this regular expression (safe subset, case-insensitive)")
    .option("--filter-prompts <regex>", "Run only prompts whose id matches this regular expression (safe subset, case-insensitive)")
    .option("--format <format>", "text, json, md, junit, csv or html (one self-contained file, no external requests); default text, or the -o file's extension")
    .option("--results <file>", `Where to write the machine-readable results (default ${DEFAULT_EVAL_RESULTS_FILE})`)
    .option("--filter-tag <tag>", "Run only dataset rows with this tag (repeatable)", (value: string, previous: string[] = []) => [...previous, value])
    .option("--first <n>", "Run only the first n dataset rows (after --filter-tag)", (value: string) => Number(value))
    .option("--sample <n>", "Run a random sample of n dataset rows; reproducible with --seed", (value: string) => Number(value))
    .option("--seed <value>", "Seed for --sample (default 0), so the same rows are chosen every run")
    .option("--filter-pattern <regex>", "Run only cases whose id matches this regular expression (safe subset, case-insensitive)")
    .option("--filter-metadata <key=value>", "Run only dataset rows whose metadata key equals the value; key=a,b matches either, and repeated flags must all match (repeatable)", (value: string, previous: string[] = []) => [...previous, value])
    .option("--filter-range <a:b>", "Run only cases a to b-1 in config order (zero-based, end not included; either side may be left out), after the filters above")
    .option("--shard <i/n>", "Run only part i of n of the cases (contiguous, stable order; the n parts never overlap), after the filters above, e.g. one per CI job")
    .option("--filter-failing <run>", "Re-run only the cells that failed or were inconclusive in a saved eval run: a run id (or prefix), or `previous` for the newest saved eval run")
    .option("--filter-errors-only <run>", "Re-run only the cells that errored (the target gave no reply) in a saved eval run, as a new run: a run id (or prefix), or `previous`")
    .option("--filter-failing-only <run>", "Re-run only the cells that ran and failed or were inconclusive in a saved eval run, leaving out errors, as a new run: a run id (or prefix), or `previous`")
    .option("--retry-errors [run]", "Re-run only the cells that errored in a saved eval run (default the newest) and merge them into that run in place: same run id, the original kept where the retry errors again")
    .option("--validate", "Offline check, then stop without calling any target: the config, datasets (with the flags above), environment variable NAMES that are not set, script files and interpreters, a command's folder and the matrix size")
    .option("--validate-dataset <file>", "Check one dataset file (path relative to the config's folder, or an opted-in https://, hf:// or sharepoint:// source) and print its row count; runs no target")
    .option("--no-history", "Do not save this run to .redteam/runs/ next to the config")
    .option("--unsafe-no-isolation", "Same as --isolation none: command targets, stdio MCP servers and script targets and checks run with this user's access (only in a throwaway VM or container). Required for hooks, script prompts and requestTransform script steps")
    .option("--grader <names>", GRADER_FLAG_HELP)
    .option("--auto-improve <n>", "Generate 1 to 10 alternatives for one prompt, rank on development cases and verify the winner on held-out cases. Writes a recommendation without changing the prompt or suite gate", Number)
    .option("--min-savings <percent>", "With --auto-improve, require this much inference cost reduction on both splits (0–100). Missing costs are inconclusive", Number)
    .option("--suggest-prompts <n>", "Before the run, have your own generation model (the config's generation: block) write n variants (1 to 10) of each template prompt; they run as extra prompts next to the original and are listed in the report", (value: string) => Number(value))
    .option("-x, --extension <file:function>", "Call a hook script (.py, .js, .mjs or .cjs in the config's folder); the function beforeAll, afterEach or afterAll runs at that point, any other name runs at all three. Adds to the config's hooks: (repeatable)", (value: string, previous: string[] = []) => [...previous, value])
    .option("--require-complete", "With --model-outputs, reject missing replies for any selected prompt and case on each recorded target")
    .option("--model-outputs <file>", "Grade recorded replies from this JSON file instead of calling any target: a list of outputs (each graded against every case), a list of { case, prompt?, target?, output } records, or a saved evals results file. Model-graded checks still use the config's judge")
    .option("--var <name=value>", "Set a prompt variable on every case, over the case's and a dataset row's own value (repeatable)", (value: string, previous: string[] = []) => [...previous, value])
    .option("--prompt <file>", "Use the prompt in this text file instead of evals.prompts; a line of --- splits it into several (repeatable)", (value: string, previous: string[] = []) => [...previous, value])
    .option("--prompt-prefix <text>", "Text put in front of every prompt template")
    .option("--prompt-suffix <text>", "Text put after every prompt template")
    .option("--target-config <file>", "Use the targets in this YAML or JSON file (a list, or a targets: list) instead of the config's targets")
    .option("--tests <file>", "Use the rows of this CSV, TSV, JSON, JSONL or YAML file as the cases instead of evals.cases (same columns as an eval dataset)")
    .option("--min-pass <fraction>", "Share of cells that must pass, 0 to 1 (default: the config's evals.thresholds.minPass, else 1)", (value: string) => Number(value))
    .option("--baseline <file>", "Compare the attack success rate (failed / conclusive cells) of each target and case with a baseline saved by --save-baseline; a rise beyond --tolerance exits 1")
    .option("--save-baseline <file>", "Save this run's attack success rates as a deterministic JSON baseline (not saved when the run was stopped)")
    .option("--tolerance <pct>", "With --baseline: percentage points a rate may rise before it counts as a regression (0 to 100, default 0)", (value: string) => Number(value))
    .option("--judge-samples <k>", `Ask the model judge k times (odd, 1 to ${MAX_JUDGE_SAMPLES}) and take the majority verdict (default 1)`, (value: string) => Number(value))
    .option("--no-judge-cache", "Do not reuse stored judge verdicts (cache: ~/.0/judge-cache, or ZERO_JUDGE_CACHE_DIR; ZERO_JUDGE_CACHE=off also turns it off)")
    .option("--otlp-receive [port]", "Accept application spans on loopback for live HTTP evaluation requests (default 4318, 0 for a free port)")
    .option("--otlp-wait <ms>", "With --otlp-receive: wait up to this many milliseconds per request for spans (default 2000, maximum 60000)", Number)
    .option("--concurrency <n>", "Cells in flight at once (default 1; results keep matrix order)", (value: string) => Number(value))
    .option("--rate-limit <rps>", "Most requests per second to each target (default: unlimited)", (value: string) => Number(value))
    .option("--max-in-flight <n>", "Most requests in flight to each target (default: unlimited)", (value: string) => Number(value))
    .option("--retries <n>", "Retries per cell on HTTP 429, 5xx or a network error, with backoff and Retry-After (default 0)", (value: string) => Number(value))
    .option("--retry-max-wait <seconds>", "Most time one cell waits between retries (default 60)", (value: string) => Number(value))
    .option("--repeat <n>", `Run each cell n times (1 to ${REPEAT_MAX}, default 1) and report its pass rate and whether it is flaky; a cell passes only when every attempt passed, and the cache is off`, (value: string) => Number(value))
    .option("--cache", "Reuse replies from an on-disk cache (default off; errors are never cached)")
    .option("--no-cache", "Ignore the cache even if the config turns it on")
    .option("--cache-dir <dir>", `Cache folder (default ${DEFAULT_EVAL_CACHE_DIR})`)
    .option("--cache-ttl <hours>", "How long a cached reply stays valid (default 24)", (value: string) => Number(value))
    .option("--strict", "Exit 2 when a hook fails (default: report it as a warning and carry on)")
    .option("-w, --watch", "Run, then re-run whenever the config, a local dataset or a script file changes (cache on unless --no-cache); Ctrl-C to stop. Not with --results"), "the report (or sheets://<spreadsheet id>[/<tab>], alone: the result table goes to Google Sheets; opt-in, needs GOOGLE_APPLICATION_CREDENTIALS or GOOGLE_SHEETS_ACCESS_TOKEN)")
    .addHelpText("after", `\n${assertionHelp()}\n`)
    .action(async (raw: Omit<EvalsRunOptions, "retryErrors"> & { retryErrors?: string | true }) => {
      // Not a required option in commander's sense, so `evals generate-cases` can take its own --config.
      if (raw.config === undefined && defaultConfig) raw.config = defaultConfig;
      if (!raw.config) throw new UsageError("required option '--config <file>' not specified");
      const options: EvalsRunOptions = { ...raw, ...(raw.retryErrors !== undefined ? { retryErrors: raw.retryErrors === true ? "previous" : raw.retryErrors } : {}) } as EvalsRunOptions;
      process.exitCode = options.watch ? await watchRedteamEvals(options, deps) : await runRedteamEvals(options, deps);
    });
  registerGenerateCasesCommand(evals, deps);
  registerGenerateAssertionsCommand(evals, deps);
  registerEvalsImportCommand(evals, deps);
}
