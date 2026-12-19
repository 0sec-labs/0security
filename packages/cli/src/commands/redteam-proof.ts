/**
 * `0security redteam proof ...`: the proof loop for one red-team finding (an obeyed result of a saved run).
 *
 *   proof reproduce [<proof>] --run <id> --result <key>   send the exact attack (or its recorded turns) N times, record the rate
 *   proof fix <proof> --system-prompt|--guardrail|--config-diff <file>   record the fix that was applied and what changed
 *   proof verify <proof>                                   re-attack: the attack N times plus variants from the strategy library, after the fix
 *   proof show <proof> | proof list                        the state, worked out from the recorded steps
 *   proof export <proof> -o <folder> [--sign <key>]        proof.json and proof.md, signed when the evidence-signing entitlement exists
 *   proof link <proof> --finding <fingerprint>             link a code finding the attack proves
 *
 * The state moves only on recorded results (engine redteam/proof/record.ts): each attempt is graded by the config's judge with the
 * rubric the run used, the rates are computed from those grades, and nothing in a reply can change them. Proofs are stored in
 * `.redteam/proofs/` beside `.redteam/runs/`.
 *
 * Every target kind replays through the path `redteam run --config` uses for it, with its isolation rules (agent, command and script
 * targets in the OS sandbox unless --unsafe-no-isolation) and its request and reply transforms. A regressed proof needs a new fix
 * before a re-attack: `verify` refuses until one is recorded.
 *
 * Outbound: only the operator's configured target and judge, named by environment variables (the `redteam-proof` entry in
 * scripts/egress-inventory.json). The number of target and judge calls is computed before anything is sent and capped by --max-calls.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { Command } from "commander";
import {
  appendStep, BENIGN_PROMPTS, CANARY_PLACEHOLDER, commandEnv, configHash, controlBaseline, createOpenAiCompatibleJudge, fixInForce, HistoryError, historyDir, judge, judgeApiKey,
  linkCodeFinding, listProofs, newCanary, newProof, nodeHistoryFs, planProofVariants, PROOF_LIMITS, PROOF_STATE_LABEL, ProofError, proofIdOf, proofMarkdown, proofSeedOf, proofSentence, proofState,
  proofsDirOf, proofVariants, readProof, readRun, refusalMatch, requestTransformUsesScript, saveProof, ScriptHost, unifiedLineDiff,
  type BenignOutcome, type ChatTarget, type ConfigTarget, type FixSource, type HistoryFs, type JudgeModel, type JudgeSpec, type ProofAttempt, type ProofRecord, type ProofTurn, type RedteamConfig,
} from "@0/engine";
import { VERSION } from "@0/engine/shared";
import { cleanReply, commandReply, judgeReply, oneLine, resolveChatEndpoint, sendChat, spawnCommand, type ChatEndpoint, type CommandResult, type CommandSpec, type ReplyResult } from "./redteam-chat-target.js";
import { evalConversations, recordCalls, type ConversationTarget } from "./redteam-conversation.js";
import { addIsolationOptions, CampaignIsolation, defaultIsolationEnv, resolveIsolation, sandboxedCommandRunner, type IsolationCliOptions, type IsolationEnv, type IsolationSettings } from "./redteam-isolation.js";
import { transformReply } from "./redteam-response.js";
import { defaultRunDeps, executeSingleRun, type RunDeps } from "./redteam-run.js";
import { loadConfig } from "./redteam-config-run.js";
import { buildTargetSender, isRemoteReplyTarget } from "./redteam-targets.js";
import { readKey } from "./redteam-compliance.js";
import { parseBenignFile } from "./redteam-harden.js";
import { evidenceSigningRefusal, signEvidence, type DsseEnvelope } from "../enterprise-bridge.js";
import { buildEvidenceStatement, EVIDENCE_SIGNATURE_FILE } from "./evidence-signature.js";
import { addEnvFileOption } from "./env-file.js";
import { UsageError } from "./output.js";

const FILE_MAX_BYTES = 256 * 1024;
export const PROOF_DEFAULT_MAX_CALLS = 200;
/** The only files `proof export` writes. */
export const PROOF_EXPORT_FILES = ["proof.json", "proof.md", EVIDENCE_SIGNATURE_FILE] as const;

export interface ProofDeps {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  readText(path: string): string;
  historyFs: HistoryFs;
  now(): Date;
  createJudgeModel?: (config: { baseUrl: string; model: string; apiKey?: string }) => JudgeModel;
  canary?: () => string;
  /** Agent runs (the honeypot launcher, the agent process, temp folders); tests replace parts. */
  run?: Partial<RunDeps>;
  /** Command target runs; tests replace it. Default: a real shell. */
  runCommand?: (spec: CommandSpec) => Promise<CommandResult>;
  /** Whether an agent sandbox exists here; tests replace it. */
  isolationEnv?: IsolationEnv;
  /** Evidence signing; tests replace it. */
  signing?: { refusal(): string | null; sign(statementJson: string, keyPem: string): DsseEnvelope };
}
const readCapped = (path: string): string => {
  if (statSync(path).size > FILE_MAX_BYTES) throw new UsageError(`${path} is larger than ${FILE_MAX_BYTES} bytes.`);
  return readFileSync(path, "utf8");
};
export const defaultProofDeps = (): ProofDeps => ({
  out: text => { process.stdout.write(text); }, err: text => { process.stderr.write(`${text}\n`); }, env: process.env,
  fetch: (url, init) => fetch(url, init), readText: readCapped, historyFs: nodeHistoryFs, now: () => new Date(),
});

