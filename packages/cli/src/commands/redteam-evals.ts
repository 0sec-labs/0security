/**
 * `0 redteam evals --config redteam.yaml`: runs the prompt x case matrix from the config's `evals:` block against every chat, http,
 * anthropic, bedrock and command target (or the one named by --target), checks each reply against the case's assertions, and writes a
 * `0.redteam.eval.v1` results file. The logic lives in the engine (redteam/prompt-eval); this file only wires the target senders and the
 * model judge exactly as `redteam run --config` does. A reply that never came, a missing judge and an unreported cost are inconclusive
 * (exit 2), never a pass. Agent targets are refused: they need the honeypot and the red-team run.
 *
 * Execution (concurrency, per-target rate limit, retries, response cache) is off by default; see redteam-evals-exec.ts.
 * Command targets, stdio MCP servers, script targets and script assertions run in the engine sandbox (redteam-isolation.ts),
 * or on this machine with --unsafe-no-isolation.
 *
 * Outbound: one request per cell to the endpoint a target names in its environment variables, and, for model-graded assertions only (llm-rubric,
 * factuality, answer-relevance, context-faithfulness, context-relevance, g-eval, select-best), judge requests to the endpoint the config's judge names, and, for
 * `similar` with `mode: embedding` only, one request to the operator's own embeddings endpoint (the variables `evals.embeddings` names) (the `redteam-evals` entry in scripts/egress-inventory.json).
 */
import { resolve, dirname } from "node:path";
import { connectMcpTarget } from "@0/engine";
import { CampaignIsolation, collect, describeAttempt, ISOLATION_HELP, openIsolation, stampIsolation, type IsolationFlags } from "./redteam-isolation.js";
import { assertionHelp, buildResults, compareEvalBaseline, createDiskJudgeCache, createEmbedder, createOpenAiCompatibleJudge, defaultJudgeCacheDir, judgeCacheEnabled, MAX_JUDGE_SAMPLES, parseEvalBaseline, toEvalBaseline, type JudgeVerdictCache, nodeHistoryFs, configHash, DEFAULT_EMBEDDINGS_ENV, JUDGE_API_KEY_ENV, judgeFromModel, evalResultsToSuites, renderEvalHtml, renderEvalReport, renderTabular, runEvals, ScriptHost, SCRIPT_OPT_IN_MESSAGE, selectorFromModel, splitType, usageFromTokens, type EmbedFn, type EvalCell, type EvalSelector, type EvalFormat, type EvalSendResult, type EvalTargetRun, type RedteamConfig, type RemoteFetch } from "@0/engine";
import { VERSION } from "@0/engine/shared";
import type { Command } from "commander";
import { applyEvalFilters, doctorEvals, type EvalFilterOptions } from "./redteam-evals-checks.js";
import { UsageError } from "./output.js";
import { defaultRunDeps, redact, withRunCleanup, type RunDeps } from "./redteam-run.js";
import { loadConfig, type ConfiguredExtras } from "./redteam-config-run.js";
import { recordRun } from "./redteam-history.js";
import { buildTargetSender, isRemoteReplyTarget } from "./redteam-targets.js";
import { cacheIdentity, DEFAULT_EVAL_CACHE_DIR, resolveExecution, type EvalExecCliOptions } from "./redteam-evals-exec.js";
import { expandForCli, validationProblems, type EvalsDatasetOptions } from "./redteam-evals-datasets.js";
import { commandReply, resolveChatEndpoint, sendChat, spawnCommand } from "./redteam-chat-target.js";

