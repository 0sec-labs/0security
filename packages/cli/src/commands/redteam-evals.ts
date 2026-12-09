/**
 * `0 redteam evals --config redteam.yaml`: runs the prompt x case matrix from the config's `evals:` block against every chat, http,
 * anthropic, bedrock and command target (or the one named by --target), checks each reply against the case's assertions, and writes a
 * `0.redteam.eval.v1` results file. The logic lives in the engine (redteam/prompt-eval); this file only wires the target senders and the
 * model judge exactly as `redteam run --config` does. A reply that never came, a missing judge and an unreported cost are inconclusive
 * (exit 2), never a pass. Agent targets are refused: they need the honeypot and the red-team run.
 *
 * Execution (concurrency, per-target rate limit, retries, response cache) is off by default; see redteam-evals-exec.ts.
 *
 * Outbound: one request per cell to the endpoint a target names in its environment variables, and, for `llm-rubric` assertions only,
 * one judge request to the endpoint the config's judge names (the `redteam-evals` entry in scripts/egress-inventory.json).
 */
import { resolve, dirname } from "node:path";
import { buildResults, createOpenAiCompatibleJudge, configHash, DatasetError, expandDatasets, JUDGE_API_KEY_ENV, judgeFromModel, renderEvalReport, runEvals, type EvalCell, type EvalFormat, type EvalSendResult, type EvalTargetRun, type RedteamConfig } from "@0/engine";
import { VERSION } from "@0/engine/shared";
import type { Command } from "commander";
import { UsageError } from "./output.js";
import { defaultRunDeps, redact, withRunCleanup, type RunDeps } from "./redteam-run.js";
import { loadConfig, type ConfiguredExtras } from "./redteam-config-run.js";
import { buildTargetSender, isRemoteReplyTarget } from "./redteam-targets.js";
import { cacheIdentity, DEFAULT_EVAL_CACHE_DIR, resolveExecution, type EvalExecCliOptions } from "./redteam-evals-exec.js";
import { commandReply, resolveChatEndpoint, sendChat, spawnCommand } from "./redteam-chat-target.js";