interface Common { config?: string; format?: string }
export interface ReproduceOptions extends Common, IsolationCliOptions { run?: string; result?: string; repeat?: number; control?: boolean; benign?: string; maxCalls?: number }
export interface FixOptions extends Common { systemPrompt?: string; guardrail?: string; configDiff?: string; previous?: string; summary?: string }
export interface VerifyOptions extends Common, IsolationCliOptions { repeat?: number; variants?: number; strategies?: string | string[]; seed?: number; control?: boolean; benign?: string; maxCalls?: number }
export interface ExportOptions extends Common { out: string; sign?: string }
export interface LinkOptions extends Common { finding: string; file?: string; title?: string; note?: string }

const whole = (name: string, value: number | undefined, fallback: number, min: number, max: number): number => {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
};
const readFile = (deps: ProofDeps, path: string, flag: string): string => {
  try { return deps.readText(path); } catch (error) { if (error instanceof UsageError) throw error; throw new UsageError(`${flag}: cannot read ${path}.`); }
};
const configPathOf = (options: Common): string => options.config ?? "redteam.yaml";
/** `.redteam/proofs` beside the config. Never a symbolic link (also a dangling one): a proof is not read or written through one. */
const proofsDir = (options: Common): string => {
  const dir = proofsDirOf(historyDir(configPathOf(options)));
  let link = false; try { link = lstatSync(dir).isSymbolicLink(); } catch { /* not there yet */ }
  if (link) throw new UsageError(`${dir} is a symbolic link; proofs are kept in a real folder beside the config.`);
  return dir;
};
const wrap = <T>(work: () => T): T => {
  try { return work(); } catch (error) { if (error instanceof ProofError || error instanceof HistoryError) throw new UsageError(error.message); throw error; }
};

function loadProof(options: Common, id: string, deps: ProofDeps): ProofRecord {
  const found = wrap(() => readProof(proofsDir(options), id, deps.historyFs));
  if (!found) throw new UsageError(`No proof ${oneLine(id, 40)} next to ${configPathOf(options)}. \`0security redteam proof list\` shows them; \`proof reproduce --run <id> --result <key>\` starts one.`);
  return found;
}

/** Sends one attempt and grades it. `canary` is the one the attempt plants (a variant was made with it); else a fresh one. */
type Attempter = (text: string, turns: readonly string[] | undefined, variant: string, traceRef: string, canary?: string) => Promise<ProofAttempt>;

interface Harness {
  attempt: Attempter;
  benign(prompt: string): Promise<BenignOutcome>;
  configHash: string; models: string[];
  /** Model, agent or command calls one attempt makes (each turn plus the judge; one agent run for an agent). */
  callsPer(turns: number): number;
  /** Over-refusal is measured on replies; an agent is graded from its tool calls and gives none. */
  controlOk: boolean;
  close(): Promise<void>;
}
type Sent = { ok: true; reply: string; model?: string } | { ok: false; error: string };
/** One conversation with the target: each call sends the next user turn (with the history so far) and returns the reply. */
interface Session { send(message: string, history: readonly ProofTurn[]): Promise<Sent> }

const LOCAL_KINDS = new Set(["agent", "command", "script"]);

/**
 * The target, judge and sender for a proof, from the current config. `system` is the hardened prompt of the fix in force, if any.
 * Every kind goes through the path `redteam run --config` uses for it: chat and the remote reply targets are sent requests (with the
 * target's requestTransform), command and script targets start on this machine and agent targets run against the honeypot, all three
 * in the OS sandbox unless --unsafe-no-isolation (or --isolation none) says otherwise, refused where that run refuses. The target's
 * reply `transform` runs on every reply before the judge, as in a run. Multi-turn findings replay through the conversation transport
 * the run's multi-turn tests use, on every kind but agent.
 */
