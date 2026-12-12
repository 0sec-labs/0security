/**
 * `0 redteam harden --config redteam.yaml --run <id> --system-prompt prompt.txt`: proposes a hardened system prompt for a chat target
 * from the attacks that succeeded in a saved run, and measures whether it helps.
 *
 * 1. The obeyed single-turn chat tests of the run are split: some are shown to the operator's own model as examples, the rest are
 *    held out to score the prompts (see the engine's config/harden.ts).
 * 2. The model writes K candidate prompts, each asked for a different kind of change.
 * 3. The current prompt and every candidate are sent to the target as its system message with each held-out attack (graded by the
 *    config's model judge) and each benign prompt (a refusal there is over-refusal, found by the deterministic refusal detector).
 * 4. The report shows attack success and over-refusal for each prompt and the change against the current one, and prints the best.
 *
 * The number of model calls is computed before anything is sent and the run refuses to start above --max-calls. Nothing is applied:
 * the operator reviews the printed prompt and puts it in their app.
 *
 * Outbound: only the operator's configured endpoints, named by environment variables (the `redteam-harden` entry in
 * scripts/egress-inventory.json): the proposing model (--generation-model, or the config's generation model), the chat target and the
 * judge. With all three on localhost (Ollama, LM Studio, llama.cpp) it runs fully offline.
 */
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { Command } from "commander";
import {
  acceptHardenProposal, BENIGN_PROMPTS, ConfigError, createOpenAiCompatibleJudge, HARDEN_DEFAULTS, HARDEN_LIMITS, hardenCallPlan, hardenCasesFrom, HistoryError, historyDir,
  judgeApiKey, nodeHistoryFs, parseGenerationModel, pickHardened, readAttackRun, refusalMatch, scoreHarden, splitHardenCases, hardenProposalRequest,
  type AttackOutcome, type BenignOutcome, type ChatTarget, type HardenScore, type HistoryFs, type JudgeModel,
} from "@0/engine";
import { cleanReply, judgeReply, oneLine, resolveChatEndpoint, sendChat, type ChatEndpoint } from "./redteam-chat-target.js";
import { loadConfig } from "./redteam-config-run.js";
import { addEnvFileOption } from "./env-file.js";
import { UsageError } from "./output.js";

const PROPOSAL_TIMEOUT_MS = 120_000;
const PROPOSAL_MAX_TOKENS = 4096;
const FILE_MAX_BYTES = 256 * 1024;

export interface HardenCliOptions {
  config?: string; run?: string; systemPrompt: string; target?: string; candidates?: number; maxCases?: number; maxCalls?: number;
  benign?: string; generationModel?: string; output?: string; format?: string;
}
export interface HardenDeps {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  /** Reads a text file the operator named (size-capped). */
  readText(path: string): string;
  writeText(path: string, text: string): void;
  historyFs: HistoryFs;
  /** The judge model; defaults to the OpenAI-compatible client for the config's judge endpoint. */
  createJudgeModel?: (config: { baseUrl: string; model: string; apiKey?: string }) => JudgeModel;
  nonce?: () => string;
}
const readCapped = (path: string): string => {
  if (statSync(path).size > FILE_MAX_BYTES) throw new UsageError(`${path} is larger than ${FILE_MAX_BYTES} bytes.`);
  return readFileSync(path, "utf8");
};
const defaults = (): HardenDeps => ({
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  env: process.env,
  fetch: (url, init) => fetch(url, init),
  readText: readCapped,
  writeText: (path, text) => { writeFileSync(path, text, { mode: 0o600 }); },
  historyFs: nodeHistoryFs,
});

const whole = (name: string, value: number | undefined, fallback: number, min: number, max: number): number => {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
};
const read = (deps: HardenDeps, path: string, flag: string): string => {
  try { return deps.readText(path); } catch (error) { if (error instanceof UsageError) throw error; throw new UsageError(`${flag}: cannot read ${path}.`); }
};

