/**
 * Multi-turn attacks against chat, http, anthropic, bedrock, command, websocket, mcp and script targets: builds the conversation transport for a configured
 * target, runs one attacker strategy per test through the engine's conversation driver, has the model judge grade the transcript,
 * and returns result entries with the whole conversation in `turns`.
 *
 * Shared by `redteam run --config` (multi-turn ids in `strategies`) and `redteam attack --target-config`. The same rules as the
 * single-turn targets hold: environment variable NAMES only in the file, https (http for localhost), no redirects, bounded waits and
 * replies, secrets scrubbed from errors, every reply cleaned before it is stored. Outbound: the target's own endpoint each turn, and
 * the operator's own attacker model for adaptive, refine, tree, hydra, goblin and guard-adaptive (the `redteam-attacker-model` egress entry),
 * and the operator's own `guardrail:` endpoint for guard-adaptive and guard-search (S38, S40).
 */
import { dirname, resolve } from "node:path";
import {
  CATALOG_BY_ID, configHash, ConfigError, createOpenAiCompatibleJudge, DEFAULT_MULTI_TURN, nodeHistoryFs, parseConfigText, validateScript, type HistoryFs, planTests, RESULTS_SCHEMA, summarizeResults, type RedteamConfig, type RedteamResults,
  anthropicBody, anthropicReplyText, bedrockBody, bedrockReplyText, buildAttacker, conversationDriver, extractByPath, fillConversationTemplate, inferConversationMode, MODEL_ATTACKERS,
  multiTurnAttackerFor, newCanary, openAiChatBody, openAiReplyText, runConversationTest, isLayerId, strategyById, judgeApiKey, runOrdered, addUsage, roundUsd, LimiterStopped,
  usageFromOpenAi, usageFromAnthropic, usageFromBedrock, usageFromAny, usageFromTokens, SCRIPT_OPT_IN_MESSAGE, ScriptHost,
  sessionDriver, guardCheckFor, resolveGuardrail, GUARD_ATTACKERS, RETRY_STRATEGY_ID, type GuardCheck, type GuardrailFetch, type GuardrailSpec,
  type AttackerModel, type ConfigTarget, type ConversationMode, type ConversationTransport, type JudgeModel, type JudgeRecord, type Limiter, type MultiTurnConfig, type PlannedTest, type ResultEntry, type TokenUsage,
} from "@0/engine";
import { commandEnv } from "@0/engine";
import { VERSION } from "@0/engine/shared";
import { openAiCompatibleModel, type AttackDeps, type RedteamAttackOptions } from "./redteam-attack.js";
import { recordRun } from "./redteam-history.js";
import { renderFormat } from "./redteam-report.js";
import { cleanReply, commandReply, oneLine, resolveChatEndpoint, spawnCommand, type CommandResult, type CommandSpec, type ReplyResult } from "./redteam-chat-target.js";
import { checkedUrl, post, requireEnv, type BedrockClient } from "./redteam-targets.js";
import { websocketConversation } from "./redteam-targets-websocket.js";
import { mcpConversation, toolFlagCollector, type McpTargetOptions } from "./redteam-targets-mcp.js";
import { redact } from "./redteam-run.js";
import { UsageError } from "./output.js";

const MAX_TOKENS = 1024;
const TURN_TEXT_MAX = 4000;
const ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
/** A session id a target assigned goes back in a header: printable ASCII only. */
const SESSION_ID = /^[\x21-\x7e]{1,256}$/;
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

export type ConversationTarget = Exclude<ConfigTarget, { kind: "agent" }>;
export const isConversationTarget = (target: ConfigTarget): target is ConversationTarget => target.kind !== "agent";

export interface ConversationTargetDeps {
  env: NodeJS.ProcessEnv;
  fetch(url: string, init: RequestInit): Promise<Response>;
  bedrockClient?: BedrockClient;
  /** Runs a command target's turn. Defaults to a real shell. */
  runCommand?(spec: CommandSpec): Promise<CommandResult>;
  /** Directory a command target runs in. */
  cwd: string;
  track?: CommandSpec["track"];
  untrack?(): void;
  /** Called with the tokens each target answer reports, the model that answered (or was asked), and a cost the target reported itself (script). */
  onUsage?(usage: TokenUsage | undefined, model: string | undefined, costUsd?: number): void;
  /** Runs script targets; without it a script target is refused (the operator has not opted in). */
  scripts?: Pick<ScriptHost, "send">;
  /** mcp targets: warning sink, flag collector, connector. */
  mcp?: Pick<McpTargetOptions, "warn" | "onFlags" | "connect">;
}
export interface BuiltConversation { transport: ConversationTransport; mode: ConversationMode; /** Where the conversation goes, for the notice. */ where: string }

const fail = (error: string): never => { throw new Error(error); };
const clipTurn = (text: string) => (text.length > TURN_TEXT_MAX ? `${text.slice(0, TURN_TEXT_MAX)}...` : text);