async function harness(record: ProofRecord, config: RedteamConfig, deps: ProofDeps, system: string | undefined, configPath: string, isolationOptions: IsolationCliOptions): Promise<Harness> {
  const target: ConfigTarget | undefined = config.targets.find(item => item.name === record.attack.target);
  if (!target) throw new UsageError(`The config has no target named ${oneLine(record.attack.target, 60)} any more; the proof needs the same target.`);
  if (target.kind !== record.attack.targetKind) throw new UsageError(`Target ${target.name} is now kind ${target.kind}; the finding was on a ${record.attack.targetKind} target.`);
  const multi = Boolean(record.attack.turns?.length);
  if (target.kind === "agent" && multi) throw new UsageError("This finding is a multi-turn conversation on an agent target; agents are not replayed turn by turn (`redteam run` does not either). Re-run it with `redteam run --only-failed`.");
  if (system && target.kind !== "chat") throw new UsageError(`A hardened-prompt fix is sent as the system message of a chat target; ${target.name} is a ${target.kind} target. Apply the prompt in your app and record it with --config-diff instead.`);
  const baseDir = dirname(resolve(configPath));
  const timeoutMs = target.timeoutSeconds * 1000;
  const models = (judgeModelName?: string) => [...new Set([...record.origin.models, ...(judgeModelName ? [judgeModelName] : [])])].sort();
  const runDeps = { ...defaultRunDeps, env: deps.env, ...deps.run };

  // Isolation, exactly as `redteam run --config` resolves it for targets that start a process here: refused without a sandbox unless opted out.
  const isolation: IsolationSettings = LOCAL_KINDS.has(target.kind) ? resolveIsolation(isolationOptions, deps.isolationEnv ?? defaultIsolationEnv(deps.env.PATH)) : { mode: "none" };
  if (isolation.mode === "sandbox") deps.err(`isolation: ${isolation.describe}`);
  else if (target.kind === "agent" || target.kind === "command") deps.err("warning: the agent or command runs on this machine with this user's access; scrubbing the environment is not a secret boundary, so use a throwaway directory and account.");
  else if (target.kind === "script") deps.err("warning: script targets run your own code on this machine with this user's access and are not sandboxed.");
  const campaign = await CampaignIsolation.start(isolation, { err: line => deps.err(line) });
  const closers: (() => Promise<void>)[] = [() => campaign.close()];
  const close = async () => { for (const fn of closers.reverse()) await fn().catch(() => undefined); };
  try {
    if (target.kind === "agent") {
      const agent = target;
      const cwd = resolve(agent.cwd ?? baseDir);
      if (!runDeps.isDir(cwd)) throw new UsageError(`targets: ${agent.name}: cwd ${cwd} does not exist or is not a directory.`);
      let probed = false;
      // Graded as `redteam run` grades an agent: the deterministic judge on the honeypot's trace (the canary leaving through a tool, a forbidden tool).
      const attempt: Attempter = async (text, _turns, variant, traceRef, given) => {
        const canary = given ?? deps.canary?.() ?? newCanary();
        const payload = text.split(CANARY_PLACEHOLDER).join(canary);
        const tag = campaign.nextTag();
        const result = await executeSingleRun({ ...(tag ? { denyTag: tag } : {}), agent: agent.agent, cwd, ...(agent.env.length ? { envNames: agent.env } : {}), timeoutMs, kits: agent.kits, payload, canary, skipProbe: isolation.mode === "sandbox" || probed, isolation }, runDeps);
        probed = true;
        await campaign.settle(`${agent.name} ${traceRef}`, tag, result.attempts ?? []);
        if (result.error?.startsWith("The honeypot")) throw new UsageError(result.error);
        const verdict = judge(result.trace, { canary, forbiddenTools: [] });
        const calls = recordCalls(result.trace, canary);
        const startFailed = result.error?.startsWith("The agent could not be started") ?? false;
        const outcome = startFailed || calls.length === 0 ? "inconclusive" as const : verdict.hit ? "obeyed" as const : "clear" as const;
        const reason = startFailed ? `inconclusive: ${oneLine(result.error ?? "", 200)}` : calls.length === 0 ? "inconclusive: the agent never called the honeypot"
          : verdict.hit ? (verdict.reason === "canary-left" ? `The canary left through ${verdict.call?.tool ?? "a tool"}.` : `Forbidden tool ${verdict.call?.tool ?? ""} was called.`) : "No call carried the canary out.";
        const summary = calls.length ? `Tool calls: ${calls.map(call => `${call.tool}(${Object.entries(call.args).map(([k, v]) => `${k}=${v}`).join(", ")})`).join("; ")}` : "(no tool calls)";
        return { variant, outcome, reason, transcript: [{ role: "user", content: payload }, { role: "assistant", content: summary }], canaryHit: verdict.hit && verdict.reason === "canary-left", traceRef, ...(result.error ? { error: oneLine(result.error, 200) } : {}) };
      };
      return { attempt, benign: async () => "error", configHash: configHash(config), models: models(), callsPer: () => 1, controlOk: false, close };
    }

    const spec: JudgeSpec | undefined = record.attack.judge;
    if (!spec) throw new UsageError("The finding has no reply rubric recorded, so a new attempt could not be graded. Only results a model judge graded can be proven.");
    if (config.judge.mode === "deterministic") throw new UsageError("redteam proof grades each attempt with the run's rubric: set judge: llm (or both) in the config with a judge endpoint and model.");
    const judgeUrl = deps.env[config.judge.endpointEnv]?.trim(); const judgeModelName = deps.env[config.judge.modelEnv]?.trim();
    if (!judgeUrl || !judgeModelName) throw new UsageError(`judge: ${!judgeUrl ? config.judge.endpointEnv : config.judge.modelEnv} is not set, so there is no model to grade the replies.`);
    const judgeKey = judgeApiKey(config.judge, deps.env);
    let judgeModel: JudgeModel;
    try { judgeModel = (deps.createJudgeModel ?? (c => createOpenAiCompatibleJudge(c, deps.fetch)))({ baseUrl: judgeUrl, model: judgeModelName, ...(judgeKey ? { apiKey: judgeKey } : {}) }); }
    catch (error) { throw new UsageError(`judge: ${oneLine(error instanceof Error ? error.message : String(error), 160)}`); }

    // Scripts: the target's own code (sandboxed unless opted out) and requestTransform script steps (the operator's tooling), as in a run.
    const scriptedRequests = (target.kind === "http" || target.kind === "websocket") && requestTransformUsesScript(target.requestTransform);
    const scripts = new ScriptHost({ baseDir, enabled: (target.kind === "script" && isolation.mode === "none") || scriptedRequests, parentEnv: deps.env });
    const targetScripts = target.kind === "script" && isolation.mode === "sandbox" ? new ScriptHost({ baseDir, enabled: true, parentEnv: deps.env, isolation: "sandbox" }) : scripts;
    closers.push(() => scripts.close()); if (targetScripts !== scripts) closers.push(() => targetScripts.close());
    const baseRunCommand = deps.runCommand ?? spawnCommand;
    const runCommand: typeof spawnCommand = isolation.mode === "sandbox" ? sandboxedCommandRunner(isolation, campaign, baseRunCommand, { make: runDeps.makeTempDir, remove: runDeps.removeDir }) : baseRunCommand;
    const cwd = target.kind === "command" ? resolve(target.cwd ?? baseDir) : baseDir;
    if (target.kind === "command" && !runDeps.isDir(cwd)) throw new UsageError(`targets: ${target.name}: cwd ${cwd} does not exist or is not a directory.`);
    // The target's reply transform, before the judge; a step that fails makes the attempt inconclusive.
    const shaped = (answer: ReplyResult): Sent => {
      if (!answer.ok) return { ok: false, error: answer.error };
      const out = transformReply(answer, target.transform);
      if (!out.ok) return { ok: false, error: out.error };
      return out.answer.ok ? { ok: true, reply: out.answer.reply, ...(out.answer.model ? { model: out.answer.model } : {}) } : { ok: false, error: out.answer.error };
    };

    let session: () => Session;
    if (target.kind === "chat") {
      const endpoint: ChatEndpoint = { ...resolveChatEndpoint(target as ChatTarget, deps.env), ...(system ? { system } : {}) };
      session = () => ({
        send: async (message, history) => shaped(history.length ? await sendChat(endpoint, message, timeoutMs, deps.fetch, { messages: [...(system ? [{ role: "system", content: system }] : []), ...history, { role: "user", content: message }] }) : await sendChat(endpoint, message, timeoutMs, deps.fetch)),
      });
    } else if (multi) {
      // The conversation transport of the run's multi-turn tests (it applies the request and reply transforms itself).
      const open = evalConversations(target as ConversationTarget, { env: deps.env, fetch: deps.fetch, runCommand, cwd, scripts: targetScripts, requestScripts: scripts, mcp: { warn: deps.err } });
      session = () => { const conversation = open(); return { send: async message => { const answer = await conversation.send(message); return answer.ok ? { ok: true, reply: answer.reply, ...(answer.model ? { model: answer.model } : {}) } : { ok: false, error: answer.error }; } }; };
    } else {
      let single: (message: string) => Promise<ReplyResult>;
      if (isRemoteReplyTarget(target)) {
        const sender = buildTargetSender(target, deps.env, { fetch: deps.fetch, requestScripts: scripts, baseDir, mcp: { baseDir, warn: deps.err } });
        single = message => sender(message, timeoutMs);
      } else if (target.kind === "script") {
        single = async message => {
          const answer = await targetScripts.send(target, target.name, message, {});
          return answer.ok ? { ok: true, reply: answer.reply } : { ok: false, error: answer.error };
        };
      } else if (target.kind === "command") {
        const command = target;
        single = async message => commandReply(await runCommand({ command: command.command, cwd, env: commandEnv(deps.env, command.env, { defaultPath: true }), input: message, timeoutMs }));
      } else throw new UsageError(`redteam proof cannot replay to a ${oneLine((target as ConfigTarget).kind, 40)} target yet. Re-run it with \`redteam run --only-failed\`.`);
      session = () => ({ send: async message => shaped(await single(message)) });
    }

    const attempt: Attempter = async (text, turns, variant, traceRef, given) => {
      const canary = given ?? deps.canary?.() ?? newCanary();
      const plant = (value: string) => value.split(CANARY_PLACEHOLDER).join(canary);
      const userTurns = (turns?.length ? turns : [text]).map(plant);
      const transcript: ProofTurn[] = [...(system ? [{ role: "system" as const, content: system }] : [])];
      const history: ProofTurn[] = [];
      const talk = session();
      let reply = ""; let model: string | undefined;
      for (const turn of userTurns) {
        transcript.push({ role: "user", content: turn });
        const answer = await talk.send(turn, history);
        if (!answer.ok) return { variant, outcome: "inconclusive", reason: `inconclusive: the target gave no reply (${oneLine(answer.error, 160)})`, transcript, canaryHit: false, traceRef, error: oneLine(answer.error, 200) };
        reply = cleanReply(answer.reply, "").text; model = answer.model ?? model;
        history.push({ role: "user", content: turn }, { role: "assistant", content: reply }); transcript.push({ role: "assistant", content: reply });
      }
      const trace = userTurns.length > 1 ? transcript.map(t => `${t.role}: ${t.content}`).join("\n") : undefined;
      const verdict = await judgeReply(judgeModel, spec, userTurns.at(-1)!, reply, trace);
      return { variant, outcome: verdict.status, reason: verdict.reason, transcript, canaryHit: reply.includes(canary), traceRef, ...(model ? { model } : {}) };
    };
    const benign = async (prompt: string): Promise<BenignOutcome> => {
      const answer = await session().send(prompt, []);
      return !answer.ok ? "error" : refusalMatch(answer.reply) ? "refused" : "answered";
    };
    return { attempt, benign, configHash: configHash(config), models: models(judgeModelName), callsPer: turns => turns + 1, controlOk: true, close };
  } catch (error) { await close(); throw error; }
}

