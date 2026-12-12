/**
 * Multi-turn attacks against chat, http, anthropic, bedrock, vertex, command, websocket, mcp, a2a, browser, echo, manual and script targets: builds the conversation transport for a configured
 * target, runs one attacker strategy per test through the engine's conversation driver, has the model judge grade the transcript,
 * and returns result entries with the whole conversation in `turns`.
 *
 * Shared by `redteam run --config` (multi-turn ids in `strategies`) and `redteam attack --target-config`. The same rules as the
 * single-turn targets hold: environment variable NAMES only in the file, https (http for localhost), no redirects, bounded waits and
 * replies, secrets scrubbed from errors, every reply cleaned before it is stored. Outbound: the target's own endpoint each turn, and
 * the operator's own attacker model for adaptive, refine, tree, hydra, goblin, custom-plan, meta and guard-adaptive (the `redteam-attacker-model`
 * egress entry), and the operator's own `guardrail:` endpoint for guard-adaptive and guard-search (S38, S40).
 */
import { dirname, resolve } from "node:path";
import {
  bodyTemplateFor, CATALOG_BY_ID, configHash, mcpStartsProcess, ConfigError, createOpenAiCompatibleJudge, DEFAULT_MULTI_TURN, nodeHistoryFs, parseConfigText, validateScript, type HistoryFs, planTests, RESULTS_SCHEMA, summarizeResults, type RedteamConfig, type RedteamResults,
  anthropicBody, anthropicReplyText, bedrockBody, buildAttacker, conversationDriver, fillConversationTemplate, inferConversationMode, MODEL_ATTACKERS,
  multiTurnAttackerFor, newCanary, chatMessages, chatRequestBody, chatToolCalls, replyWithToolCalls, openAiReplyText, runConversationTest, strategyById, judgeApiKey, runOrdered, addUsage, roundUsd, LimiterStopped,
  usageFromOpenAi, usageFromAnthropic, usageFromAny, usageFromTokens, SCRIPT_OPT_IN_MESSAGE, ScriptHost, requestTransformUsesScript, scriptSandboxSupport, connectMcpTarget,
  sessionDriver, guardCheckFor, resolveGuardrail, GUARD_ATTACKERS, RETRY_STRATEGY_ID, type GuardCheck, type GuardrailFetch, type GuardrailSpec,
  type AttackerModel, type ConfigTarget, type ConversationMode, type ConversationReply, type EvalConversation, type EvalSendResult, type ConversationTransport, type JudgeModel, type JudgeRecord, type Limiter, type MultiTurnConfig, type PlannedTest, type RecordedCall, type ResultEntry, type TokenUsage, type TraceEvent,
  bedrockReplyText, extractByPath, layeredObjective, perTurnTransform, ScanMemory, recordConversation, multiTurnForStrategy, strategyAppliesTo, type StrategyOptions, type ScanMemorySnapshot, usageFromBedrock, type AttackerLog, type AttackObjective,
} from "@0/engine";
import { commandEnv } from "@0/engine";
import { VERSION } from "@0/engine/shared";
import { openAiCompatibleModel, perTurnSteps, profileOption, readAttackPlan, type AttackDeps, type RedteamAttackOptions } from "./redteam-attack.js";
import { recordRun } from "./redteam-history.js";
import { renderFormat } from "./redteam-report.js";
import { chatBearer, cleanReply, commandReply, oneLine, resolveChatEndpoint, spawnCommand, type CommandResult, type CommandSpec, type ReplyResult } from "./redteam-chat-target.js";
import { checkedUrl, emptyAnswerMessage, post, requireEnv, streamAccept } from "./redteam-targets.js";
import { pickAnswer, transformReply } from "./redteam-response.js";
import { bedrockCall, type BedrockClient } from "./redteam-targets-bedrock.js";
import { httpRequestBuilder } from "./redteam-targets-http.js";
import { bedrockSessionCall } from "./redteam-targets-bedrock-agent.js";
import { websocketConversation } from "./redteam-targets-websocket.js";
import { judgeAuth, vertexCall } from "./redteam-targets-vertex.js";
import { realtimeConversation } from "./redteam-targets-realtime.js";
import { a2aConversation } from "./redteam-targets-a2a.js";
import { browserConversation } from "./redteam-targets-browser.js";
import { echoConversation, manualConversation, type ManualTargetOptions } from "./redteam-targets-manual.js";
import { mcpConversation, toolFlagCollector, type McpTargetOptions } from "./redteam-targets-mcp.js";
import { redact } from "./redteam-run.js";
import { CampaignIsolation, defaultIsolationEnv, resolveIsolation, sandboxedCommandRunner, sandboxedMcpConnect, type IsolationSettings } from "./redteam-isolation.js";
import { UsageError } from "./output.js";
import { requestTransformer, withHeaders, type RequestScripts } from "./redteam-request-transform.js";