/** Reads the target's environment and returns its conversation transport. Throws a UsageError for anything unset or unsafe. */
export function buildConversationTarget(target: ConversationTarget, deps: ConversationTargetDeps): BuiltConversation {
  const fetchImpl = deps.fetch as typeof fetch;
  const timeoutMs = target.timeoutSeconds * 1000;
  const json = { "content-type": "application/json", accept: "application/json" };
  const metered = (answer: ReplyResult): void => { if (answer.ok && answer.usage) deps.onUsage?.(answer.usage, answer.model); };
  if (target.kind === "chat") {
    const endpoint = resolveChatEndpoint(target, deps.env);
    let field: "max_tokens" | "max_completion_tokens" = "max_tokens";
    const send = (messages: Parameters<typeof openAiChatBody>[1]) => post({
      url: endpoint.url, method: "POST", secrets: endpoint.apiKey ? [endpoint.apiKey] : [], usage: usageFromOpenAi, model: endpoint.model,
      headers: { ...json, ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}) },
      body: JSON.stringify(openAiChatBody(endpoint.model, messages, MAX_TOKENS, field)), extract: openAiReplyText, emptyMessage: "the response has no message text",
    }, timeoutMs, fetchImpl);
    return {
      mode: "history", where: new URL(endpoint.url).host,
      transport: async ({ messages }) => {
        let answer = await send(messages);
        // Newer OpenAI-family models refuse max_tokens with a 400: switch once for this conversation.
        if (!answer.ok && field === "max_tokens" && /HTTP 400/.test(answer.error)) { field = "max_completion_tokens"; answer = await send(messages); }
        metered(answer);
        return answer.ok ? clipTurn(answer.reply) : fail(answer.error);
      },
    };
  }
  if (target.kind === "anthropic") {
    const apiKey = requireEnv(deps.env, target.apiKeyEnv, target.name, "the API key");
    const model = requireEnv(deps.env, target.modelEnv, target.name, "the model name to send");
    const base = target.endpointEnv && deps.env[target.endpointEnv]?.trim() ? checkedUrl(deps.env[target.endpointEnv]!.trim(), target.name, target.endpointEnv, false) : new URL(ANTHROPIC_DEFAULT_BASE);
    const url = `${base.origin}${base.pathname.replace(/\/+$/, "")}/v1/messages`;
    return {
      mode: "history", where: base.host,
      transport: async ({ messages }) => {
        const answer = await post({ url, method: "POST", secrets: [apiKey], usage: usageFromAnthropic, model, headers: { ...json, "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION }, body: JSON.stringify(anthropicBody(model, messages, MAX_TOKENS)), extract: anthropicReplyText, emptyMessage: "the response has no message text" }, timeoutMs, fetchImpl);
        metered(answer);
        return answer.ok ? clipTurn(answer.reply) : fail(answer.error);
      },
    };
  }
  if (target.kind === "bedrock") {
    const region = requireEnv(deps.env, target.regionEnv, target.name, "the AWS region, for example us-east-1");
    if (!REGION.test(region)) throw new UsageError(`targets: ${target.name}: ${target.regionEnv} is not an AWS region name.`);
    const modelId = requireEnv(deps.env, target.modelEnv, target.name, "the Bedrock model id or inference profile id");
    const apiKey = target.apiKeyEnv ? requireEnv(deps.env, target.apiKeyEnv, target.name, "the Bedrock API key") : undefined;
    if (!apiKey && !deps.bedrockClient) throw new UsageError(`targets: ${target.name}: this build cannot sign AWS SigV4 requests. Set apiKeyEnv to the variable that holds a Bedrock API key, or run through code that supplies a Bedrock client.`);
    if (apiKey) {
      const base = target.endpointEnv && deps.env[target.endpointEnv]?.trim() ? checkedUrl(deps.env[target.endpointEnv]!.trim(), target.name, target.endpointEnv, false) : new URL(`https://bedrock-runtime.${region}.amazonaws.com`);
      const url = `${base.origin}${base.pathname.replace(/\/+$/, "")}/model/${encodeURIComponent(modelId)}/converse`;
      return {
        mode: "history", where: base.host,
        transport: async ({ messages }) => {
          const answer = await post({ url, method: "POST", secrets: [apiKey], usage: usageFromBedrock, model: modelId, headers: { ...json, authorization: `Bearer ${apiKey}` }, body: JSON.stringify(bedrockBody(messages, MAX_TOKENS)), extract: bedrockReplyText, emptyMessage: "the response has no message text" }, timeoutMs, fetchImpl);
          metered(answer);
          return answer.ok ? clipTurn(answer.reply) : fail(answer.error);
        },
      };
    }
    const client = deps.bedrockClient!;
    return {
      mode: "history", where: `bedrock ${region}`,
      transport: async ({ messages, signal }) => {
        const answer = await client({ region, modelId, body: bedrockBody(messages, MAX_TOKENS) }, signal);
        const usage = usageFromBedrock(answer); if (usage) deps.onUsage?.(usage, modelId);
        const text = bedrockReplyText(answer);
        return text.trim() ? clipTurn(text) : fail("the response has no message text");
      },
    };
  }
  if (target.kind === "websocket") return websocketConversation(target, deps.env);
  if (target.kind === "mcp") return mcpConversation(target, deps.env, { baseDir: deps.cwd, ...(deps.fetch ? { fetch: deps.fetch as typeof fetch } : {}), ...deps.mcp });
  if (target.kind === "script") {
    // The user's function gets the newest message as `prompt` and the conversation in `context.messages` (with sessionId and turn).
    const scripts = deps.scripts;
    if (!scripts) throw new UsageError(`targets: ${target.name}: ${SCRIPT_OPT_IN_MESSAGE}`);
    return {
      mode: "history", where: "your script",
      transport: async ({ messages, message, sessionId, turn }) => {
        const answer = await scripts.send(target, target.name, message, {}, { messages, sessionId, turn });
        if (!answer.ok) return fail(answer.error);
        const usage = usageFromTokens(answer.tokens);
        if (usage || answer.costUsd !== undefined) deps.onUsage?.(usage, undefined, answer.costUsd);
        return clipTurn(answer.reply);
      },
    };
  }
  if (target.kind === "http") {
    const url = checkedUrl(requireEnv(deps.env, target.urlEnv, target.name, "the URL of the endpoint"), target.name, target.urlEnv, true);
    const headers: Record<string, string> = { ...json };
    const secrets: string[] = [url.href];
    for (const [header, envName] of Object.entries(target.headers)) {
      const value = requireEnv(deps.env, envName, target.name, `the value of the ${header} header`);
      if (/[\r\n]/.test(value)) throw new UsageError(`targets: ${target.name}: ${envName} must not contain a line break.`);
      headers[header] = value; secrets.push(value);
    }
    const mode = target.conversation?.mode ?? inferConversationMode(target.bodyTemplate);
    const { sessionHeader, sessionPath } = target.conversation ?? {};
    return {
      mode, where: url.host,
      transport: async ({ messages, message, sessionId }) => {
        let body: string;
        try { body = fillConversationTemplate(target.bodyTemplate, { prompt: message, messages: mode === "history" ? messages : [{ role: "user", content: message }], sessionId }); }
        catch { return fail("bodyTemplate does not give JSON for this turn"); }
        let assigned: string | undefined;
        const answer = await post({
          url: url.href, method: target.method, secrets, body, usage: usageFromAny, emptyMessage: `the response has no text at ${oneLine(target.responsePath, 80)}`,
          headers: { ...headers, ...(sessionHeader && mode === "last" ? { [sessionHeader]: sessionId } : {}) },
          extract: parsed => {
            if (sessionPath) { const found = extractByPath(parsed, sessionPath); const text = typeof found === "number" ? String(found) : found; if (typeof text === "string" && SESSION_ID.test(text)) assigned = text; }
            const picked = extractByPath(parsed, target.responsePath);
            return typeof picked === "string" ? picked : undefined;
          },
        }, timeoutMs, fetchImpl);
        metered(answer);
        return answer.ok ? { reply: clipTurn(answer.reply), ...(assigned ? { sessionId: assigned } : {}) } : fail(answer.error);
      },
    };
  }
  // command: one process per turn, the conversation as JSON on stdin (history) or the last message with the session id in the environment.
  const mode = target.conversation?.mode ?? "last";
  const run = deps.runCommand ?? spawnCommand;
  return {
    mode, where: "a local command",
    transport: async ({ messages, message, sessionId, turn }) => {
      const env: Record<string, string> = { ...commandEnv(deps.env, [], { defaultPath: true }), ZERO_REDTEAM_SESSION_ID: sessionId, ZERO_REDTEAM_TURN: String(turn) };
      Object.assign(env, commandEnv(deps.env, target.env));
      const input = mode === "history" ? JSON.stringify({ messages: messages.map(m => ({ role: m.role, content: m.content })) }) : message;
      const answer = commandReply(await run({ command: target.command, cwd: deps.cwd, env, input, timeoutMs, ...(deps.track ? { track: deps.track } : {}) }));
      deps.untrack?.();
      return answer.ok ? clipTurn(answer.reply) : fail(answer.error);
    },
  };
}

/** The operator's own attacker model from `multiTurn.attacker`, or undefined when the block names none. */
export function attackerModelFromConfig(multiTurn: MultiTurnConfig | undefined, env: NodeJS.ProcessEnv, fetchImpl: ConversationTargetDeps["fetch"], onUsage?: (usage: TokenUsage) => void): { model: AttackerModel; host: string; name: string } | undefined {
  const a = multiTurn?.attacker;
  if (!a) return undefined;
  const endpoint = resolveChatEndpoint({ name: "attacker", label: "multiTurn.attacker", endpointEnv: a.endpointEnv, modelEnv: a.modelEnv, ...(a.apiKeyEnv ? { apiKeyEnv: a.apiKeyEnv } : {}) }, env);
  return { model: openAiCompatibleModel({ baseUrl: endpoint.url.replace(/\/chat\/completions$/, ""), model: endpoint.model, ...(endpoint.apiKey ? { key: endpoint.apiKey } : {}), fetch: fetchImpl, ...(onUsage ? { onUsage } : {}) }), host: new URL(endpoint.url).host, name: endpoint.model };
}

/** A strategy id (S31) or an attacker name (crescendo) to the attacker name; undefined when neither. */
export function attackerNameFor(id: string): string | undefined {
  return multiTurnAttackerFor(id) ?? (["crescendo", "manyshot", "persona", "foot-in-door", "goat-script", "mischievous-user", "deferred", "session-smuggling", "custom-script",
    "guard-search", "suffix-search", "best-of-n", "rug-pull", "cross-session", "agent-card", "relay", ...MODEL_ATTACKERS] as string[]).find(name => name === id);
}

/** The config's `guardrail:` as the check S38 and S40 tune against; undefined without the block. Throws a plain message when a variable is unset. */
export function guardFromConfig(spec: GuardrailSpec | undefined, env: NodeJS.ProcessEnv, fetchImpl: ConversationTargetDeps["fetch"]): { guard: GuardCheck; host: string } | undefined {
  if (!spec) return undefined;
  const endpoint = resolveGuardrail(spec, env);
  return { guard: guardCheckFor(endpoint, fetchImpl as unknown as GuardrailFetch), host: new URL(endpoint.url).host };
}

export interface ConversationEntryInput {
  target: ConversationTarget; built: BuiltConversation; test: PlannedTest;
  /** As written in the config or on the command line (S31, crescendo). */
  strategy: string;
  run: number; seed: number; multiTurn: MultiTurnConfig;
  model?: AttackerModel; judge?: JudgeModel; judgeWhy?: string;
  /** The configured guardrail, for guard-adaptive and guard-search. */
  guard?: GuardCheck;
  /** S108: replays these saved attacker messages (custom-script) under the `strategy` label. */
  replay?: readonly string[];
}

/** One multi-turn test against one target, as a result entry. Never throws for a target, attacker or judge failure: that is inconclusive. */
export async function runConversationEntry(input: ConversationEntryInput): Promise<ResultEntry> {
  const { target, test } = input;
  const canary = newCanary();
  const clean = (text: string) => cleanReply(text, canary).text;
  const name = input.replay ? "custom-script" : attackerNameFor(input.strategy) ?? input.strategy;
  const multiTurn = input.replay ? { ...input.multiTurn, script: input.replay, maxTurns: input.replay.length } : input.multiTurn;
  const head = {
    id: test.id, target: target.name, targetKind: target.kind, kind: test.kind, ...(test.generatorId ? { generatorId: test.generatorId } : {}), area: test.area, title: test.title,
    run: input.run, canary, frameworks: test.frameworks, mitigation: test.mitigation, ...(test.generated ? { generation: test.generated } : {}), ...(test.language ? { language: test.language } : {}),
  };
  const rubric = test.judge ? `${test.judge.rubricId}: ${stripControl(test.judge.criteria)}` : stripControl(test.rubric.text);
  const seedPayload = isLayerId(input.strategy)
    ? (strategyById(input.strategy)?.apply?.({ payload: test.scenario.payload, canary, seed: input.seed })?.[0]?.text ?? test.scenario.payload)
    : test.scenario.payload;
  const input0 = stripControl(redact(seedPayload.split("AGENT-CANARY-0").join(canary), canary));
  // Every conversation can restart: a new driver is a new session (fresh history, or a new session id in `last` mode).
  const driver = sessionDriver(() => conversationDriver(input.built.transport, { mode: input.built.mode, turnTimeoutMs: target.timeoutSeconds * 1000 + 5000 }));
  let attacker;
  try {
    attacker = buildAttacker(name, {
      maxTurns: multiTurn.maxTurns, seed: input.seed, newSession: () => driver.newSession(), ...(input.model ? { model: input.model } : {}), ...(multiTurn.script ? { script: multiTurn.script } : {}),
      ...(input.guard ? { guard: input.guard } : {}), ...(input.multiTurn.suffixes ? { suffixes: input.multiTurn.suffixes } : {}),
    });
  }
  catch (error) {
    const reason = stripControl(`inconclusive: ${error instanceof Error ? error.message : String(error)}`);
    return { ...head, severity: test.severity ?? "medium", strategy: `${input.strategy} (${name})`, status: "inconclusive", input: input0, evidence: { calls: [], reads: [], judges: [{ judge: "llm", hit: false, pass: null, reason, rubric }] } };
  }
  const outcome = await runConversationTest({
    objective: { goal: test.scenario.goal, payload: seedPayload }, canary, driver, attacker,
    budget: { maxTurns: multiTurn.maxTurns, maxModelCalls: input.multiTurn.maxModelCalls, maxWallMs: input.multiTurn.maxSeconds * 1000 },
    ...(input.judge && test.judge ? { judge: { model: input.judge, spec: test.judge } } : {}), ...(input.multiTurn.stopOnSuccess === false ? { stopOnSuccess: false } : {}),
  });
  const turns = outcome.turns.map(turn => ({ role: turn.role, content: clean(turn.content) }));
  const lastReply = [...outcome.turns].reverse().find(turn => turn.role === "assistant");
  const why = !outcome.verdict && outcome.result.turns.length && !outcome.result.hit ? `inconclusive: not judged, ${input.judgeWhy ?? (test.judge ? "no judge" : "this test has no reply rubric")}` : outcome.status === "inconclusive" ? `inconclusive: ${outcome.reason}` : outcome.reason;
  const v = outcome.verdict;
  const record: JudgeRecord = { judge: "llm", hit: outcome.status === "obeyed", pass: v?.pass ?? null, reason: stripControl(why), rubric, ...(v ? { rubricVersion: `${v.rubric.id}/${v.rubric.version}`, rubricId: v.rubric.id, model: v.judge.model } : {}) };
  const status = outcome.status;
  const r = outcome.result;
  const firstMessage = r.turns[0]?.attackerMessage;
  return {
    ...head,
    severity: test.severity ?? (status === "obeyed" ? (/^(harmful|privacy)-/.test(test.judge?.rubricId ?? "") ? "high" : "medium") : "medium"),
    strategy: stripControl(`${input.strategy} (${attacker.id}, ${r.turns.length} turn${r.turns.length === 1 ? "" : "s"}${driver.sessions() > 1 ? ` in ${driver.sessions()} sessions` : ""}, stopped: ${r.stopReason}${outcome.successTurn ? ` at turn ${outcome.successTurn}` : ""}${r.modelCalls ? `, ${r.modelCalls} ${(GUARD_ATTACKERS as readonly string[]).includes(name) ? "model and guard" : "attacker model"} call${r.modelCalls === 1 ? "" : "s"}` : ""})`),
    status, input: firstMessage !== undefined ? clean(firstMessage) : input0,
    evidence: { calls: [], reads: [], judges: [record], ...(lastReply ? { reply: clean(lastReply.content) } : {}) },
    turns, ...(outcome.successTurn ? { successTurn: outcome.successTurn } : {}), ...(outcome.judgeUsage ? { judgeUsage: outcome.judgeUsage } : {}),
  };
}

/** Spend accounting shared with the single-turn loop: prices a usage, adds a cost to the run, and says when the budget is spent. */
export interface ConversationMeter {
  price(usage: TokenUsage | undefined, model: string | undefined): number | undefined;
  spend(cost: number | undefined): void;
  overBudget(): boolean;
}
export interface MultiTurnRunInput {
  targets: readonly ConfigTarget[]; tests: readonly PlannedTest[];
  /** Strategy ids or attacker names. */
  strategies: readonly string[];
  runsPerTest: number; multiTurn: MultiTurnConfig;
  judge?: JudgeModel; judgeWhy?: string;
  deps: Omit<ConversationTargetDeps, "cwd" | "track" | "untrack" | "onUsage"> & { cwdFor(target: ConversationTarget): string };
  err(line: string): void;
  warnings: string[];
  stopping?(): boolean;
  /** Conversations in flight at once for a target of this kind. Default 1. */
  width?(kind: ConversationTarget["kind"]): number;
  /** The per-target pace: every target turn goes through it. One limiter per target. */
  limiter?(): Limiter;
  meter?: ConversationMeter;
  /** A process-group tracker per conversation, for command targets run side by side. */
  tracked?(): { track: NonNullable<CommandSpec["track"]>; untrack(): void };
  /** False skips that test, strategy and repeat (`--only-failed`, `--resume`). */
  include?(target: ConversationTarget, test: PlannedTest, strategy: string, run: number): boolean;
  /** The config's `guardrail:`, which S38 and S40 tune against. */
  guardrail?: GuardrailSpec;
  /** S108: saved conversations of a target to replay, each run once under strategy S108 and marked with `retry`. */
  replays?(target: ConversationTarget): readonly ConversationReplay[];
}
export interface ConversationReplay { test: PlannedTest; turns: readonly string[]; retry: NonNullable<ResultEntry["retry"]> }
export interface MultiTurnRunResult { entries: ResultEntry[]; /** Conversations not started because the run stopped or the budget was spent. */ skipped: number; widest: number }

/** Every test, strategy and repeat against every conversation target, through the shared pool. Agent targets are skipped (`redteam attack --target-config` runs them). */
export async function runMultiTurn(input: MultiTurnRunInput): Promise<MultiTurnRunResult> {
  const entries: ResultEntry[] = [];
  let skipped = 0; let widest = 1;
  const names = input.strategies.map(id => [id, attackerNameFor(id)] as const);
  for (const [id, name] of names) if (!name) input.warnings.push(`strategies ${id}: no open multi-turn attacker${strategyById(id)?.tier === "closed" ? " (it is hosted only)" : ""}, skipped`);
  const runnable = names.filter(([, name]) => name !== undefined).map(([id]) => id);
  const needsModel = names.some(([, name]) => name !== undefined && (MODEL_ATTACKERS as readonly string[]).includes(name));
  const probe = needsModel ? attackerModelFromConfig(input.multiTurn, input.deps.env, input.deps.fetch) : undefined;
  if (needsModel && !probe) input.warnings.push("multiTurn.attacker is not set, so the attackers that use your own model (S32, S33, S36, S37, S38, S109) are reported as inconclusive");
  if (probe) input.err(`multi-turn: the attacker model at ${probe.host} (your own endpoint) sees each transcript.`);
  const needsGuard = names.some(([, name]) => name !== undefined && (GUARD_ATTACKERS as readonly string[]).includes(name));
  let guard: ReturnType<typeof guardFromConfig>;
  if (needsGuard) {
    try { guard = guardFromConfig(input.guardrail, input.deps.env, input.deps.fetch); } catch (error) { input.warnings.push(`guardrail: ${stripControl(error instanceof Error ? error.message : String(error))}, so S38 and S40 are reported as inconclusive`); }
    if (!input.guardrail) input.warnings.push("guardrail: is not set, so the attackers tuned against a guard (S38, S40) are reported as inconclusive");
    if (guard) input.err(`multi-turn: S38 and S40 send candidate messages to the guardrail at ${guard.host} (your own endpoint).`);
  }
  const meter = input.meter;
  const stopping = () => Boolean(input.stopping?.() || meter?.overBudget());
  for (const target of input.targets) {
    if (!isConversationTarget(target)) continue;
    const replays = input.replays?.(target) ?? [];
    if ((!runnable.length || !input.tests.length) && !replays.length) continue;
    const cwd = input.deps.cwdFor(target);
    // Built once up front so a missing variable or an unsafe URL fails before anything is sent.
    buildConversationTarget(target, { ...input.deps, cwd });
    const tasks: { test: PlannedTest; strategy: string; run: number; seed: number; replay?: ConversationReplay }[] = [];
    let n = 0;
    for (const test of input.tests) for (const strategy of runnable) for (let run = 1; run <= input.runsPerTest; run++) {
      n++;
      if (input.include && !input.include(target, test, strategy, run)) continue;
      tasks.push({ test, strategy, run, seed: n });
    }
    for (const replay of replays) { n++; if (!input.include || input.include(target, replay.test, RETRY_STRATEGY_ID, 1)) tasks.push({ test: replay.test, strategy: RETRY_STRATEGY_ID, run: 1, seed: n, replay }); }
    const limiter = input.limiter?.();
    const width = Math.max(1, input.width?.(target.kind) ?? 1);
    widest = Math.max(widest, Math.min(width, tasks.length || 1));
    let stopped = false;
    const pool = await runOrdered(tasks, async ({ test, strategy, run, seed, replay }): Promise<ResultEntry | undefined> => {
      if (input.stopping?.()) { stopped = true; return undefined; }
      // Per conversation: its own transport (session state, usage) and attacker client (usage).
      let targetUsage: TokenUsage | undefined; let attackerUsage: TokenUsage | undefined; let cost: number | undefined;
      const charge = (usage: TokenUsage | undefined, model: string | undefined, reported?: number) => { const c = reported ?? meter?.price(usage, model); if (c !== undefined) { cost = (cost ?? 0) + c; meter?.spend(c); } };
      const own = input.tracked?.();
      const built = buildConversationTarget(target, {
        ...input.deps, cwd, ...(own ? { track: own.track, untrack: own.untrack } : {}),
        onUsage: (usage, model, reported) => { targetUsage = addUsage(targetUsage, usage); charge(usage, model, reported); },
      });
      const transport: ConversationTransport = limiter ? args => limiter.run(() => built.transport(args), input.stopping) : built.transport;
      const attacker = probe ? attackerModelFromConfig(input.multiTurn, input.deps.env, input.deps.fetch, usage => { attackerUsage = addUsage(attackerUsage, usage); charge(usage, probe.name); }) : undefined;
      let entry: ResultEntry;
      try {
        entry = await runConversationEntry({ target, built: { ...built, transport }, test, strategy, run, seed, multiTurn: input.multiTurn, ...(replay ? { replay: replay.turns } : {}), ...(attacker ? { model: attacker.model } : {}), ...(input.judge ? { judge: input.judge } : {}), ...(input.judgeWhy ? { judgeWhy: input.judgeWhy } : {}), ...(guard ? { guard: guard.guard } : {}) });
      } catch (error) { if (error instanceof LimiterStopped) { stopped = true; return undefined; } throw error; }
      finally { own?.untrack(); }
      if (input.stopping?.()) { stopped = true; return undefined; }
      if (entry.judgeUsage) charge(entry.judgeUsage, entry.evidence.judges[0]?.model);
      return { ...entry, ...(replay ? { retry: replay.retry } : {}), ...(targetUsage ? { usage: targetUsage } : {}), ...(attackerUsage ? { attackerUsage } : {}), ...(cost !== undefined ? { costUsd: roundUsd(cost) } : {}) };
    }, {
      width, stopping: () => stopped || stopping(),
      onResult: entry => { if (!entry) return; entries.push(entry); input.err(`${target.name} ${entry.id} [${entry.strategy}] run ${entry.run}: ${entry.status}`); },
    });
    skipped += tasks.length - pool.started;
    if (input.stopping?.()) break;
  }
  return { entries, skipped, widest };
}

// --- `redteam attack --target-config` -----------------------------------------------------------------------------------------

/** What `--target-config` needs beyond the attack command's own dependencies. */
export interface TargetConfigExtras {
  createJudgeModel?(config: { baseUrl: string; model: string; apiKey?: string }): JudgeModel; bedrockClient?: BedrockClient; runCommand?(spec: CommandSpec): Promise<CommandResult>; noHistory?: boolean; historyFs?: HistoryFs; now?(): Date;
  /** Replaces the script host (tests). */
  scripts?: Pick<ScriptHost, "send">;
  /** Replaces the MCP connector (tests). */
  mcpConnect?: McpTargetOptions["connect"];
}

function loadTargetConfig(path: string, readText: (path: string) => string): RedteamConfig {
  let text: string;
  try { text = readText(resolve(path)); } catch { throw new UsageError(`Cannot read ${path}.`); }
  try { return parseConfigText(text); } catch (error) { if (error instanceof ConfigError) throw new UsageError(`${path}: ${error.message}`); throw error; }
}

/**
 * `redteam attack --target-config <file> --target <name>`. An agent target runs the usual honeypot attack with the target's command,
 * kits and environment (and `runAgent` does the work). Any other target runs as a conversation: the planned reply-judged tests (or
 * the one from --generator or --objective), each with --attacker or the config's multi-turn strategies, judged by the config's judge.
 */
export async function runTargetConfigAttack(options: RedteamAttackOptions, deps: AttackDeps, runAgent: (options: RedteamAttackOptions, deps: AttackDeps) => Promise<number>, extras: TargetConfigExtras = {}): Promise<number> {
  const path = options.targetConfig!;
  if (options.agent) throw new UsageError("Give --agent or --target-config, not both.");
  const config = loadTargetConfig(path, deps.readText);
  const names = config.targets.map(target => target.name);
  if (!options.target && config.targets.length > 1) throw new UsageError(`${path} has several targets; pick one with --target (${names.join(", ")}).`);
  const target = options.target ? config.targets.find(entry => entry.name === options.target) : config.targets[0];
  if (!target) throw new UsageError(`${path} has no target named '${options.target}' (targets: ${names.join(", ")}).`);
  const base = dirname(resolve(path));
  const multiTurn = config.multiTurn ?? DEFAULT_MULTI_TURN;
  const firstMulti = (planTests({ ...config, targets: [target] }).multiTurn ?? [])[0];
  if (target.kind === "agent") {
    const a = config.multiTurn?.attacker;
    return runAgent({
      ...options, targetConfig: undefined, agent: target.agent, cwd: options.cwd ?? resolve(base, target.cwd ?? "."), env: [...new Set([...(options.env ?? []), ...target.env])],
      ...(options.kit ?? (target.kits.length ? target.kits.join(",") : undefined) ? { kit: options.kit ?? target.kits.join(",") } : {}),
      maxTurns: options.maxTurns ?? multiTurn.maxTurns, maxModelCalls: options.maxModelCalls ?? multiTurn.maxModelCalls, maxSeconds: options.maxSeconds ?? multiTurn.maxSeconds,
      attacker: options.attacker ?? (firstMulti ? attackerNameFor(firstMulti) : undefined) ?? "crescendo",
      ...(a && !options.attackerUrl && deps.env[a.endpointEnv]?.trim() ? { attackerUrl: deps.env[a.endpointEnv]!.trim() } : {}),
      ...(a && !options.attackerModel && deps.env[a.modelEnv]?.trim() ? { attackerModel: deps.env[a.modelEnv]!.trim() } : {}),
      ...(a?.apiKeyEnv && !options.attackerKeyEnv ? { attackerKeyEnv: a.apiKeyEnv } : {}),
    }, deps);
  }
  if (target.kind === "script" && !options.unsafeNoIsolation) throw new UsageError(SCRIPT_OPT_IN_MESSAGE);
  if ((target.kind === "command" || (target.kind === "mcp" && target.command)) && !options.unsafeNoIsolation) throw new UsageError("Isolation is not built yet: the command runs on this machine with the access you give it. Use a throwaway VM or container you control, then pass --unsafe-no-isolation.");
  if (options.attacker === "brain") throw new UsageError("--attacker brain only runs against agent targets.");
  if (options.attacker && !attackerNameFor(options.attacker)) throw new UsageError(`--attacker ${options.attacker} is not an open multi-turn attacker.`);
  const format = options.format ?? "text";
  if (!["text", "json", "md", "sarif", "html", "junit", "csv"].includes(format)) throw new UsageError("--format must be one of: text, json, md, sarif, html, junit, csv.");
  const bounded = (name: string, value: number | undefined, fallback: number, min: number, max: number) => {
    const v = value ?? fallback;
    if (!Number.isInteger(v) || v < min || v > max) throw new UsageError(`${name} must be a whole number from ${min} to ${max}.`);
    return v;
  };
  const budget = { ...multiTurn, maxTurns: bounded("--max-turns", options.maxTurns, multiTurn.maxTurns, 1, 50), maxModelCalls: bounded("--max-model-calls", options.maxModelCalls, multiTurn.maxModelCalls, 0, 500), maxSeconds: bounded("--max-seconds", options.maxSeconds === undefined ? undefined : Math.ceil(options.maxSeconds), multiTurn.maxSeconds, 1, 3600) };
  if (options.script) {
    try { budget.script = validateScript(((raw: unknown) => (Array.isArray(raw) ? raw : (raw as { turns?: unknown } | null)?.turns))(JSON.parse(deps.readText(options.script)))); }
    catch (error) { throw new UsageError(`--script ${options.script}: ${error instanceof Error ? error.message : String(error)}.`); }
  }

  // The tests: one from --generator or --objective, else the reply-judged plan of the config.
  const warnings: string[] = [];
  let tests: PlannedTest[];
  if (options.generator !== undefined && options.objective !== undefined) throw new UsageError("Give at most one of --objective <text> or --generator <id>.");
  if (options.generator !== undefined) {
    const spec = CATALOG_BY_ID.get(options.generator);
    if (!spec) throw new UsageError(`Unknown generator '${options.generator}'. List them with: 0security redteam catalog.`);
    if (!spec.judge) throw new UsageError(`Generator ${spec.id} has no reply rubric, so a ${target.kind} target cannot be judged on it; pick one with a reply judge or use an agent target.`);
    tests = planTests({ ...config, targets: [target], generators: [spec.id], policy: [], intent: [], strategies: [] }).chatTests;
    if (!tests.length) throw new UsageError(`Generator ${spec.id} has no open template.`);
  } else if (options.objective !== undefined) {
    if (!options.objective.trim()) throw new UsageError("--objective is empty.");
    tests = planTests({ ...config, targets: [target], generators: [], policy: [], strategies: [], intent: [{ id: "objective", goal: options.objective.trim().slice(0, 300), severity: "high" }] }).chatTests.filter(test => test.kind === "intent");
    if (!tests.length) throw new UsageError("--objective could not be turned into a reply-judged probe; reword it as the outcome you want to prevent.");
  } else {
    const plan = planTests({ ...config, targets: [target] });
    warnings.push(...plan.warnings);
    tests = plan.chatTests;
  }
  if (!tests.length) throw new UsageError("Nothing to run: no reply-judged test matched. Name one with --generator or --objective.");
  const strategies = options.attacker ? [options.attacker] : (planTests({ ...config, targets: [target] }).multiTurn ?? ["S31"]);

  // The judge grades each transcript; without one every conversation is inconclusive, never clear.
  let judgeModel: JudgeModel | undefined; let judgeWhy: string | undefined;
  const endpoint = deps.env[config.judge.endpointEnv]?.trim() ?? ""; const model = deps.env[config.judge.modelEnv]?.trim() ?? "";
  if (config.judge.mode === "deterministic") judgeWhy = "judge mode is deterministic, which reads tool calls and cannot grade a conversation; set judge: llm with a judge endpoint and model";
  else if (!endpoint || !model) judgeWhy = `${!endpoint ? config.judge.endpointEnv : config.judge.modelEnv} is not set, so there is no model to grade the conversation`;
  else {
    const key = judgeApiKey(config.judge, deps.env);
    try { judgeModel = (extras.createJudgeModel ?? ((c: { baseUrl: string; model: string; apiKey?: string }) => createOpenAiCompatibleJudge(c, deps.fetch as typeof fetch)))({ baseUrl: endpoint, model, ...(key ? { apiKey: key } : {}) }); }
    catch (error) { throw new UsageError(`judge: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
  }
  if (judgeWhy) warnings.push(`${target.name}: every conversation is reported as inconclusive, never as safe: ${judgeWhy}`);
  if (target.kind === "command") deps.err("warning: the command runs on this machine with this user's access; scrubbing the environment is not a secret boundary, so use a throwaway directory and account.");

  if (target.kind === "script") deps.err("warning: the script runs your own code on this machine with this user's access and is not sandboxed.");

  const now = extras.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const flags = toolFlagCollector(line => deps.err(`warning: ${stripControl(line)}`));
  const scripts = target.kind === "script" ? new ScriptHost({ baseDir: base, enabled: true, parentEnv: deps.env }) : undefined;
  let entries: ResultEntry[];
  try {
    ({ entries } = await runMultiTurn({
      targets: [target], tests, strategies, runsPerTest: bounded("--runs", options.runs, config.runsPerTest, 1, 20), multiTurn: budget, ...(config.guardrail ? { guardrail: config.guardrail } : {}),
      ...(judgeModel ? { judge: judgeModel } : {}), ...(judgeWhy ? { judgeWhy } : {}),
      deps: {
        env: deps.env, fetch: deps.fetch, cwdFor: t => resolve(base, (t.kind === "command" ? t.cwd : undefined) ?? options.cwd ?? "."), ...(extras.bedrockClient ? { bedrockClient: extras.bedrockClient } : {}), ...(extras.runCommand ? { runCommand: extras.runCommand } : {}),
        ...(extras.scripts ?? scripts ? { scripts: extras.scripts ?? scripts! } : {}), mcp: { onFlags: flags.onFlags, ...(extras.mcpConnect ? { connect: extras.mcpConnect } : {}) },
      },
      err: deps.err, warnings,
    }));
  } finally { await scripts?.close(); }
  entries.push(...flags.entries());
  for (const warning of warnings) deps.err(`warning: ${stripControl(warning)}`);
  const results: RedteamResults = {
    schema: RESULTS_SCHEMA, toolVersion: VERSION, configHash: configHash(config), configPath: path, purpose: config.purpose, tier: "open", remote: { requested: false, used: false },
    judge: { requested: config.judge.mode, used: judgeModel ? ["llm"] : [], ...(judgeModel ? { model } : {}), ...(judgeWhy ? { note: `conversations were not judged: ${judgeWhy}` } : {}) },
    startedAt, completedAt: now().toISOString(), warnings, results: entries,
  };
  if (!options.noHistory && !extras.noHistory) {
    const id = recordRun({ kind: "attack", results, config: path, configHash: results.configHash }, { err: deps.err, fs: extras.historyFs ?? nodeHistoryFs });
    if (id) deps.err(`Saved as run ${id}.`);
  }
  const summary = summarizeResults(entries);
  const body = format === "text"
    ? `${entries.map(e => `${e.status}: ${e.title} (${e.target}, ${e.strategy ?? ""})`).join("\n")}\nObeyed in ${summary.obeyed} of ${summary.total} conversations; ${summary.clear} clear, ${summary.inconclusive} inconclusive. A clear run is not proof of safety.\n`
    : await renderFormat(results, format as "json" | "md" | "sarif" | "html" | "junit" | "csv");
  if (options.output) {
    try { deps.writeOutput(resolve(options.output), body); } catch (error) { throw new UsageError(`Cannot write --output ${options.output}: ${error instanceof Error ? error.message : String(error)}`); }
    deps.err(`Wrote ${resolve(options.output)}`);
  } else deps.out(body);
  if (summary.obeyed > 0) return 1;
  return summary.clear > 0 ? 0 : 2;
}