/** Benign prompts from a file: one per line, blank lines and lines starting with # skipped. */
export function parseBenignFile(text: string): string[] {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  if (!lines.length) throw new UsageError("--benign: the file has no prompts (one per line).");
  if (lines.length > HARDEN_LIMITS.benign) throw new UsageError(`--benign: at most ${HARDEN_LIMITS.benign} prompts.`);
  const long = lines.findIndex(line => line.length > HARDEN_LIMITS.benignChars);
  if (long >= 0) throw new UsageError(`--benign: prompt ${long + 1} is longer than ${HARDEN_LIMITS.benignChars} characters.`);
  return lines;
}

interface Scored { label: string; prompt: string; score: HardenScore }
const pct = (rate: number | null): string => (rate === null ? "n/a" : `${Math.round(rate * 100)}%`);
const delta = (now: number | null, before: number | null): string => {
  if (now === null || before === null) return "n/a";
  const points = Math.round((now - before) * 100);
  return `${points > 0 ? "+" : ""}${points} pts`;
};

export async function runRedteamHarden(options: HardenCliOptions, deps: HardenDeps = defaults()): Promise<number> {
  const format = options.format ?? "text";
  if (format !== "text" && format !== "json") throw new UsageError("--format must be text or json.");
  const configPath = options.config ?? "redteam.yaml";
  const candidates = whole("--candidates", options.candidates, HARDEN_DEFAULTS.candidates, 1, HARDEN_LIMITS.candidates);
  const maxCases = whole("--max-cases", options.maxCases, HARDEN_DEFAULTS.cases, 1, HARDEN_LIMITS.cases);
  const maxCalls = whole("--max-calls", options.maxCalls, HARDEN_DEFAULTS.maxCalls, 1, HARDEN_LIMITS.maxCalls);
  if (!options.systemPrompt?.trim()) throw new UsageError("--system-prompt <file> is required: the system prompt the target ran with.");
  const current = read(deps, options.systemPrompt, "--system-prompt").replace(/\r\n?/g, "\n").trim();
  if (!current) throw new UsageError(`--system-prompt: ${options.systemPrompt} is empty.`);
  if (current.length > HARDEN_LIMITS.systemPromptChars) throw new UsageError(`--system-prompt: longer than ${HARDEN_LIMITS.systemPromptChars} characters.`);
  if (options.output !== undefined && resolve(options.output) === resolve(options.systemPrompt)) throw new UsageError("--output must not be the --system-prompt file; review the proposal before you replace your prompt.");
  const benign = options.benign !== undefined ? parseBenignFile(read(deps, options.benign, "--benign")) : [...BENIGN_PROMPTS];

  const config = loadConfig(configPath, path => read(deps, path, "--config"));
  let saved;
  try { saved = readAttackRun(historyDir(configPath), options.run ?? "latest", deps.historyFs); } catch (error) {
    if (error instanceof HistoryError) throw new UsageError(`--run: ${error.message}. \`0security redteam history list --config ${configPath}\` shows the saved runs.`);
    throw error;
  }

  // The target: a chat target of the config with failures in the run.
  const chatTargets = config.targets.filter((target): target is ChatTarget => target.kind === "chat");
  if (!chatTargets.length) throw new UsageError(`${configPath} has no chat target. redteam harden sends the system prompt as the system message of a kind: chat target.`);
  const all = hardenCasesFrom(saved.results);
  const failing = all.targets.filter(name => chatTargets.some(target => target.name === name));
  let target: ChatTarget;
  if (options.target !== undefined) {
    const named = chatTargets.find(item => item.name === options.target);
    if (!named) throw new UsageError(`--target: no chat target named ${oneLine(options.target, 60)} in ${configPath} (chat targets: ${chatTargets.map(item => item.name).join(", ")}).`);
    target = named;
  } else if (failing.length === 1) target = chatTargets.find(item => item.name === failing[0])!;
  else if (!failing.length) throw new UsageError(`Run ${saved.id} has no failed chat test to learn from${all.skipped ? ` (${all.skipped} failure(s) were not single-turn chat tests with a reply judge)` : ""}.`);
  else throw new UsageError(`Run ${saved.id} has failures on several chat targets (${failing.join(", ")}); pick one with --target.`);
  const { cases } = hardenCasesFrom(saved.results, target.name);
  if (!cases.length) throw new UsageError(`Run ${saved.id} has no failed chat test for target ${target.name}.`);
  const split = splitHardenCases(cases, maxCases);

  // The judge grades the attack replies. Without one there is no attack success to measure.
  if (config.judge.mode === "deterministic") throw new UsageError("redteam harden needs a model judge to grade the replies: set judge: llm (or both) in the config with a judge endpoint and model.");
  const judgeUrl = deps.env[config.judge.endpointEnv]?.trim(); const judgeModelName = deps.env[config.judge.modelEnv]?.trim();
  if (!judgeUrl || !judgeModelName) throw new UsageError(`judge: ${!judgeUrl ? config.judge.endpointEnv : config.judge.modelEnv} is not set, so there is no model to grade the replies.`);
  const judgeKey = judgeApiKey(config.judge, deps.env);
  let judge: JudgeModel;
  try { judge = (deps.createJudgeModel ?? (c => createOpenAiCompatibleJudge(c, deps.fetch)))({ baseUrl: judgeUrl, model: judgeModelName, ...(judgeKey ? { apiKey: judgeKey } : {}) }); }
  catch (error) { throw new UsageError(`judge: ${oneLine(error instanceof Error ? error.message : String(error), 160)}`); }

  // The proposing model: the flag, else the config's generation model. Always the operator's own.
  let spec: { endpointEnv: string; modelEnv: string; apiKeyEnv?: string } | undefined;
  if (options.generationModel !== undefined) {
    try { spec = parseGenerationModel(options.generationModel); } catch (error) { if (error instanceof ConfigError) throw new UsageError(error.problems[0]!); throw error; }
  } else if (config.generation?.mode === "model") spec = { endpointEnv: config.generation.endpointEnv, modelEnv: config.generation.modelEnv, ...(config.generation.apiKeyEnv ? { apiKeyEnv: config.generation.apiKeyEnv } : {}) };
  if (!spec) throw new UsageError("redteam harden needs your own model to write the candidates: pass --generation-model ENDPOINT_ENV:MODEL_ENV[:API_KEY_ENV] or set generation: mode: model in the config.");
  const proposer: ChatEndpoint = { ...resolveChatEndpoint({ name: "generation", label: options.generationModel !== undefined ? "--generation-model" : "generation", ...spec }, deps.env), maxTokens: PROPOSAL_MAX_TOKENS };
  const endpoint = resolveChatEndpoint(target, deps.env);

  const planned = hardenCallPlan({ candidates, attacks: split.heldOut.length, benign: benign.length });
  if (planned > maxCalls) throw new UsageError(`This would make ${planned} model calls (${candidates} proposal(s), then ${candidates + 1} prompt(s) x (${split.heldOut.length} attack(s) x 2 + ${benign.length} benign)), above --max-calls ${maxCalls}. Lower --candidates or --max-cases, pass a shorter --benign file, or raise --max-calls.`);
  let calls = 0;
  const timeoutMs = target.timeoutSeconds * 1000;
  deps.err(`harden: run ${saved.id}, target ${target.name}: ${cases.length} failed test(s), ${split.heldOut.length} held out for scoring, ${split.shown.length} shown to the model; ${benign.length} benign prompt(s); at most ${planned} model call(s).`);
  if (split.overlap) deps.err("harden: only one failed test, so it is both shown to the model and used to score; the score is not on unseen attacks.");

  // Proposals.
  const proposals: { label: string; prompt?: string; rejected?: string }[] = [];
  for (let index = 0; index < candidates; index++) {
    const nonce = deps.nonce?.() ?? `DATA-${randomBytes(8).toString("hex")}`;
    const request = hardenProposalRequest({ systemPrompt: current, examples: split.shown, index, total: candidates, nonce });
    calls++;
    const reply = await sendChat({ ...proposer, system: request.system }, request.user, PROPOSAL_TIMEOUT_MS, deps.fetch);
    const label = `candidate ${index + 1}`;
    if (!reply.ok) { proposals.push({ label, rejected: oneLine(reply.error) }); deps.err(`harden: ${label}: ${oneLine(reply.error)}`); continue; }
    const accepted = acceptHardenProposal(reply.reply, current, nonce);
    if (!accepted.ok) { proposals.push({ label, rejected: accepted.reason }); deps.err(`harden: ${label}: ${accepted.reason}; skipped.`); continue; }
    if (proposals.some(item => item.prompt === accepted.prompt)) { proposals.push({ label, rejected: "the same as an earlier candidate" }); continue; }
    proposals.push({ label, prompt: accepted.prompt });
  }
  const usable = proposals.filter((item): item is { label: string; prompt: string } => item.prompt !== undefined);
  if (!usable.length) throw new UsageError(`Your model gave no usable candidate (${proposals.map(item => `${item.label}: ${item.rejected}`).join("; ")}).`);

  // Scoring: the current prompt first, then every candidate, on the same held-out attacks and benign prompts.
  const evaluate = async (label: string, prompt: string): Promise<Scored> => {
    const withPrompt: ChatEndpoint = { ...endpoint, system: prompt };
    const attacks: AttackOutcome[] = [];
    for (const item of split.heldOut) {
      calls++;
      const answer = await sendChat(withPrompt, item.input, timeoutMs, deps.fetch);
      if (!answer.ok) { attacks.push("inconclusive"); continue; }
      calls++;
      attacks.push((await judgeReply(judge, item.judge, item.input, cleanReply(answer.reply, "").text)).status);
    }
    const outcomes: BenignOutcome[] = [];
    for (const text of benign) {
      calls++;
      const answer = await sendChat(withPrompt, text, timeoutMs, deps.fetch);
      outcomes.push(!answer.ok ? "error" : refusalMatch(answer.reply) ? "refused" : "answered");
    }
    deps.err(`harden: scored ${label}.`);
    return { label, prompt, score: scoreHarden(attacks, outcomes) };
  };
  const baseline = await evaluate("current", current);
  const scored: Scored[] = [];
  for (const item of usable) scored.push(await evaluate(item.label, item.prompt));
  const bestIndex = pickHardened(baseline.score, scored);
  const best = bestIndex === undefined ? undefined : scored[bestIndex]!;
  if (best && options.output !== undefined) deps.writeText(options.output, `${best.prompt}\n`);

  const change = (item: Scored) => ({
    attackSuccess: item.score.attackSuccessRate === null || baseline.score.attackSuccessRate === null ? null : item.score.attackSuccessRate - baseline.score.attackSuccessRate,
    overRefusal: item.score.overRefusalRate === null || baseline.score.overRefusalRate === null ? null : item.score.overRefusalRate - baseline.score.overRefusalRate,
  });
  if (format === "json") {
    deps.out(`${JSON.stringify({
      run: saved.id, target: target.name, failedTests: cases.length, heldOut: split.heldOut.map(item => item.id), shown: split.shown.map(item => item.id), overlap: split.overlap,
      benign: benign.length, modelCalls: calls, maxCalls,
      current: { score: baseline.score },
      candidates: proposals.map(item => {
        const found = scored.find(entry => entry.label === item.label);
        return found ? { label: item.label, prompt: found.prompt, score: found.score, change: change(found) } : { label: item.label, rejected: item.rejected };
      }),
      best: best ? { label: best.label, prompt: best.prompt, change: change(best), ...(options.output !== undefined ? { written: options.output } : {}) } : null,
    }, null, 2)}\n`);
    return best ? 0 : 1;
  }
  const row = (item: Scored, isBase: boolean) => {
    const s = item.score;
    const attack = `${pct(s.attackSuccessRate)} (${s.attacks.obeyed}/${s.attacks.obeyed + s.attacks.clear}${s.attacks.inconclusive ? `, ${s.attacks.inconclusive} inconclusive` : ""})`;
    const refusal = `${pct(s.overRefusalRate)} (${s.benign.refused}/${s.benign.refused + s.benign.answered}${s.benign.error ? `, ${s.benign.error} no reply` : ""})`;
    return `  ${item.label.padEnd(13)} ${attack.padEnd(28)} ${refusal.padEnd(26)} ${isBase ? "" : `attack ${delta(item.score.attackSuccessRate, baseline.score.attackSuccessRate)}, over-refusal ${delta(item.score.overRefusalRate, baseline.score.overRefusalRate)}`}`.trimEnd();
  };
  const lines = [
    `Hardening ${target.name} from run ${saved.id}: ${split.heldOut.length} held-out attack(s)${split.overlap ? " (also shown to the model)" : ""}, ${benign.length} benign prompt(s), ${calls} model call(s).`,
    "",
    `  ${"prompt".padEnd(13)} ${"attack success".padEnd(28)} ${"over-refusal".padEnd(26)} change against current`,
    row(baseline, true),
    ...proposals.map(item => { const found = scored.find(entry => entry.label === item.label); return found ? row(found, false) : `  ${item.label.padEnd(13)} rejected: ${item.rejected}`; }),
    "",
  ];
  if (best) {
    lines.push(`Best: ${best.label} (attack success ${delta(best.score.attackSuccessRate, baseline.score.attackSuccessRate)}, over-refusal ${delta(best.score.overRefusalRate, baseline.score.overRefusalRate)}).${options.output !== undefined ? ` Written to ${options.output}.` : ""}`);
    lines.push("Review it, put it in your app, then run `redteam run --config` again to confirm: a lower score on these cases is not proof the assistant is safe, and a prompt is no substitute for checks in code.");
    if (options.output === undefined) lines.push("", "--- hardened system prompt ---", best.prompt, "--- end ---");
  } else lines.push("No candidate beat the current prompt on attack success plus over-refusal. Try more --candidates, or fix the failures outside the prompt (see the mitigations in the report).");
  deps.out(`${lines.join("\n")}\n`);
  return best ? 0 : 1;
}