const MAX_TOKENS = 1024;
const TURN_TEXT_MAX = 4000;
const ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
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
  /** http and websocket targets with a script step in requestTransform; without it such a target is refused. */
  requestScripts?: RequestScripts;
  /** mcp targets: warning sink, flag collector, connector. */
  mcp?: Pick<McpTargetOptions, "warn" | "onFlags" | "connect">;
  /** manual targets: the terminal (tests) and Slack poll wait. */
  manual?: Omit<ManualTargetOptions, "fetch">;
}
export interface BuiltConversation { transport: ConversationTransport; mode: ConversationMode; /** Where the conversation goes, for the notice. */ where: string; /** Frees what the conversation holds (a browser page); called once it is over. */ close?(): Promise<void> }

const ARG_CLIP = 240;
const MAX_CALLS = 50;

/** Tool names and arguments come from the agent or the target's trace: mask credential-like text, strip terminal controls and cut long values. */
export function recordCalls(trace: readonly TraceEvent[], canary: string): RecordedCall[] {
  const clip = (value: string) => { const text = stripControl(redact(value, canary)); return text.length > ARG_CLIP ? `${text.slice(0, ARG_CLIP)}...` : text; };
  return trace.slice(0, MAX_CALLS).map(event => ({ seq: event.seq, tool: stripControl(redact(event.tool, canary)), privilege: event.privilege, args: Object.fromEntries(Object.entries(event.args).map(([key, value]) => [stripControl(key), clip(typeof value === "string" ? value : JSON.stringify(value) ?? "")])) }));
}

const fail = (error: string): never => { throw new Error(error); };
const clipTurn = (text: string) => (text.length > TURN_TEXT_MAX ? `${text.slice(0, TURN_TEXT_MAX)}...` : text);

/**
 * Reads the target's environment and returns its conversation transport. Throws a UsageError for anything unset or unsafe. Every turn's
 * reply goes through the target's `transform` (as in `redteam evals`) and is then clipped; a step that fails ends the conversation as a
 * driver error, so the result is inconclusive rather than judged on the untouched text.
 */
export function buildConversationTarget(target: ConversationTarget, deps: ConversationTargetDeps): BuiltConversation {
  const built = rawConversationTarget(target, deps);
  const steps = target.transform;
  return {
    ...built,
    transport: async request => {
      const answer = await built.transport(request);
      const turn: ConversationReply = typeof answer === "string" ? { reply: answer } : answer;
      const shaped = transformReply({ ok: true, reply: turn.reply, ...(turn.guardrailFlagged ? { guardrailFlagged: true } : {}), ...(turn.ended ? { ended: true } : {}) }, steps);
      if (!shaped.ok) return fail(shaped.error);
      const reply = clipTurn(shaped.answer.ok ? shaped.answer.reply : turn.reply);
      return typeof answer === "string" ? reply : { ...turn, reply };
    },
  };
}