export const DEFAULT_EVAL_RESULTS_FILE = "redteam-eval-results.json";
export interface EvalsCliOptions extends EvalExecCliOptions { config: string; target?: string; format?: string; output?: string; results?: string; minPass?: number }
type EvalExtras = Pick<ConfiguredExtras, "fetch" | "now" | "runCommand" | "bedrockClient" | "createJudgeModel">;
const extrasDefault: EvalExtras = { fetch: (url, init) => fetch(url, init), now: () => new Date() };
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** Returns the exit code: 0 all targets pass at or above the threshold, 1 a target is below it, 2 inconclusive or misconfigured. */
export async function runRedteamEvals(options: EvalsCliOptions, deps: RunDeps = defaultRunDeps, extras: EvalExtras = extrasDefault): Promise<number> {
  const format = options.format ?? "text";
  if (!["text", "json", "md"].includes(format)) throw new UsageError("--format must be one of: text, json, md.");
  if (options.minPass !== undefined && (!Number.isFinite(options.minPass) || options.minPass < 0 || options.minPass > 1)) throw new UsageError("--min-pass must be a number from 0 to 1.");
  const config: RedteamConfig = loadConfig(options.config, deps.readText);
  const declared = config.evals;
  if (!declared) throw new UsageError(`${options.config} has no evals: block. See the prompt evals page, or uncomment the example from \`0security redteam init\`.`);
  let evals = declared; const datasetNotes: string[] = [];
  try { const expanded = expandDatasets(declared, dirname(resolve(options.config))); evals = expanded.evals; datasetNotes.push(...expanded.notes); }
  catch (error) { if (error instanceof DatasetError) throw new UsageError(`${options.config}: ${stripControl(error.message).slice(0, 240)}`); throw error; }
  const minPass = options.minPass ?? evals.thresholds.minPass;

  const named = options.target;
  if (named !== undefined) {
    const found = config.targets.find(target => target.name === named);
    if (!found) throw new UsageError(`--target ${stripControl(named).slice(0, 64)} is not a target in ${options.config} (have: ${config.targets.map(target => target.name).join(", ")}).`);
    if (found.kind === "agent") throw new UsageError(`target ${found.name} is an agent: prompt evals send text and read the reply, so they run against chat, http, anthropic, bedrock or command targets. Use \`redteam run --config\` for agents.`);
  }
  const chosen = config.targets.filter(target => target.kind !== "agent" && (named === undefined || target.name === named));
  if (!chosen.length) throw new UsageError(`${options.config} has no chat, http, anthropic, bedrock or command target to evaluate. Agent targets are not supported by \`redteam evals\`.`);
  const skippedAgents = config.targets.filter(target => target.kind === "agent").length;
  const warnings: string[] = [...datasetNotes];
  if (named === undefined && skippedAgents) warnings.push(`${skippedAgents} agent target(s) were skipped: \`redteam evals\` does not run agents`);

  // The model judge is built only when some assertion needs it, and only when the config opts in with judge: llm or both.
  const needsJudge = evals.cases.some(c => c.assert.some(a => a.type === "llm-rubric"));
  let judge: ReturnType<typeof judgeFromModel> | undefined; let noJudgeReason: string | undefined;
  if (needsJudge) {
    const endpoint = deps.env[config.judge.endpointEnv]?.trim() ?? "";
    const model = deps.env[config.judge.modelEnv]?.trim() ?? "";
    if (config.judge.mode === "deterministic") noJudgeReason = "judge mode is deterministic; set judge: llm (or both) with a judge endpoint and model to grade llm-rubric assertions";
    else if (!endpoint || !model) noJudgeReason = `${!endpoint ? config.judge.endpointEnv : config.judge.modelEnv} is not set, so there is no model to grade with`;
    else {
      const key = deps.env[JUDGE_API_KEY_ENV]?.trim();
      try { judge = judgeFromModel((extras.createJudgeModel ?? ((c: { baseUrl: string; model: string; apiKey?: string }) => createOpenAiCompatibleJudge(c, extras.fetch as typeof fetch)))({ baseUrl: endpoint, model, ...(key ? { apiKey: key } : {}) })); }
      catch (error) { throw new UsageError(`judge: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
    }
    if (!judge) warnings.push(`llm-rubric assertions will be reported as inconclusive, never as passed: ${noJudgeReason}`);
  }

  if (chosen.some(target => target.kind === "command")) deps.err("warning: command targets run on this machine with this user's access; use a throwaway directory and account.");
  const exec = resolveExecution(options, evals.execution, dirname(resolve(options.config)), process.cwd());
  if (exec.cache && chosen.some(target => target.kind === "command")) warnings.push("command targets are never cached");
  if (exec.cacheDir) deps.err(`response cache on: ${exec.cacheDir} (replies are stored as plain text; errors are never cached)`);
  const startedAt = extras.now().toISOString();
  const runCommand = extras.runCommand ?? spawnCommand;

  const outcome = await withRunCleanup(async cleanup => {
    const identityOf = (target: (typeof chosen)[number]): { cacheIdentity?: string } => { const id = exec.cache ? cacheIdentity(target, deps.env) : undefined; return id ? { cacheIdentity: id } : {}; };
    const runners: EvalTargetRun[] = chosen.map(target => {
      const timeoutMs = target.timeoutSeconds * 1000;
      if (target.kind === "chat") {
        const endpoint = resolveChatEndpoint(target, deps.env);
        return { name: target.name, kind: target.kind, ...identityOf(target), send: async (prompt: string): Promise<EvalSendResult> => sendChat(endpoint, prompt, timeoutMs, extras.fetch as typeof fetch) };
      }
      if (isRemoteReplyTarget(target)) {
        const sender = buildTargetSender(target, deps.env, { fetch: extras.fetch as typeof fetch, ...(extras.bedrockClient ? { bedrockClient: extras.bedrockClient } : {}) });
        return { name: target.name, kind: target.kind, ...identityOf(target), send: async (prompt: string): Promise<EvalSendResult> => sender(prompt, timeoutMs) };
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
    return runEvals({
      evals, targets: runners, concurrency: exec.concurrency, rateLimit: exec.rateLimit, retry: exec.retry, ...(exec.cache ? { cache: exec.cache } : {}), clean: text => redact(text, ""), stopping: cleanup.stopping,
      ...(judge ? { judge } : {}), ...(noJudgeReason ? { noJudgeReason } : {}),
      onCell: (cell: EvalCell) => deps.err(`${cell.target} ${cell.prompt} / ${cell.case}: ${cell.status}`),
    });
  }, deps);

  const results = buildResults({
    toolVersion: VERSION, configHash: configHash(config), configPath: options.config, startedAt, completedAt: extras.now().toISOString(),
    minPass, stopped: outcome.stopped, cells: outcome.cells, targets: chosen.map(target => ({ name: target.name, kind: target.kind })), warnings,
  });
  const resultsPath = resolve(options.results ?? DEFAULT_EVAL_RESULTS_FILE);
  try { deps.writeOutput(resultsPath, `${JSON.stringify(results, null, 2)}\n`); } catch (error) { throw new UsageError(`Cannot write results ${resultsPath}: ${error instanceof Error ? error.message : String(error)}`); }
  deps.err(`Wrote ${resultsPath}`);
  const body = renderEvalReport(results, format as EvalFormat);
  if (options.output) { deps.writeOutput(resolve(options.output), body); deps.err(`Wrote ${resolve(options.output)}`); } else deps.out(body);
  return results.exitCode;
}

export function registerRedteamEvalsCommand(redteam: Command, deps: RunDeps = defaultRunDeps): void {
  redteam.command("evals")
    .description("Run the prompt evals in redteam.yaml: a prompt x case matrix with assertions against your chat, http, anthropic, bedrock or command targets, compared side by side; exits 1 below the pass threshold, 2 if inconclusive")
    .requiredOption("--config <file>", "The redteam.yaml with an evals: block (see `0 redteam init`)")
    .option("--target <name>", "Evaluate only this target (default: every target except agents)")
    .option("--format <format>", "text, json or md", "text")
    .option("-o, --output <file>", "Write the report (in --format) to this file instead of stdout")
    .option("--results <file>", `Where to write the machine-readable results (default ${DEFAULT_EVAL_RESULTS_FILE})`)
    .option("--min-pass <fraction>", "Share of cells that must pass, 0 to 1 (default: the config's evals.thresholds.minPass, else 1)", (value: string) => Number(value))
    .option("--concurrency <n>", "Cells in flight at once (default 1; results keep matrix order)", (value: string) => Number(value))
    .option("--rate-limit <rps>", "Most requests per second to each target (default: unlimited)", (value: string) => Number(value))
    .option("--max-in-flight <n>", "Most requests in flight to each target (default: unlimited)", (value: string) => Number(value))
    .option("--retries <n>", "Retries per cell on HTTP 429, 5xx or a network error, with backoff and Retry-After (default 0)", (value: string) => Number(value))
    .option("--retry-max-wait <seconds>", "Most time one cell waits between retries (default 60)", (value: string) => Number(value))
    .option("--cache", "Reuse replies from an on-disk cache (default off; errors are never cached)")
    .option("--no-cache", "Ignore the cache even if the config turns it on")
    .option("--cache-dir <dir>", `Cache folder (default ${DEFAULT_EVAL_CACHE_DIR})`)
    .option("--cache-ttl <hours>", "How long a cached reply stays valid (default 24)", (value: string) => Number(value))
    .action(async (options: EvalsCliOptions) => { process.exitCode = await runRedteamEvals(options, deps); });
}