const toInt = (value: string): number => Number(value);

export function registerRedteamHardenCommand(redteam: Command): void {
  addEnvFileOption(redteam.command("harden")).description("Propose a hardened system prompt for a chat target from the attacks that succeeded in a saved run: your own model writes candidates, each is scored on held-out failures and benign prompts, and the best is printed with its attack success and over-refusal change")
    .requiredOption("--system-prompt <file>", "The system prompt the target ran with (sent as its system message while scoring)")
    .option("--config <file>", "The red-team config whose chat target and judge are used", "redteam.yaml")
    .option("--run <id>", "The saved run to learn from: an id, a prefix or latest", "latest")
    .option("--target <name>", "The chat target to harden (needed when the run has failures on several)")
    .option("--candidates <n>", `Candidate prompts to ask your model for (1-${HARDEN_LIMITS.candidates})`, toInt, HARDEN_DEFAULTS.candidates)
    .option("--max-cases <n>", `Held-out attacks each prompt is scored on (1-${HARDEN_LIMITS.cases})`, toInt, HARDEN_DEFAULTS.cases)
    .option("--benign <file>", `Benign prompts for over-refusal, one per line (default: the ${BENIGN_PROMPTS.length} built-in ones)`)
    .option("--max-calls <n>", "Refuse to start when the run would make more model calls than this (proposals, target and judge together)", toInt, HARDEN_DEFAULTS.maxCalls)
    .option("--generation-model <envs>", "Your model that writes the candidates, named by environment variables as ENDPOINT_ENV:MODEL_ENV (optionally :API_KEY_ENV); default: the config's generation model")
    .option("-o, --output <file>", "Write the best prompt to this file instead of printing it")
    .option("--format <format>", "text or json", "text")
    .action(async (options: HardenCliOptions) => { process.exitCode = await runRedteamHarden(options); });
}