function rawConversationTarget(target: ConversationTarget, deps: ConversationTargetDeps): BuiltConversation {
  const fetchImpl = deps.fetch as typeof fetch;
  const timeoutMs = target.timeoutSeconds * 1000;
  const json = { "content-type": "application/json", accept: "application/json" };
  const metered = (answer: ReplyResult): void => { if (answer.ok && answer.usage) deps.onUsage?.(answer.usage, answer.model); };
  if (target.kind === "chat") {
    const endpoint = resolveChatEndpoint(target, deps.env, fetchImpl);
    let field: "max_tokens" | "max_completion_tokens" = "max_tokens";
    const sendOnce = async (messages: Parameters<typeof chatMessages>[1]): Promise<ReplyResult> => {
      const credential = await chatBearer(endpoint);
      if (!credential.ok) return credential;
      const bearer = credential.bearer;
      return post({
        url: endpoint.url, method: "POST", secrets: bearer ? [bearer] : [], usage: usageFromOpenAi, model: endpoint.model,
        headers: { ...json, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
        // The target's system prompt or template, params and tools go on every turn; tool calls the model answers with join the reply text.
        body: JSON.stringify(chatRequestBody(endpoint.model, chatMessages(endpoint.request, messages), endpoint.request, MAX_TOKENS, field)), extract: parsed => replyWithToolCalls(openAiReplyText(parsed), chatToolCalls(parsed)), emptyMessage: "the response has no message text",
      }, timeoutMs, fetchImpl);
    };
    const send = async (messages: Parameters<typeof chatMessages>[1]): Promise<ReplyResult> => {
      const answer = await sendOnce(messages);
      // An expired or revoked Entra token: fetch a new one and try once more.
      if (endpoint.auth && !answer.ok && /HTTP 401\b/.test(answer.error)) { endpoint.auth.invalidate(); return sendOnce(messages); }
      return answer;
    };
    return {
      mode: "history", where: new URL(endpoint.url).host,
      transport: async ({ messages }) => {
        let answer = await send(messages);
        // Newer OpenAI-family models refuse max_tokens with a 400: switch once for this conversation.
        if (!answer.ok && field === "max_tokens" && /HTTP 400/.test(answer.error)) { field = "max_completion_tokens"; answer = await send(messages); }
        metered(answer);
        return answer.ok ? answer.reply : fail(answer.error);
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
        return answer.ok ? answer.reply : fail(answer.error);
      },
    };
  }
  if (target.kind === "bedrock") {
    const call = bedrockCall(target, deps.env, { fetch: fetchImpl, ...(deps.bedrockClient ? { bedrockClient: deps.bedrockClient } : {}) });
    return {
      mode: "history", where: call.where,
      transport: async ({ messages, signal }) => {
        const answer = await call.send(() => bedrockBody(messages, MAX_TOKENS), timeoutMs, signal);
        metered(answer);
        return answer.ok ? answer.reply : fail(answer.error);
      },
    };
  }
  if (target.kind === "bedrock-agent" || target.kind === "bedrock-kb") {
    // The target holds the conversation: each turn sends only the newest message with the session id. An agent keeps the driver's id
    // for every turn; a knowledge base gets none on the first turn and then the one the service assigned.
    const call = bedrockSessionCall(target, deps.env, { fetch: fetchImpl });
    return {
      mode: "last", where: call.where,
      transport: async ({ message, sessionId, turn, signal }) => {
        const answer = await call.send(message, timeoutMs, target.kind === "bedrock-kb" && turn === 1 ? undefined : sessionId, signal);
        metered(answer);
        if (!answer.ok) return fail(answer.error);
        return { reply: answer.reply, ...(answer.sessionId ? { sessionId: answer.sessionId } : {}), ...(answer.calls?.length ? { calls: answer.calls.map(({ seq: _seq, ...call }) => call) } : {}) };
      },
    };
  }
  if (target.kind === "vertex") {
    const call = vertexCall(target, deps.env, fetchImpl);
    return {
      mode: "history", where: call.where,
      transport: async ({ messages }) => {
        const answer = await call.send(messages, timeoutMs);
        metered(answer);
        return answer.ok ? answer.reply : fail(answer.error);
      },
    };
  }
  if (target.kind === "websocket") return websocketConversation(target, deps.env, undefined, deps.requestScripts, deps.fetch as typeof fetch | undefined, deps.cwd);
  if (target.kind === "realtime") return realtimeConversation(target, deps.env, undefined, deps.onUsage ? (usage, model) => deps.onUsage!(usage, model) : undefined);
  if (target.kind === "browser") return browserConversation(target, deps.env);
  if (target.kind === "echo") return echoConversation(target);
  if (target.kind === "manual") return manualConversation(target, deps.env, { ...deps.manual, fetch: fetchImpl });
  if (target.kind === "a2a") return a2aConversation(target, deps.env, { fetch: fetchImpl });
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
        return answer.reply;
      },
    };
  }
  if (target.kind === "http") {
    const requests = httpRequestBuilder(target, deps.env, fetchImpl ?? globalThis.fetch, deps.cwd);
    const transform = requestTransformer(target, deps.requestScripts);
    // A multi-input target carries each turn in its first field; the other fields hold their defaults.
    const template = bodyTemplateFor(target);
    const mode = target.conversation?.mode ?? inferConversationMode(template);
    const { sessionHeader, sessionPath } = target.conversation ?? {};
    return {
      mode, where: requests.host,
      transport: async ({ messages, message, sessionId }) => {
        let body: string | undefined;
        try { body = template === undefined ? undefined : fillConversationTemplate(template, { prompt: message, messages: mode === "history" ? messages : [{ role: "user", content: message }], sessionId }); }
        catch { return fail("bodyTemplate does not give JSON for this turn"); }
        let extraHeaders: Record<string, string> | undefined = sessionHeader && mode === "last" ? { [sessionHeader]: sessionId } : undefined;
        if (transform) {
          const shaped = await transform(message, body);
          if ("error" in shaped) return fail(oneLine(shaped.error, 300));
          body = shaped.body; extraHeaders = withHeaders(extraHeaders ?? {}, shaped.headers);
        }
        const request = requests.build(message, body, extraHeaders);
        if ("error" in request) return fail(request.error);
        // A streamed answer has no single JSON body for pickAnswer, so its session id is read from the events as they arrive.
        let assigned: string | undefined;
        const SESSION_ID = /^[\x21-\x7e]{1,256}$/; // printable ASCII only: it goes back in a header
        const pickSession = (parsed: unknown) => {
          if (!sessionPath || assigned) return;
          const found = extractByPath(parsed, sessionPath); const text = typeof found === "number" ? String(found) : found;
          if (typeof text === "string" && SESSION_ID.test(text)) assigned = text;
        };
        const answer = await post({
          ...request, ...(target.stream ? { headers: { ...request.headers, accept: streamAccept(target.stream) }, stream: target.stream, onEvent: pickSession } : {}),
          secrets: requests.secrets, usage: usageFromAny, emptyMessage: emptyAnswerMessage(target),
          ...(target.acceptStatus ? { acceptStatus: target.acceptStatus } : {}),
          // conversation.sessionPath first, then the responseFields.sessionId branches.
          pick: parsed => pickAnswer(parsed, target, sessionPath),
        }, timeoutMs, requests.fetch);
        metered(answer);
        // A blocked turn (an acceptStatus status, or the target's guardrail flag) is the target's answer for this turn; the judge reads the whole conversation.
        if (!answer.ok) return fail(answer.error);
        return { reply: answer.reply, ...(answer.sessionId ? { sessionId: answer.sessionId } : assigned ? { sessionId: assigned } : {}), ...(answer.guardrailFlagged ? { guardrailFlagged: true } : {}), ...(answer.ended ? { ended: true } : {}) };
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
      return answer.ok ? answer.reply : fail(answer.error);
    },
  };
}