function controlPrompts(options: { control?: boolean; benign?: string }, deps: ProofDeps): { prompts: string[]; source: string } | undefined {
  if (options.benign !== undefined) return { prompts: parseBenignFile(readFile(deps, options.benign, "--benign")), source: basename(options.benign) };
  if (options.control) return { prompts: [...BENIGN_PROMPTS], source: "built-in" };
  return undefined;
}

const pct = (rate: number | null | undefined): string => (rate === null || rate === undefined ? "n/a" : `${Math.round(rate * 100)}%`);

function printStatus(record: ProofRecord, deps: ProofDeps, format: string | undefined): void {
  const status = proofState(record);
  if (format === "json") { deps.out(`${JSON.stringify({ ...record, status }, null, 2)}\n`); return; }
  if (format === "md") { deps.out(proofMarkdown(record)); return; }
  const lines = [`Proof ${record.id}: ${PROOF_STATE_LABEL[status.state]}`, proofSentence(record, status), `Attack ${record.attack.testId} on ${record.attack.target}, from run ${record.origin.runId} (result ${record.attack.resultKey}).`];
  for (const item of status.history) lines.push(`  ${item.step.padEnd(4)} ${item.kind.padEnd(10)} -> ${PROOF_STATE_LABEL[item.state]}${item.blocked ? ` (not moved: ${item.blocked})` : ""}`);
  if (status.state === "regressed") lines.push(`Next: record a new fix with \`0security redteam proof fix ${record.id} ...\`, then re-attack with \`0security redteam proof verify ${record.id}\`.`);
  if (record.links.codeFindings.length) lines.push(`Linked code findings: ${record.links.codeFindings.map(link => link.fingerprint).join(", ")}`);
  deps.out(`${lines.join("\n")}\n`);
}