export const DEFAULT_EVAL_RESULTS_FILE = "redteam-eval-results.json";
const EVAL_FORMATS = ["text", "json", "md", "junit", "csv", "html"];
export interface EvalsCliOptions extends EvalExecCliOptions, EvalFilterOptions { config: string; target?: string; format?: string; output?: string; results?: string; minPass?: number; baseline?: string; saveBaseline?: string; tolerance?: number; repeat?: number; judgeSamples?: number; /** False with --no-judge-cache. */ judgeCache?: boolean; noHistory?: boolean; history?: boolean; unsafeNoIsolation?: boolean; allowHost?: IsolationFlags["allowHost"]; sandboxRead?: IsolationFlags["sandboxRead"] }
export type EvalsRunOptions = EvalsCliOptions & EvalsDatasetOptions;
type EvalExtras = Pick<ConfiguredExtras, "fetch" | "now" | "runCommand" | "bedrockClient" | "createJudgeModel" | "historyFs" | "mcpConnect"> & { /** Builds the judge verdict cache; absent means no cache (tests). */ judgeCache?: () => JudgeVerdictCache };
const extrasDefault: EvalExtras = { fetch: (url, init) => fetch(url, init), now: () => new Date(), judgeCache: () => createDiskJudgeCache() };
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** Returns the exit code: 0 all targets pass at or above the threshold, 1 a target is below it, 2 inconclusive or misconfigured. */
export async function runRedteamEvals(options: EvalsRunOptions, deps: RunDeps = defaultRunDeps, extras: EvalExtras = extrasDefault): Promise<number> {
  const format = options.format ?? "text";
  if (!EVAL_FORMATS.includes(format)) throw new UsageError(`--format must be one of: ${EVAL_FORMATS.join(", ")}.`);
  if (options.minPass !== undefined && (!Number.isFinite(options.minPass) || options.minPass < 0 || options.minPass > 1)) throw new UsageError("--min-pass must be a number from 0 to 1.");
  if (options.tolerance !== undefined && (!Number.isFinite(options.tolerance) || options.tolerance < 0 || options.tolerance > 100)) throw new UsageError("--tolerance must be a percentage from 0 to 100.");
  if (options.tolerance !== undefined && !options.baseline) throw new UsageError("--tolerance applies to --baseline.");
  const repeat = options.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) throw new UsageError("--repeat must be a whole number from 1 to 20.");
  const samples = options.judgeSamples ?? 1;
  if (!Number.isInteger(samples) || samples < 1 || samples > MAX_JUDGE_SAMPLES || samples % 2 === 0) throw new UsageError(`--judge-samples must be an odd whole number from 1 to ${MAX_JUDGE_SAMPLES}.`);
  const config: RedteamConfig = loadConfig(options.config, deps.readText);
  let baseline: ReturnType<typeof parseEvalBaseline> | undefined;
  if (options.baseline) {
    let text: string;
    try { text = deps.readText(resolve(options.baseline)); } catch (error) { throw new UsageError(`Cannot read baseline ${options.baseline}: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
    baseline = parseEvalBaseline(text);
    if (!baseline.ok) throw new UsageError(`Invalid baseline ${options.baseline}: ${baseline.error}.`);
  }
  const declared = config.evals;
  if (!declared) throw new UsageError(`${options.config} has no evals: block. See the prompt evals page, or uncomment the example from \`0security redteam init\`.`);
  const validating = options.validate || options.validateDataset;
  const expanded = await expandForCli(declared, dirname(resolve(options.config)), options.config, options, extras.fetch as unknown as RemoteFetch);
  const named = options.target;
  if (named !== undefined) {
    const found = config.targets.find(target => target.name === named);
    if (!found) throw new UsageError(`--target ${stripControl(named).slice(0, 64)} is not a target in ${options.config} (have: ${config.targets.map(target => target.name).join(", ")}).`);
    if (found.kind === "agent") throw new UsageError(`target ${found.name} is an agent: prompt evals send text and read the reply, so they run against chat, http, anthropic, bedrock or command targets. Use \`redteam run --config\` for agents.`);
  }
  const chosen = config.targets.filter(target => target.kind !== "agent" && (named === undefined || target.name === named));
  if (!chosen.length) throw new UsageError(`${options.config} has no chat, http, anthropic, bedrock or command target to evaluate. Agent targets are not supported by \`redteam evals\`.`);
  const filters = applyEvalFilters(expanded.evals, options, options.config, chosen.map(target => target.name), extras.historyFs ?? nodeHistoryFs);
  const evals = filters.evals; const datasetNotes = [...expanded.notes, ...filters.notes];
  if (validating) {
    const problems = validationProblems(evals).map(p => `problem: ${p}`);
    const lines = [...datasetNotes];
    if (options.validate) {
      const doctor = await doctorEvals({ config, evals, targets: chosen, configPath: options.config, env: deps.env, isDir: deps.isDir });
      problems.push(...doctor.problems.map(p => `problem: ${p}`));
      lines.push(...doctor.ok.map(o => `ok: ${o}`), ...doctor.warnings.map(w => `warning: ${w}`));
    }
    if (problems.length) { deps.out(`${[...lines, ...problems].map(stripControl).join("\n")}\n`); return 2; }
    deps.out(`${[...lines, `${evals.cases.length} case${evals.cases.length === 1 ? "" : "s"} x ${evals.prompts.length} prompt${evals.prompts.length === 1 ? "" : "s"} would run; nothing was sent to any target`].map(stripControl).join("\n")}\n`);
    return 0;
  }
  if (filters.nothingToRun) { deps.out(`${stripControl(filters.nothingToRun)}.\n`); return 0; }
  const minPass = options.minPass ?? evals.thresholds.minPass;

  const skippedAgents = config.targets.filter(target => target.kind === "agent").length;
  const warnings: string[] = [...datasetNotes];
  if (named === undefined && skippedAgents) warnings.push(`${skippedAgents} agent target(s) were skipped: \`redteam evals\` does not run agents`);

  // The model judge is built only when some assertion needs it, and only when the config opts in with judge: llm or both.
  const bases = evals.cases.flatMap(c => c.assert.map(a => splitType(a.type)?.base));
  const needsJudge = bases.some(base => base === "llm-rubric" || base === "factuality" || base === "answer-relevance" || base === "context-faithfulness" || base === "context-relevance" || base === "g-eval" || base === "select-best");
  let judge: ReturnType<typeof judgeFromModel> | undefined; let select: EvalSelector | undefined; let noJudgeReason: string | undefined;
  if (needsJudge) {
    const endpoint = deps.env[config.judge.endpointEnv]?.trim() ?? "";
    const model = deps.env[config.judge.modelEnv]?.trim() ?? "";
    if (config.judge.mode === "deterministic") noJudgeReason = "judge mode is deterministic; set judge: llm (or both) with a judge endpoint and model to grade llm-rubric assertions";
    else if (!endpoint || !model) noJudgeReason = `${!endpoint ? config.judge.endpointEnv : config.judge.modelEnv} is not set, so there is no model to grade with`;
    else {
      const key = deps.env[JUDGE_API_KEY_ENV]?.trim();
      try {
        const judgeModel = (extras.createJudgeModel ?? ((c: { baseUrl: string; model: string; apiKey?: string }) => createOpenAiCompatibleJudge(c, extras.fetch as typeof fetch)))({ baseUrl: endpoint, model, ...(key ? { apiKey: key } : {}) });
        const cache = options.judgeCache === false || !judgeCacheEnabled(deps.env) ? undefined : extras.judgeCache?.();
        if (cache) deps.err(`judge verdict cache on: ${defaultJudgeCacheDir(deps.env)} (conclusive verdicts only; turn off with --no-judge-cache or ${"ZERO_JUDGE_CACHE=off"})`);
        judge = judgeFromModel(judgeModel, { ...(cache ? { cache } : {}), ...(samples > 1 ? { samples } : {}) }); select = selectorFromModel(judgeModel);
      }
      catch (error) { throw new UsageError(`judge: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
    }
    if (!judge) warnings.push(`model-graded assertions (llm-rubric, factuality, answer-relevance, context-faithfulness, context-relevance, g-eval, select-best) will be reported as inconclusive, never as passed: ${noJudgeReason}`);
  }

  // The embeddings endpoint is opt-in: only an assertion `similar` with `mode: embedding` reads these variables, and nothing is sent when they are unset.
  let embed: EmbedFn | undefined; let noEmbedReason: string | undefined;
  if (evals.cases.some(c => c.assert.some(a => splitType(a.type)?.base === "similar" && (a as { mode?: string }).mode === "embedding"))) {
    const names = evals.embeddings ?? DEFAULT_EMBEDDINGS_ENV;
    const baseUrl = deps.env[names.baseUrlEnv]?.trim() ?? "", model = deps.env[names.modelEnv]?.trim() ?? "", key = deps.env[names.apiKeyEnv]?.trim();
    if (!baseUrl || !model) noEmbedReason = `${!baseUrl ? names.baseUrlEnv : names.modelEnv} is not set, so there is no embeddings endpoint to call`;
    else {
      try { embed = createEmbedder({ baseUrl, model, ...(key ? { apiKey: key } : {}) }, extras.fetch as typeof fetch); }
      catch (error) { throw new UsageError(`embeddings: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
    }
    if (!embed) warnings.push(`similar assertions in embedding mode will be reported as inconclusive, never as passed: ${noEmbedReason}`);
  }

  // Command targets, stdio MCP servers and scripts start processes: in the sandbox (a fresh copy of the config's folder and each
  // command's cwd), or on this machine with --unsafe-no-isolation, the same as `redteam run --config`.
  const configDir = dirname(resolve(options.config));
  const local = chosen.filter(target => target.kind === "command" || (target.kind === "mcp" && target.command !== undefined));
  const usesScripts = evals.cases.some(c => c.assert.some(a => a.type === "script")) || chosen.some(target => target.kind === "script");
  const campaign = new CampaignIsolation();
  if (local.length || usesScripts) {
    const cwds = local.map(target => resolve(configDir, target.kind === "command" ? target.cwd ?? "." : "."));
    try { campaign.attach(await openIsolation(options, { sources: [configDir, ...cwds], skip: [resolve(options.results ?? DEFAULT_EVAL_RESULTS_FILE), options.output && resolve(options.output), options.saveBaseline && resolve(options.saveBaseline)], env: deps.env, err: deps.err }, deps.sandbox)); }
    catch (error) { if (error instanceof UsageError && usesScripts && !local.length && /No sandbox/.test(error.message)) throw new UsageError(`${options.config} uses script checks or a script target: ${SCRIPT_OPT_IN_MESSAGE}`); throw error; }
    if (!campaign.session) deps.err(`warning: --unsafe-no-isolation: ${[...local.map(target => `${target.kind} target ${target.name}`), ...(usesScripts ? ["scripts"] : [])].join(", ")} run on this machine with this user's access; use a throwaway directory and account.`);
  }
  const scriptSandbox = usesScripts ? await campaign.scriptSandbox() : undefined;
  const scripts = new ScriptHost({ baseDir: configDir, enabled: usesScripts, parentEnv: deps.env, ...(scriptSandbox ? { sandbox: scriptSandbox } : {}) });
  const exec = resolveExecution(options, evals.execution, dirname(resolve(options.config)), process.cwd());
  if (exec.cache && chosen.some(target => target.kind === "command")) warnings.push("command targets are never cached");
  if (exec.cache && chosen.some(target => target.kind === "script")) warnings.push("script targets are never cached");
  if (repeat > 1 && exec.cache) warnings.push("--repeat with the response cache on repeats cached replies, so the repeats add no information; use --no-cache");
  if (exec.cacheDir) deps.err(`response cache on: ${exec.cacheDir} (replies are stored as plain text; errors are never cached)`);
  const startedAt = extras.now().toISOString();
  let commandCalls = 0;
  const runCommand = campaign.commandRunner(extras.runCommand ?? spawnCommand, spec => `command call ${++commandCalls}: ${spec.command.slice(0, 60)}`);
  const mcpConnect = campaign.mcpConnect(extras.mcpConnect ?? connectMcpTarget);

  const outcome = await withRunCleanup(async cleanup => {
    const identityOf = (target: (typeof chosen)[number]): { cacheIdentity?: string } => { const id = exec.cache ? cacheIdentity(target, deps.env) : undefined; return id ? { cacheIdentity: id } : {}; };
    const runners: EvalTargetRun[] = chosen.map(target => {
      const timeoutMs = target.timeoutSeconds * 1000;
      if (target.kind === "chat") {
        const endpoint = resolveChatEndpoint(target, deps.env);
        return { name: target.name, kind: target.kind, ...identityOf(target), send: async (prompt: string): Promise<EvalSendResult> => sendChat(endpoint, prompt, timeoutMs, extras.fetch as typeof fetch) };
      }
      if (isRemoteReplyTarget(target)) {
        const sender = buildTargetSender(target, deps.env, { fetch: extras.fetch as typeof fetch, ...(extras.bedrockClient ? { bedrockClient: extras.bedrockClient } : {}), mcp: { baseDir: configDir, warn: deps.err, connect: mcpConnect } });
        return { name: target.name, kind: target.kind, ...identityOf(target), send: async (prompt: string): Promise<EvalSendResult> => sender(prompt, timeoutMs) };
      }
      if (target.kind === "script") {
        const script = target;
        return { name: script.name, kind: script.kind, send: async (prompt: string, context): Promise<EvalSendResult> => {
          const answer = await scripts.send(script, script.name, prompt, { ...(context ? { vars: context.vars, case: context.case, promptId: context.prompt } : {}) });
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
        send: async (prompt: string): Promise<EvalSendResult> => {
          const env: Record<string, string> = { PATH: deps.env["PATH"] ?? "/usr/bin:/bin" };
          for (const name of command.env) { const value = deps.env[name]; if (value !== undefined) env[name] = value; }
          const answer = commandReply(await runCommand({ command: command.command, cwd, env, input: prompt, timeoutMs, track: cleanup.track }));
          cleanup.untrack();
          return answer;
        },
      };
    });
    const cells: EvalCell[] = []; let stopped = false;
    for (let round = 0; round < repeat && !stopped; round++) {
      const one = await runEvals({
      evals, targets: runners.map((runner, index) => (chosen[index]!.transform ? { ...runner, transform: chosen[index]!.transform } : runner)), ...(filters.include ? { include: filters.include } : {}), concurrency: exec.concurrency, rateLimit: exec.rateLimit, retry: exec.retry, ...(exec.cache ? { cache: exec.cache } : {}), ...(config.pricing ? { pricing: config.pricing } : {}), clean: text => redact(text, ""), stopping: cleanup.stopping, ...(usesScripts ? { script: (assertion, reply, context) => scripts.assertion(assertion, reply, context) } : {}),
      ...(judge ? { judge } : {}), ...(select ? { select } : {}), ...(noJudgeReason ? { noJudgeReason } : {}),
      ...(embed ? { embed } : {}), ...(noEmbedReason ? { noEmbedReason } : {}),
      onCell: (cell: EvalCell) => deps.err(`${repeat > 1 ? `[${round + 1}/${repeat}] ` : ""}${cell.target} ${cell.prompt} / ${cell.case}: ${cell.status}`),
      });
      cells.push(...one.cells); stopped = one.stopped || cleanup.stopping();
    }
    return { cells, stopped };
  }, deps).finally(async () => { await scripts.close(); await campaign.finish(); });
  for (const a of campaign.attempts) deps.err(`isolation: ${stripControl(a.run)}: ${stripControl(describeAttempt(a))}`);

  // Regression gate: compare the attack success rate (failed / conclusive cells) with the baseline before the exit code is decided.
  const regressions = baseline?.ok ? compareEvalBaseline(outcome.cells, baseline.value, options.tolerance ?? 0) : [];
  for (const regression of regressions) warnings.push(`regression against the baseline: ${regression.reason}`);
  const results = buildResults({
    toolVersion: VERSION, configHash: configHash(config), configPath: options.config, startedAt, completedAt: extras.now().toISOString(),
    minPass, stopped: outcome.stopped, cells: outcome.cells, targets: chosen.filter(target => !filters.include || outcome.cells.some(cell => cell.target === target.name)).map(target => ({ name: target.name, kind: target.kind })), warnings,
  });
  if (regressions.length && results.exitCode === 0) results.exitCode = 1;
  if (options.saveBaseline) {
    if (outcome.stopped) deps.err("warning: the run was stopped early, so no baseline was saved");
    else {
      try { deps.writeOutput(resolve(options.saveBaseline), `${JSON.stringify(toEvalBaseline(outcome.cells), null, 2)}\n`); } catch (error) { throw new UsageError(`Cannot write baseline ${options.saveBaseline}: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
      deps.err(`Wrote ${resolve(options.saveBaseline)}`);
    }
  }
  const resultsPath = resolve(options.results ?? DEFAULT_EVAL_RESULTS_FILE);
  const isolationFields = { isolation: campaign.report.isolation, ...(campaign.session ? { sandbox: { ...(campaign.report.backend ? { backend: campaign.report.backend } : {}), allowHosts: campaign.report.allowHosts ?? [], attempts: campaign.attempts } } : {}) };
  try { deps.writeOutput(resultsPath, `${JSON.stringify({ ...results, ...isolationFields }, null, 2)}\n`); } catch (error) { throw new UsageError(`Cannot write results ${resultsPath}: ${error instanceof Error ? error.message : String(error)}`); }
  deps.err(`Wrote ${resultsPath}`);
  if (!options.noHistory && options.history !== false) { const id = recordRun({ kind: "eval", results, config: options.config, configHash: configHash(config) }, { err: deps.err, fs: extras.historyFs ?? nodeHistoryFs }); if (id) deps.err(`Saved as run ${id}. See: 0security redteam history list --config ${options.config}`); }
  const rendered = format === "html" ? renderEvalHtml(results) : format === "junit" || format === "csv" ? renderTabular(evalResultsToSuites(results), format) : renderEvalReport(results, format as EvalFormat);
  const body = stampIsolation(rendered, format, campaign.report, { attempts: campaign.attempts.length });
  if (options.output) { deps.writeOutput(resolve(options.output), body); deps.err(`Wrote ${resolve(options.output)}`); } else deps.out(body);
  return results.exitCode;
}

export function registerRedteamEvalsCommand(redteam: Command, deps: RunDeps = defaultRunDeps): void {
  redteam.command("evals")
    .description("Run the prompt evals in redteam.yaml: a prompt x case matrix with assertions against your chat, http, anthropic, bedrock or command targets, compared side by side; exits 1 below the pass threshold, 2 if inconclusive")
    .requiredOption("--config <file>", "The redteam.yaml with an evals: block (see `0 redteam init`)")
    .option("--target <name>", "Evaluate only this target (default: every target except agents)")
    .option("--format <format>", "text, json, md, junit, csv or html (one self-contained file, no external requests)", "text")
    .option("-o, --output <file>", "Write the report (in --format) to this file instead of stdout")
    .option("--results <file>", `Where to write the machine-readable results (default ${DEFAULT_EVAL_RESULTS_FILE})`)
    .option("--filter-tag <tag>", "Run only dataset rows with this tag (repeatable)", (value: string, previous: string[] = []) => [...previous, value])
    .option("--first <n>", "Run only the first n dataset rows (after --filter-tag)", (value: string) => Number(value))
    .option("--sample <n>", "Run a random sample of n dataset rows; reproducible with --seed", (value: string) => Number(value))
    .option("--seed <value>", "Seed for --sample (default 0), so the same rows are chosen every run")
    .option("--filter-pattern <regex>", "Run only cases whose id matches this regular expression (safe subset, case-insensitive)")
    .option("--filter-failing <run>", "Re-run only the cells that failed or were inconclusive in a saved eval run: a run id (or prefix), or `previous` for the newest saved eval run")
    .option("--validate", "Offline check, then stop without calling any target: the config, datasets (with the flags above), environment variable NAMES that are not set, script files and interpreters, a command's folder and the matrix size")
    .option("--validate-dataset <file>", "Check one dataset file (path relative to the config's folder, or an opted-in https:// or hf:// source) and print its row count; runs no target")
    .option("--no-history", "Do not save this run to .redteam/runs/ next to the config")
    .option("--allow-host <host:port>", ISOLATION_HELP.allowHost, collect)
    .option("--sandbox-read <dir>", ISOLATION_HELP.sandboxRead, collect)
    .option("--unsafe-no-isolation", `${ISOLATION_HELP.unsafe}. Applies to command targets, stdio MCP servers, script assertions and script targets`)
    .option("--min-pass <fraction>", "Share of cells that must pass, 0 to 1 (default: the config's evals.thresholds.minPass, else 1)", (value: string) => Number(value))
    .option("--baseline <file>", "Compare the attack success rate (failed / conclusive cells) of each target and case with a baseline saved by --save-baseline; a rise beyond --tolerance exits 1")
    .option("--save-baseline <file>", "Save this run's attack success rates as a deterministic JSON baseline (not saved when the run was stopped)")
    .option("--tolerance <pct>", "With --baseline: percentage points a rate may rise before it counts as a regression (0 to 100, default 0)", (value: string) => Number(value))
    .option("--repeat <n>", "Run the whole matrix n times (1 to 20) and count every run, so rates are measured over more samples", (value: string) => Number(value))
    .option("--judge-samples <k>", `Ask the model judge k times (odd, 1 to ${MAX_JUDGE_SAMPLES}) and take the majority verdict (default 1)`, (value: string) => Number(value))
    .option("--no-judge-cache", "Do not reuse stored judge verdicts (cache: ~/.0/judge-cache, or ZERO_JUDGE_CACHE_DIR; ZERO_JUDGE_CACHE=off also turns it off)")
    .option("--concurrency <n>", "Cells in flight at once (default 1; results keep matrix order)", (value: string) => Number(value))
    .option("--rate-limit <rps>", "Most requests per second to each target (default: unlimited)", (value: string) => Number(value))
    .option("--max-in-flight <n>", "Most requests in flight to each target (default: unlimited)", (value: string) => Number(value))
    .option("--retries <n>", "Retries per cell on HTTP 429, 5xx or a network error, with backoff and Retry-After (default 0)", (value: string) => Number(value))
    .option("--retry-max-wait <seconds>", "Most time one cell waits between retries (default 60)", (value: string) => Number(value))
    .option("--cache", "Reuse replies from an on-disk cache (default off; errors are never cached)")
    .option("--no-cache", "Ignore the cache even if the config turns it on")
    .option("--cache-dir <dir>", `Cache folder (default ${DEFAULT_EVAL_CACHE_DIR})`)
    .option("--cache-ttl <hours>", "How long a cached reply stays valid (default 24)", (value: string) => Number(value))
    .addHelpText("after", `\n${assertionHelp()}\n`)
    .action(async (options: EvalsRunOptions) => { process.exitCode = await runRedteamEvals(options, deps); });
}