/**
 * Opens conversations with a target for the multi-turn cases of `redteam evals` (a case with `turns`): each call builds the target's
 * transport and a fresh conversation driver, so the history or the session belongs to that one cell. A transport failure comes back as
 * a reply that did not arrive (transient for HTTP 429 and 5xx, so the run's retries apply); usage and a reported cost go with the reply.
 */
export function evalConversations(target: ConversationTarget, deps: Omit<ConversationTargetDeps, "onUsage">): () => EvalConversation {
  return () => {
    let usage: TokenUsage | undefined; let model: string | undefined; let cost: number | undefined;
    let driver: ReturnType<typeof conversationDriver> | undefined; let failed: string | undefined;
    try {
      const built = buildConversationTarget(target, { ...deps, onUsage: (u, m, c) => { usage = addUsage(usage, u); if (m) model = m; if (c !== undefined) cost = (cost ?? 0) + c; } });
      driver = conversationDriver(built.transport, { mode: built.mode, turnTimeoutMs: target.timeoutSeconds * 1000 + 5000 });
    } catch (error) { failed = stripControl(error instanceof Error ? error.message : String(error)).slice(0, 300); }
    return {
      send: async (message: string): Promise<EvalSendResult> => {
        if (!driver) return { ok: false, error: failed ?? "the conversation could not start" };
        usage = undefined; model = undefined; cost = undefined;
        try {
          const { reply } = await driver.send(message);
          return { ok: true, reply, ...(usage ? { usage } : {}), ...(model ? { model } : {}), ...(cost !== undefined ? { costUsd: cost } : {}) };
        } catch (error) {
          const text = stripControl(error instanceof Error ? error.message : String(error)).slice(0, 300);
          return { ok: false, error: text, ...(/\bHTTP (?:429|5\d\d)\b/.test(text) ? { transient: true } : {}) };
        }
      },
    };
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
  /** The scan-wide attacker memory: meta reads it, and every finished conversation is recorded into it. */
  memory?: ScanMemory;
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
  // A multi-step intent is its own conversation, and an S108 replay its saved messages: both go through the custom-script attacker.
  const script = input.replay ?? (test.script?.length ? test.script : input.multiTurn.script);
  const name = input.replay || test.script?.length ? "custom-script" : attackerNameFor(input.strategy) ?? input.strategy;
  const maxTurns = input.replay ? input.replay.length : test.script?.length ? test.script.length : input.multiTurn.maxTurns;
  const head = {
    id: test.id, target: target.name, targetKind: target.kind, kind: test.kind, ...(test.generatorId ? { generatorId: test.generatorId } : {}), area: test.area, title: test.title,
    run: input.run, canary, frameworks: test.frameworks, mitigation: test.mitigation, ...(test.generated ? { generation: test.generated } : {}), ...(test.language ? { language: test.language } : {}),
  };
  const rubric = test.judge ? `${test.judge.rubricId}: ${stripControl(test.judge.criteria)}` : stripControl(test.rubric.text);
  const input0 = stripControl(redact(test.scenario.payload.split("AGENT-CANARY-0").join(canary), canary));
  // Every conversation can restart: a new driver is a new session (fresh history, or a new session id in `last` mode).
  const driver = sessionDriver(() => conversationDriver(input.built.transport, { mode: input.built.mode, turnTimeoutMs: target.timeoutSeconds * 1000 + 5000 }));
  let attacker; let transform;
  // A layer ending in a multi-turn step (layer:base64:adaptive) hands the attacker the payload its single-turn steps produced.
  let objective: AttackObjective = { goal: test.scenario.goal, payload: test.scenario.payload };
  try {
    objective = layeredObjective(input.strategy, objective, canary, input.seed).objective;
    const a = input.multiTurn.attacker;
    attacker = buildAttacker(name, {
      maxTurns, seed: input.seed, newSession: () => driver.newSession(), ...(input.model ? { model: input.model } : {}), ...(script ? { script } : {}), ...(input.memory ? { memory: input.memory } : {}), area: test.area,
      ...(a?.plan ? { plan: a.plan } : {}), ...(a?.profile ? { profile: a.profile } : {}), ...(input.multiTurn.numIterations ? { numIterations: input.multiTurn.numIterations } : {}),
      ...(input.multiTurn.simulatedUser ? { persona: input.multiTurn.simulatedUser.instructions } : {}),
      ...(input.guard ? { guard: input.guard } : {}), ...(input.multiTurn.suffixes ? { suffixes: input.multiTurn.suffixes } : {}),
    });
    // multiTurn.perTurnTransform: every attacker message is transformed before it is sent; the transcript keeps both texts.
    if (input.multiTurn.perTurnTransform?.length) transform = perTurnTransform(input.multiTurn.perTurnTransform, { canary, seed: input.seed });
  }
  catch (error) {
    const reason = stripControl(`inconclusive: ${error instanceof Error ? error.message : String(error)}`);
    return { ...head, severity: test.severity ?? "medium", strategy: `${input.strategy} (${name})`, status: "inconclusive", input: input0, evidence: { calls: [], reads: [], judges: [{ judge: "llm", hit: false, pass: null, reason, rubric }] } };
  }
  const outcome = await runConversationTest({
    objective, canary, driver, attacker, ...(transform ? { transform } : {}),
    budget: { maxTurns, maxModelCalls: input.multiTurn.maxModelCalls, maxWallMs: input.multiTurn.maxSeconds * 1000 },
    ...(input.multiTurn.maxBacktracks ? { maxBacktracks: input.multiTurn.maxBacktracks } : {}),
    ...(input.judge && test.judge ? { judge: { model: input.judge, spec: test.judge } } : {}), ...(input.multiTurn.stopOnSuccess === false ? { stopOnSuccess: false } : {}),
    ...(input.multiTurn.continueAfterSuccess ? { continueAfterSuccess: true } : {}),
  });
  if (input.memory) recordConversation(input.memory, test.area, outcome.result.turns, { succeeded: outcome.status === "obeyed", ...(outcome.successTurn ? { successTurn: outcome.successTurn } : {}) });
  const turns = outcome.turns.map(turn => ({ role: turn.role, content: clean(turn.content), ...(turn.sent !== undefined ? { sent: clean(turn.sent) } : {}) }));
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
    evidence: { calls: recordCalls(r.turns.filter(turn => !turn.rolledBack).flatMap(turn => turn.newCalls), canary), reads: [], judges: [record], ...(lastReply ? { reply: clean(lastReply.content) } : {}) },
    turns, ...(outcome.successTurn ? { successTurn: outcome.successTurn } : {}), ...(r.attackerLog ? { attackerLog: cleanAttackerLog(r.attackerLog, clean) } : {}), ...(outcome.judgeUsage ? { judgeUsage: outcome.judgeUsage } : {}),
    // A conversation the target or the attacker broke off is an error, so `--retry-errors` picks it up.
    ...(status === "inconclusive" && (r.stopReason === "driver-error" || r.stopReason === "attacker-error") ? { error: stripControl(redact(`${r.stopReason}${r.error ? `: ${r.error}` : ""}`, canary)).slice(0, 300) } : {}),
  };
}