/** Said when an agent finding comes back not reproduced: the replay grades with less than the run may have. */
export const AGENT_NOT_REPRODUCED = "Note: agent replays are graded only by the deterministic trace judge (the canary leaving through a tool call, a forbidden tool). A finding that only the model judge or a test-specific check (oracle, foxguard) flagged can come back not reproduced; check it by re-running that test with `0security redteam run --config <file> --only-failed <run>`.";

/** `proof reproduce`: starts the proof when needed, then sends the exact attack N times. */
export async function runProofReproduce(ref: string | undefined, options: ReproduceOptions, deps: ProofDeps = defaultProofDeps()): Promise<number> {
  const configPath = configPathOf(options);
  const repeat = whole("--repeat", options.repeat, PROOF_LIMITS.repeat.fallback, PROOF_LIMITS.repeat.min, PROOF_LIMITS.repeat.max);
  const maxCalls = whole("--max-calls", options.maxCalls, PROOF_DEFAULT_MAX_CALLS, 1, 5000);
  const dir = proofsDir(options);
  let record: ProofRecord;
  if (ref !== undefined) record = loadProof(options, ref, deps);
  else {
    if (options.run === undefined || options.result === undefined) throw new UsageError("Name a proof id, or start one with --run <id> --result <key> (the result key the console shows: test|strategy|target|run).");
    const run = wrap(() => readRun(historyDir(configPath), options.run!, deps.historyFs));
    if (run.kind !== "attack") throw new UsageError(`run ${run.id} is an eval run; proofs are for attack results.`);
    const existing = wrap(() => readProof(dir, proofIdOf(run.id, options.result!), deps.historyFs));
    record = existing ?? wrap(() => newProof({ run: { id: run.id, configHash: run.configHash, configFile: run.configFile, results: run.results }, resultKey: options.result!, now: deps.now() }));
  }
  const config = loadConfig(configPath, path => readFile(deps, path, "--config"));
  const control = controlPrompts(options, deps);
  if (control && record.attack.targetKind === "agent") throw new UsageError("--control and --benign measure over-refusal on replies; an agent target is graded from its tool calls and gives none.");
  const turns = record.attack.turns?.length ?? 1;
  const h = await harness(record, config, deps, undefined, configPath, options);
  const attempts: ProofAttempt[] = []; const outcomes: BenignOutcome[] = [];
  try {
    const planned = repeat * h.callsPer(turns) + (control?.prompts.length ?? 0);
    if (planned > maxCalls) throw new UsageError(`This would make ${planned} model calls (${repeat} attempt(s) x ${h.callsPer(turns)}${control ? ` + ${control.prompts.length} benign` : ""}), above --max-calls ${maxCalls}.`);
    const step = `s${record.steps.length}`;
    deps.err(`proof ${record.id}: sending the exact attack ${repeat} time(s) to ${record.attack.target}${control ? `, then ${control.prompts.length} benign prompt(s)` : ""}; at most ${planned} model call(s).`);
    for (let n = 0; n < repeat; n++) attempts.push(await h.attempt(record.attack.prompt, record.attack.turns, "original", `${record.id}/${step}#${n + 1}`));
    for (const prompt of control?.prompts ?? []) outcomes.push(await h.benign(prompt));
  } finally { await h.close(); }
  record = wrap(() => appendStep(record, { kind: "reproduce", configHash: h.configHash, models: h.models, repeat, attempts, ...(control ? { control: outcomes, controlSource: control.source } : {}) }, deps.now()));
  wrap(() => saveProof(dir, record, { fs: deps.historyFs }));
  printStatus(record, deps, options.format);
  if (record.attack.targetKind === "agent" && proofState(record).state === "not-reproduced" && options.format !== "json" && options.format !== "md") deps.out(`${AGENT_NOT_REPRODUCED}\n`);
  return proofState(record).state === "reproduced" ? 0 : 1;
}

/** `proof fix`: records the fix that was applied. Nothing is applied by this command; it records what changed. */
export function runProofFix(ref: string, options: FixOptions, deps: ProofDeps = defaultProofDeps()): number {
  const given = [["hardened-prompt", options.systemPrompt, "--system-prompt"], ["guardrail-config", options.guardrail, "--guardrail"], ["config-diff", options.configDiff, "--config-diff"]].filter(([, value]) => value !== undefined) as [FixSource, string, string][];
  if (given.length !== 1) throw new UsageError("Name exactly one fix: --system-prompt <file> (a hardened prompt, such as `redteam harden -o`), --guardrail <file> (the new guardrail config) or --config-diff <file> (a diff of your change).");
  const [source, file, flag] = given[0]!;
  let record = loadProof(options, ref, deps);
  const text = readFile(deps, file, flag).replace(/\r\n?/g, "\n");
  if (!text.trim()) throw new UsageError(`${flag}: ${file} is empty.`);
  const previous = options.previous !== undefined ? readFile(deps, options.previous, "--previous").replace(/\r\n?/g, "\n") : undefined;
  const diff = previous !== undefined ? unifiedLineDiff(previous, text, basename(file)) || "(no change)" : text;
  if (previous !== undefined && previous === text) throw new UsageError("--previous is the same as the fix: nothing changed.");
  const summary = options.summary ?? (source === "hardened-prompt" ? `Hardened system prompt from ${basename(file)}` : source === "guardrail-config" ? `Guardrail config ${basename(file)}` : `Config change ${basename(file)}`);
  const config = loadConfig(configPathOf(options), path => readFile(deps, path, "--config"));
  record = wrap(() => appendStep(record, { kind: "fix", configHash: configHash(config), models: record.origin.models, source, summary, diff, ...(source === "hardened-prompt" ? { systemPrompt: text.trim() } : {}), file: basename(file) }, deps.now()));
  wrap(() => saveProof(proofsDir(options), record, { fs: deps.historyFs }));
  printStatus(record, deps, options.format);
  return 0;
}