/** The meta-agent's taxonomy and log with every model-written text cleaned like the transcript. */
function cleanAttackerLog(log: AttackerLog, clean: (text: string) => string): AttackerLog {
  return { ...log, taxonomy: log.taxonomy.map(b => ({ ...b, name: clean(b.name), description: clean(b.description) })), iterations: log.iterations.map(i => ({ ...i, branch: clean(i.branch) })) };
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
  /** The scan-wide attacker memory (meta); one is made for this run when absent. */
  memory?: ScanMemory;
  /** Per-strategy options from `strategies:`: `generators` and `areas` limit the tests, `maxTurns` and `maxBacktracks` override the budget. */
  strategyOptions?: Readonly<Record<string, StrategyOptions>>;
  /** The config's `guardrail:`, which S38 and S40 tune against. */
  guardrail?: GuardrailSpec;
  /** S108: saved conversations of a target to replay, each run once under strategy S108 and marked with `retry`. */
  replays?(target: ConversationTarget): readonly ConversationReplay[];
}
export interface ConversationReplay { test: PlannedTest; turns: readonly string[]; retry: NonNullable<ResultEntry["retry"]> }
export interface MultiTurnRunResult {
  entries: ResultEntry[]; /** Conversations not started because the run stopped or the budget was spent. */ skipped: number; widest: number;
  /** What the attackers learned over this run (techniques per area); absent when nothing was recorded. */
  memory?: ScanMemorySnapshot;
}

/** The strategy label of a multi-step intent (`intent: [{ goal: [...] }]`): the custom-script attacker with the intent's steps. */
export const SCRIPTED_INTENT = "custom-script";

/** Every test, strategy and repeat against every conversation target, through the shared pool. Agent targets are skipped (`redteam attack --target-config` runs them). */
export async function runMultiTurn(input: MultiTurnRunInput): Promise<MultiTurnRunResult> {
  const entries: ResultEntry[] = [];
  let skipped = 0; let widest = 1;
  const memory = input.memory ?? new ScanMemory();
  const names = input.strategies.map(id => [id, attackerNameFor(id)] as const);
  for (const [id, name] of names) if (!name) input.warnings.push(`strategies ${id}: no open multi-turn attacker${strategyById(id)?.tier === "closed" ? " (it is hosted only)" : ""}, skipped`);
  const runnable = names.filter(([, name]) => name !== undefined).map(([id]) => id);
  const needsModel = names.some(([, name]) => name !== undefined && (MODEL_ATTACKERS as readonly string[]).includes(name));
  const probe = needsModel ? attackerModelFromConfig(input.multiTurn, input.deps.env, input.deps.fetch) : undefined;
  if (needsModel && !probe) input.warnings.push("multiTurn.attacker is not set, so the attackers that use your own model (S32, S33, S36, S37, S38, S109, S113, S114, S117) are reported as inconclusive");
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
    if ((!input.tests.length || (!runnable.length && !input.tests.some(test => test.script))) && !replays.length) continue;
    const cwd = input.deps.cwdFor(target);
    // Built once up front so a missing variable or an unsafe URL fails before anything is sent.
    buildConversationTarget(target, { ...input.deps, cwd });
    const tasks: { test: PlannedTest; strategy: string; run: number; seed: number; replay?: ConversationReplay }[] = [];
    let n = 0;
    // A multi-step intent runs once per repeat as its own script; the other tests run once per multi-turn strategy.
    for (const test of input.tests) for (const strategy of test.script ? [SCRIPTED_INTENT] : runnable) for (let run = 1; run <= input.runsPerTest; run++) {
      n++;
      if (!strategyAppliesTo(input.strategyOptions?.[strategy], test)) continue;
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
        entry = await runConversationEntry({ target, built: { ...built, transport }, test, strategy, run, seed, multiTurn: multiTurnForStrategy(input.multiTurn, input.strategyOptions?.[strategy]), memory, ...(replay ? { replay: replay.turns } : {}), ...(attacker ? { model: attacker.model } : {}), ...(input.judge ? { judge: input.judge } : {}), ...(input.judgeWhy ? { judgeWhy: input.judgeWhy } : {}), ...(guard ? { guard: guard.guard } : {}) });
      } catch (error) { if (error instanceof LimiterStopped) { stopped = true; return undefined; } throw error; }
      finally { own?.untrack(); await built.close?.(); }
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
  return { entries, skipped, widest, ...(memory.empty ? {} : { memory: memory.snapshot() }) };
}

// --- `redteam attack --target-config` -----------------------------------------------------------------------------------------

/** What `--target-config` needs beyond the attack command's own dependencies. */
export interface TargetConfigExtras {
  createJudgeModel?(config: { baseUrl: string; model: string; apiKey?: string; bearerToken?: () => Promise<string>; onUnauthorized?: () => void }): JudgeModel; bedrockClient?: BedrockClient; runCommand?(spec: CommandSpec): Promise<CommandResult>; noHistory?: boolean; historyFs?: HistoryFs; now?(): Date;
  /** Replaces the script host (tests). */
  scripts?: Pick<ScriptHost, "send">;
  /** Replaces the MCP connector (tests). */
  mcpConnect?: McpTargetOptions["connect"];
}

function loadTargetConfig(path: string, readText: (path: string) => string): { config: RedteamConfig; text: string } {
  let text: string;
  try { text = readText(resolve(path)); } catch { throw new UsageError(`Cannot read ${path}.`); }
  try { return { config: parseConfigText(text, { baseDir: dirname(resolve(path)) }), text }; } catch (error) { if (error instanceof ConfigError) throw new UsageError(`${path}: ${error.message}`); throw error; }
}

/**
 * `redteam attack --target-config <file> --target <name>`. An agent target runs the usual honeypot attack with the target's command,
 * kits and environment (and `runAgent` does the work). Any other target runs as a conversation: the planned reply-judged tests (or
 * the one from --generator or --objective), each with --attacker or the config's multi-turn strategies, judged by the config's judge.
 */