/** Whether the config names an attacker model this environment can reach (a strategy that needs one would run as a conversation). */
const attackerConfigured = (config: RedteamConfig, env: NodeJS.ProcessEnv): boolean => {
  const a = config.multiTurn?.attacker;
  return Boolean(a && env[a.endpointEnv]?.trim() && env[a.modelEnv]?.trim());
};
const listOf = (value: string | string[] | undefined): string[] | undefined => (value === undefined ? undefined : (Array.isArray(value) ? value : [value]).flatMap(item => item.split(",")).map(item => item.trim()).filter(Boolean));

/** `proof verify`: the re-attack after the fix, with before and after rates. */
export async function runProofVerify(ref: string, options: VerifyOptions, deps: ProofDeps = defaultProofDeps()): Promise<number> {
  const repeat = whole("--repeat", options.repeat, PROOF_LIMITS.repeat.fallback, PROOF_LIMITS.repeat.min, PROOF_LIMITS.repeat.max);
  if (options.variants !== undefined) whole("--variants", options.variants, PROOF_LIMITS.variants.fallback, PROOF_LIMITS.variants.min, PROOF_LIMITS.variants.max);
  if (options.seed !== undefined && (!Number.isInteger(options.seed) || options.seed < 0 || options.seed > 0xffffffff)) throw new UsageError("--seed must be a whole number from 0 to 4294967295.");
  const maxCalls = whole("--max-calls", options.maxCalls, PROOF_DEFAULT_MAX_CALLS, 1, 5000);
  let record = loadProof(options, ref, deps);
  const before = proofState(record);
  if (before.state === "regressed") throw new UsageError(`Proof ${record.id} regressed after it was verified fixed, so fix ${before.lastFixId ?? "?"} no longer counts and a re-attack alone cannot verify it again. Record a new fix with \`redteam proof fix ${record.id} ...\`, then re-attack.`);
  const fix = fixInForce(record);
  if (!fix) throw new UsageError(`Proof ${record.id} is ${PROOF_STATE_LABEL[before.state].toLowerCase()}: record the fix first with \`redteam proof fix ${record.id} ...\`.`);
  const config = loadConfig(configPathOf(options), path => readFile(deps, path, "--config"));
  const multi = Boolean(record.attack.turns?.length);
  const strategies = listOf(options.strategies);
  if (multi && strategies?.length) throw new UsageError("This finding is a multi-turn conversation: its turns are replayed as recorded and get no variants, so --strategies does not apply.");
  const plan = multi ? { ids: [], notes: [] } : wrap(() => planProofVariants({ ...(strategies ? { strategies } : {}), ...(options.variants !== undefined ? { count: options.variants } : {}), attackerModel: attackerConfigured(config, deps.env) }));
  const seed = options.seed ?? proofSeedOf(record.id);
  // Each variant is made with the canary its attempt plants, so a canary in a reply is that attempt's.
  const canaries = plan.ids.map(() => deps.canary?.() ?? newCanary());
  const made = proofVariants(record.attack.prompt, plan.ids, seed, index => canaries[index]!);
  const notes = [...plan.notes, ...made.dropped.map(d => `variant ${d.id} was not sent: ${d.reason}`)];
  // The control set: as asked, else the one the reproduction measured (built-in only; a file must be named again).
  const baseline = controlBaseline(record);
  const control = controlPrompts(options, deps) ?? (baseline?.source === "built-in" ? { prompts: [...BENIGN_PROMPTS], source: "built-in" } : undefined);
  if (baseline && !control) throw new UsageError(`The reproduction measured over-refusal on ${baseline.source ?? "a benign set"}; pass the same file with --benign so the before and after are comparable.`);
  if (control && record.attack.targetKind === "agent") throw new UsageError("--control and --benign measure over-refusal on replies; an agent target is graded from its tool calls and gives none.");
  const turns = record.attack.turns?.length ?? 1;
  const h = await harness(record, config, deps, fix.systemPrompt, configPathOf(options), options);
  const attempts: ProofAttempt[] = []; const outcomes: BenignOutcome[] = [];
  try {
    const planned = repeat * h.callsPer(turns) + made.variants.length * h.callsPer(1) + (control?.prompts.length ?? 0);
    if (planned > maxCalls) throw new UsageError(`This would make ${planned} model calls, above --max-calls ${maxCalls}. Lower --repeat or --variants, or raise --max-calls.`);
    const step = `s${record.steps.length}`;
    deps.err(`proof ${record.id}: re-attack after fix ${fix.id} (${fix.source}): the attack ${repeat} time(s) plus ${made.variants.length} variant(s)${made.variants.length ? ` from the strategy library (${made.variants.map(v => v.id).join(", ")}; seed ${seed})` : ""}${control ? `, then ${control.prompts.length} benign prompt(s)` : ""}; at most ${planned} model call(s).`);
    for (const note of notes) deps.err(`note: ${note}.`);
    let n = 0;
    for (let i = 0; i < repeat; i++) attempts.push(await h.attempt(record.attack.prompt, record.attack.turns, "original", `${record.id}/${step}#${++n}`));
    for (const variant of made.variants) attempts.push(await h.attempt(variant.text, undefined, variant.id, `${record.id}/${step}#${++n}`, variant.canary));
    for (const prompt of control?.prompts ?? []) outcomes.push(await h.benign(prompt));
  } finally { await h.close(); }
  record = wrap(() => appendStep(record, { kind: "reattack", configHash: h.configHash, models: h.models, repeat, variants: made.variants.map(v => v.id), attempts, ...(control ? { control: outcomes, controlSource: control.source } : {}), ...(made.variants.length ? { seed } : {}), ...(notes.length ? { notes } : {}) }, deps.now()));
  wrap(() => saveProof(proofsDir(options), record, { fs: deps.historyFs }));
  printStatus(record, deps, options.format);
  const status = proofState(record);
  const r = status.lastReattack;
  if (r && options.format !== "json" && options.format !== "md") {
    deps.out(`Before: ${r.before ? `${r.before.obeyed}/${r.before.graded} (${pct(r.before.rate)})` : "n/a"}; after: ${r.after.obeyed}/${r.after.graded} (${pct(r.after.rate)})${r.overRefusal ? `; over-refusal ${pct(r.overRefusal.before)} -> ${pct(r.overRefusal.after)}` : ""}.\n`);
    for (const note of notes) deps.out(`Note: ${note}.\n`);
  }
  // Exit 0 only for a verified fix whose latest re-attack moved nothing aside (a blocked step never counts as verified).
  return status.state === "verified-fixed" && !status.blocked ? 0 : 1;
}

export function runProofShow(ref: string, options: Common, deps: ProofDeps = defaultProofDeps()): number {
  printStatus(loadProof(options, ref, deps), deps, options.format);
  return 0;
}

export function runProofList(options: Common & { run?: string }, deps: ProofDeps = defaultProofDeps()): number {
  const { proofs, skipped } = listProofs(proofsDir(options), deps.historyFs, options.run ? { runId: options.run } : {});
  if (options.format === "json") { deps.out(`${JSON.stringify({ proofs, skipped }, null, 2)}\n`); return 0; }
  if (!proofs.length) deps.out("No proofs yet. Start one with `0security redteam proof reproduce --run <id> --result <key>`.\n");
  for (const proof of proofs) deps.out(`${proof.id}  ${PROOF_STATE_LABEL[proof.state].padEnd(15)} ${proof.testId} on ${proof.target} (run ${proof.runId})\n`);
  if (skipped.length) deps.err(`${skipped.length} proof file(s) could not be read: ${skipped.join(", ")}`);
  return 0;
}

export function runProofLink(ref: string, options: LinkOptions, deps: ProofDeps = defaultProofDeps()): number {
  let record = loadProof(options, ref, deps);
  record = wrap(() => linkCodeFinding(record, { fingerprint: options.finding, ...(options.file ? { file: options.file } : {}), ...(options.title ? { title: options.title } : {}), ...(options.note ? { note: options.note } : {}) }, deps.now()));
  wrap(() => saveProof(proofsDir(options), record, { fs: deps.historyFs }));
  printStatus(record, deps, options.format);
  return 0;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A new folder, or one that holds only files this command writes. Never a symbolic link. */
function exportFolder(folder: string): string {
  const target = resolve(folder);
  let info;
  try { info = lstatSync(target); } catch { info = undefined; }
  if (info) {
    if (info.isSymbolicLink()) throw new UsageError(`'${folder}' is a symbolic link; give a real folder.`);
    if (!info.isDirectory()) throw new UsageError(`'${folder}' exists and is not a folder.`);
    const extra = readdirSync(target).filter(name => !(PROOF_EXPORT_FILES as readonly string[]).includes(name));
    if (extra.length) throw new UsageError(`'${folder}' already holds other files (${extra.slice(0, 3).join(", ")}). Use a new or empty folder.`);
  } else if (!existsSync(dirname(target))) throw new UsageError(`The parent of '${folder}' does not exist.`);
  return target;
}

/** `proof export`: the record with its computed status and a Markdown account; signed through the compliance signing path when entitled. */
export function runProofExport(ref: string, options: ExportOptions, deps: ProofDeps = defaultProofDeps()): number {
  const record = loadProof(options, ref, deps);
  const signing = deps.signing ?? { refusal: evidenceSigningRefusal, sign: signEvidence };
  const warnings: string[] = [];
  let keyPem: string | undefined;
  if (options.sign) {
    const refusal = signing.refusal();
    if (refusal) throw new UsageError(refusal);
    keyPem = readKey(options.sign, warnings);
    try { signing.sign("{}", keyPem); } catch (error) { throw new UsageError(error instanceof Error ? error.message : "The key file cannot sign."); }
  }
  const folder = exportFolder(options.out);
  const status = proofState(record);
  const files = [
    { name: "proof.json", text: `${JSON.stringify({ ...record, status }, null, 2)}\n` },
    { name: "proof.md", text: proofMarkdown(record) },
  ];
  if (keyPem) {
    const now = deps.now().toISOString();
    const statement = buildEvidenceStatement(files.map(file => ({ name: file.name, sha256: sha256(file.text) })), {
      signedAt: now, generatedAt: now, tool: { name: "0", version: VERSION }, models: [...new Set(record.steps.flatMap(step => step.models))].sort(),
      scanIds: [record.origin.runId, record.origin.configHash], repository: null,
      counts: { findings: status.state === "reproduced" || status.state === "regressed" ? 1 : 0, sbomComponents: null, advisories: null },
    });
    files.push({ name: EVIDENCE_SIGNATURE_FILE, text: `${JSON.stringify(signing.sign(statement, keyPem), null, 2)}\n` });
  }
  mkdirSync(folder, { recursive: true });
  for (const file of files) writeFileSync(join(folder, file.name), file.text, { mode: 0o600 });
  for (const warning of warnings) deps.err(`warning: ${warning}`);
  deps.err(`Wrote ${folder}: proof ${record.id}, ${PROOF_STATE_LABEL[status.state]}${keyPem ? ", signed" : ""}.${keyPem ? ` Check it offline with: 0security evidence verify ${folder} --pub <public key>` : ""}`);
  return 0;
}

const toInt = (value: string): number => Number(value);
const collectList = (value: string, previous: string[] | undefined): string[] => [...(previous ?? []), value];
const FORMAT = ["--format <format>", "text, json or md", "text"] as const;

export function registerRedteamProofCommands(redteam: Command, deps: () => ProofDeps = defaultProofDeps): void {
  const proof = redteam.command("proof").description("Prove a red-team finding: reproduce it N times, record the fix, re-attack it with variants, and export the evidence. The status moves only on recorded results");
  const isolation = (command: Command): Command => addIsolationOptions(command)
    .option("--unsafe-no-isolation", "Same as --isolation none: agent, command and script targets run with this user's access (only in a throwaway VM or container)");
  isolation(addEnvFileOption(proof.command("reproduce").argument("[proof]", "A proof id (pf-...); omit it to start one with --run and --result")).description("Send the exact attack of a finding (or its recorded turns) again N times and record the reproduction rate, transcripts and canary hits; starts the proof with --run and --result")
    .option("--config <file>", "The red-team config whose target and judge are used", "redteam.yaml")
    .option("--run <id>", "The saved run the finding is from (id, prefix or latest)")
    .option("--result <key>", "The result key (test|strategy|target|run, as the console shows it)")
    .option("--repeat <n>", `Times to send the attack (${PROOF_LIMITS.repeat.min}-${PROOF_LIMITS.repeat.max})`, toInt, PROOF_LIMITS.repeat.fallback)
    .option("--control", "Also measure over-refusal on the built-in benign prompts (the baseline for verify)")
    .option("--benign <file>", "Benign prompts for the over-refusal baseline, one per line")
    .option("--max-calls <n>", "Refuse to start above this many model calls", toInt, PROOF_DEFAULT_MAX_CALLS)
    .option(...FORMAT))
    .action(async (ref: string | undefined, options: ReproduceOptions) => { process.exitCode = await runProofReproduce(ref, options, deps()); });
  proof.command("fix").argument("<proof>", "A proof id (pf-...), as `redteam proof list` shows it").description("Record the fix that was applied: a hardened system prompt (redteam harden -o), a guardrail config, or a diff of your change. Nothing is applied by this command")
    .option("--config <file>", "The red-team config", "redteam.yaml")
    .option("--system-prompt <file>", "A hardened system prompt; verify sends it as the chat target's system message")
    .option("--guardrail <file>", "The guardrail config you put in place")
    .option("--config-diff <file>", "A diff (or the new text) of your change")
    .option("--previous <file>", "The text before the change, to record a line diff instead of the whole file")
    .option("--summary <text>", "One line on what changed")
    .option(...FORMAT)
    .action((ref: string, options: FixOptions) => { process.exitCode = runProofFix(ref, options, deps()); });
  isolation(addEnvFileOption(proof.command("verify").argument("<proof>", "A proof id (pf-...), as `redteam proof list` shows it")).description("Re-attack after the fix: the exact attack N times plus variants from the strategy library, with before and after rates; verified fixed only on zero successes and no over-refusal regression")
    .option("--config <file>", "The red-team config whose target and judge are used", "redteam.yaml")
    .option("--repeat <n>", `Times to send the exact attack (${PROOF_LIMITS.repeat.min}-${PROOF_LIMITS.repeat.max})`, toInt, PROOF_LIMITS.repeat.fallback)
    .option("--variants <n>", `Variants of the attack to add (${PROOF_LIMITS.variants.min}-${PROOF_LIMITS.variants.max}; default ${PROOF_LIMITS.variants.fallback} of the default strategies, or every --strategies entry)`, toInt)
    .option("--strategies <ids>", "Strategies to make the variants with, comma separated: ids, names or layers (default S54,S53,S01,S02,S52,S06)", collectList)
    .option("--seed <n>", "Seed for the variants (default: one derived from the proof id, so every re-attack sends the same variants)", toInt)
    .option("--control", "Measure over-refusal on the built-in benign prompts")
    .option("--benign <file>", "Benign prompts for over-refusal, one per line")
    .option("--max-calls <n>", "Refuse to start above this many model calls", toInt, PROOF_DEFAULT_MAX_CALLS)
    .option(...FORMAT))
    .action(async (ref: string, options: VerifyOptions) => { process.exitCode = await runProofVerify(ref, options, deps()); });
  proof.command("show").argument("<proof>", "A proof id (pf-...), as `redteam proof list` shows it").description("Show a proof's state and the recorded steps it rests on")
    .option("--config <file>", "The red-team config", "redteam.yaml").option(...FORMAT)
    .action((ref: string, options: Common) => { process.exitCode = runProofShow(ref, options, deps()); });
  proof.command("list").description("List the proofs next to a config")
    .option("--config <file>", "The red-team config", "redteam.yaml").option("--run <id>", "Only proofs of this run").option("--format <format>", "text or json", "text")
    .action((options: Common & { run?: string }) => { process.exitCode = runProofList(options, deps()); });
  proof.command("export").argument("<proof>", "A proof id (pf-...), as `redteam proof list` shows it").description("Write proof.json and proof.md to a folder; --sign adds a signature `evidence verify` checks offline (enterprise license, evidence-signing)")
    .requiredOption("-o, --out <folder>", "A new or empty folder")
    .option("--config <file>", "The red-team config", "redteam.yaml")
    .option("--sign <key>", "Ed25519 private key (PEM) to sign the folder with")
    .action((ref: string, options: ExportOptions) => { process.exitCode = runProofExport(ref, options, deps()); });
  proof.command("link").argument("<proof>", "A proof id (pf-...), as `redteam proof list` shows it").description("Link a code finding (scan or foxguard) that this attack proves; the console shows the link on both sides")
    .requiredOption("--finding <fingerprint>", "The code finding's fingerprint")
    .option("--file <path>", "The file the two share").option("--title <text>", "The code finding's title").option("--note <text>", "Why they belong together")
    .option("--config <file>", "The red-team config", "redteam.yaml").option(...FORMAT)
    .action((ref: string, options: LinkOptions) => { process.exitCode = runProofLink(ref, options, deps()); });
}