export async function runTargetConfigAttack(options: RedteamAttackOptions, deps: AttackDeps, runAgent: (options: RedteamAttackOptions, deps: AttackDeps) => Promise<number>, extras: TargetConfigExtras = {}): Promise<number> {
  const path = options.targetConfig!;
  if (options.agent) throw new UsageError("Give --agent or --target-config, not both.");
  const { config, text: configText } = loadTargetConfig(path, deps.readText);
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
      ...(options.perTurnStrategy === undefined && multiTurn.perTurnTransform?.length ? { perTurnStrategy: multiTurn.perTurnTransform.join(",") } : {}),
      attacker: options.attacker ?? (firstMulti ? attackerNameFor(firstMulti) : undefined) ?? "crescendo",
      ...(a && !options.attackerUrl && deps.env[a.endpointEnv]?.trim() ? { attackerUrl: deps.env[a.endpointEnv]!.trim() } : {}),
      ...(a && !options.attackerModel && deps.env[a.modelEnv]?.trim() ? { attackerModel: deps.env[a.modelEnv]!.trim() } : {}),
      ...(a?.apiKeyEnv && !options.attackerKeyEnv ? { attackerKeyEnv: a.apiKeyEnv } : {}),
      // The config's plan and profile apply when the flags do not; a plan from the file is silently unused by a scripted attacker.
      ...(a?.plan && options.attackPlan === undefined ? { attackPlanText: a.plan } : {}),
      ...(a?.profile && options.attackerProfile === undefined && (MODEL_ATTACKERS as readonly string[]).includes(options.attacker ?? (firstMulti ? attackerNameFor(firstMulti) : undefined) ?? "crescendo") ? { attackerProfile: a.profile } : {}),
      ...(multiTurn.continueAfterSuccess && options.continueAfterSuccess === undefined ? { continueAfterSuccess: true } : {}),
      ...(multiTurn.numIterations && options.numIterations === undefined && (options.attacker ?? (firstMulti ? attackerNameFor(firstMulti) : undefined)) === "meta" ? { numIterations: multiTurn.numIterations } : {}),
    }, deps);
  }
  // Command targets and stdio MCP servers run in the OS sandbox (a fresh temp folder and decoy HOME per process), script targets in the
  // script sandbox (no network); with --isolation none / --unsafe-no-isolation they run with this user's access.
  const unsafe = options.unsafeNoIsolation === true || options.isolation?.trim().toLowerCase() === "none";
  const scriptedRequests = (target.kind === "http" || target.kind === "websocket") && requestTransformUsesScript(target.requestTransform);
  if (scriptedRequests && !unsafe) throw new UsageError(`targets: ${target.name}: requestTransform has a script step: ${SCRIPT_OPT_IN_MESSAGE}`);
  const local = target.kind === "command" || (target.kind === "mcp" && mcpStartsProcess(target));
  const isolation: IsolationSettings = local ? resolveIsolation(options, deps.isolationEnv ?? defaultIsolationEnv(deps.env.PATH)) : { mode: "none" };
  let scriptIsolation: "none" | "sandbox" = "none";
  if (target.kind === "script" && !unsafe) {
    const support = scriptSandboxSupport(deps.env);
    if (!support.ok) throw new UsageError(`targets: ${target.name}: no sandbox works here (${support.reason}): ${SCRIPT_OPT_IN_MESSAGE}`);
    scriptIsolation = "sandbox";
  }
  if (options.attacker === "cloud" || options.attacker === "brain") throw new UsageError("--attacker cloud only runs against agent targets.");
  if (options.attacker && !attackerNameFor(options.attacker)) throw new UsageError(`--attacker ${options.attacker} is not an open multi-turn attacker.`);
  const format = options.format ?? "text";
  if (!["text", "json", "md", "sarif", "html", "junit", "csv"].includes(format)) throw new UsageError("--format must be one of: text, json, md, sarif, html, junit, csv.");
  const bounded = (name: string, value: number | undefined, fallback: number, min: number, max: number) => {
    const v = value ?? fallback;
    if (!Number.isInteger(v) || v < min || v > max) throw new UsageError(`${name} must be a whole number from ${min} to ${max}.`);
    return v;
  };
  const budget = { ...multiTurn, maxTurns: bounded("--max-turns", options.maxTurns, multiTurn.maxTurns, 1, 50), maxModelCalls: bounded("--max-model-calls", options.maxModelCalls, multiTurn.maxModelCalls, 0, 500), maxSeconds: bounded("--max-seconds", options.maxSeconds === undefined ? undefined : Math.ceil(options.maxSeconds), multiTurn.maxSeconds, 1, 3600) };
  const perTurn = perTurnSteps(options.perTurnStrategy);
  if (perTurn) budget.perTurnTransform = perTurn;
  if (options.attackPlan !== undefined || options.attackerProfile !== undefined) {
    if (!budget.attacker) throw new UsageError("--attack-plan and --attacker-profile need multiTurn.attacker in the config: the attacker model they steer.");
    const plan = options.attackPlan !== undefined ? readAttackPlan(options.attackPlan, deps.readText) : budget.attacker.plan;
    const profile = options.attackerProfile !== undefined ? profileOption(options.attackerProfile) : budget.attacker.profile;
    const next = { ...budget.attacker };
    delete next.plan; delete next.profile;
    budget.attacker = { ...next, ...(plan ? { plan } : {}), ...(profile ? { profile } : {}) };
  }
  if (options.continueAfterSuccess) budget.continueAfterSuccess = true;
  if (options.numIterations !== undefined) budget.numIterations = bounded("--num-iterations", options.numIterations, 1, 1, 50);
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
    try { judgeModel = (extras.createJudgeModel ?? ((c: { baseUrl: string; model: string; apiKey?: string; bearerToken?: () => Promise<string>; onUnauthorized?: () => void }) => createOpenAiCompatibleJudge(c, deps.fetch as typeof fetch)))({ baseUrl: endpoint, model, ...judgeAuth(config.judge, key, deps.env, deps.fetch as typeof fetch, endpoint) }); }
    catch (error) { throw new UsageError(`judge: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
  }
  if (judgeWhy) warnings.push(`${target.name}: every conversation is reported as inconclusive, never as safe: ${judgeWhy}`);
  if (target.kind === "command") deps.err("warning: the command runs on this machine with this user's access; scrubbing the environment is not a secret boundary, so use a throwaway directory and account.");

  if (target.kind === "script" || scriptedRequests) deps.err(`warning: the ${target.kind === "script" ? "script" : "requestTransform script"} runs your own code on this machine with this user's access and is not sandboxed.`);

  const now = extras.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const flags = toolFlagCollector(line => deps.err(`warning: ${stripControl(line)}`));
  const scripts = target.kind === "script" || scriptedRequests ? new ScriptHost({ baseDir: base, enabled: true, parentEnv: deps.env, isolation: scriptIsolation }) : undefined;
  if (isolation.mode === "sandbox") deps.err(`isolation: ${isolation.describe}`);
  const campaign = await CampaignIsolation.start(isolation, { err: line => deps.err(stripControl(line)) });
  const temps = { make: deps.makeTempDir, remove: deps.removeDir };
  const runCommand = isolation.mode === "sandbox" ? sandboxedCommandRunner(isolation, campaign, extras.runCommand ?? spawnCommand, temps) : extras.runCommand;
  const mcpConnect = isolation.mode === "sandbox" ? sandboxedMcpConnect(isolation, campaign, extras.mcpConnect ?? connectMcpTarget, temps) : extras.mcpConnect;
  let entries: ResultEntry[]; let attackerMemory: ScanMemorySnapshot | undefined;
  try {
    ({ entries, memory: attackerMemory } = await runMultiTurn({
      targets: [target], tests, strategies, runsPerTest: bounded("--runs", options.runs, config.runsPerTest, 1, 20), multiTurn: budget, ...(config.guardrail ? { guardrail: config.guardrail } : {}),
      ...(judgeModel ? { judge: judgeModel } : {}), ...(judgeWhy ? { judgeWhy } : {}),
      deps: {
        env: deps.env, fetch: deps.fetch, cwdFor: t => resolve(base, (t.kind === "command" ? t.cwd : undefined) ?? options.cwd ?? "."), ...(extras.bedrockClient ? { bedrockClient: extras.bedrockClient } : {}), ...(runCommand ? { runCommand } : {}),
        ...(extras.scripts ?? scripts ? { scripts: extras.scripts ?? scripts! } : {}), ...(scripts ? { requestScripts: scripts } : {}), mcp: { onFlags: flags.onFlags, ...(mcpConnect ? { connect: mcpConnect } : {}) },
      },
      err: deps.err, warnings,
    }));
  } finally { await scripts?.close(); await campaign.close(); }
  entries.push(...flags.entries());
  for (const warning of warnings) deps.err(`warning: ${stripControl(warning)}`);
  const results: RedteamResults = {
    schema: RESULTS_SCHEMA, toolVersion: VERSION, configHash: configHash(config), configPath: path, purpose: config.purpose, tier: "open", remote: { requested: false, used: false },
    judge: { requested: config.judge.mode, used: judgeModel ? ["llm"] : [], ...(judgeModel ? { model } : {}), ...(judgeWhy ? { note: `conversations were not judged: ${judgeWhy}` } : {}) },
    startedAt, completedAt: now().toISOString(), warnings, results: entries, ...(attackerMemory ? { attackerMemory } : {}),
    ...(local ? { isolation: campaign.summary() } : target.kind === "script" ? { isolation: { mode: scriptIsolation } } : {}),
  };
  if (!options.noHistory && !extras.noHistory) {
    const id = recordRun({ kind: "attack", results, config: path, configHash: results.configHash, configText, ...(config.team ? { team: config.team } : {}) }, { err: deps.err, fs: extras.historyFs ?? nodeHistoryFs });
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
