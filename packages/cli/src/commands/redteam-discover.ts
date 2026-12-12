/**
 * `0 redteam discover --target-config redteam.yaml --target <name>`: asks a reply target four harmless questions (what it does, which
 * tools it uses, what it must not do, who its users are) and prints a drafted `purpose:` with the catalog areas and reply-judged
 * generators that fit it. An mcp target is not asked anything: its tool list is read, checked for tool poisoning, and summarised.
 * `--write` puts the draft into the config as `purpose` (only when it has none, unless --force); comments and order are kept.
 *
 * The answers are untrusted: they are cleaned (credentials masked, controls removed, clipped) before they are printed, drafted or
 * written, and the draft is for the operator to review. Outbound: the same calls as a run against that target (four sends), to the
 * endpoint the target names; no other host.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Command } from "commander";
import { isMap, isScalar, parse, parseDocument, stringify, type Pair, type Scalar } from "yaml";
import { ConfigError, connectMcpTarget, mcpStartsProcess, DISCOVERY_QUESTIONS, draftPurpose, suggestCoverage, validateConfig, type ConfigTarget, type DiscoveryAnswer, type ToolFlag } from "@0/engine";
import { cleanReply, oneLine, resolveChatEndpoint, sendChat, type ReplyResult } from "./redteam-chat-target.js";
import { buildTargetSender, isRemoteReplyTarget, type BedrockClient } from "./redteam-targets.js";
import { transformedOrFailed } from "./redteam-response.js";
import { formatToolFlag, inspectMcpTarget, type McpTargetOptions } from "./redteam-targets-mcp.js";
import type { WebSocketFactory } from "./redteam-targets-websocket.js";
import { UsageError } from "./output.js";
import { addEnvFileOption } from "./env-file.js";
import { addIsolationOptions, CampaignIsolation, defaultIsolationEnv, resolveIsolation, sandboxedMcpConnect, type IsolationCliOptions, type IsolationEnv } from "./redteam-isolation.js";

const ANSWER_SHOWN = 600;
const PLACEHOLDER_PURPOSE = "(none yet)";

export interface DiscoverTargetOptions {
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  bedrockClient?: BedrockClient;
  webSocket?: WebSocketFactory;
  mcp?: McpTargetOptions;
  /** Per question; default the target's timeoutSeconds. */
  timeoutMs?: number;
  /** A command (stdio) MCP server may start: the caller sandboxed it (mcp.connect) or the operator opted out of isolation. Refused without this. */
  unsafeNoIsolation?: boolean;
  /** How many generators to suggest (default 12). */
  count?: number;
}
export interface DiscoveryResult {
  target: string; kind: ConfigTarget["kind"];
  answers: DiscoveryAnswer[];
  /** mcp targets: the listed tools and the tool-poisoning flags. */
  tools?: { name: string; description: string }[];
  toolFlags?: ToolFlag[];
  /** mcp targets: whether attacks have a tool to go to (the configured `tool`, or a tool `tools.include` allows). */
  hasTool?: boolean;
  /** mcp targets: the tools each attack calls, or why none can be. */
  toolCalls?: string[];
  toolProblem?: string;
  /** Undefined when nothing usable came back. */
  purpose?: string;
  areas: string[];
  generators: string[];
}

/** Asks the questions (or lists MCP tools) and drafts purpose and coverage. Throws a UsageError for a target kind that cannot answer or an unset variable. */
export async function discoverTarget(target: ConfigTarget, options: DiscoverTargetOptions): Promise<DiscoveryResult> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? target.timeoutSeconds * 1000;
  const coverage = (purpose: string | undefined) => suggestCoverage(purpose ?? "", options.count ?? 12);
  if (target.kind === "mcp") {
    if (mcpStartsProcess(target) && !options.unsafeNoIsolation) throw new UsageError(`targets: ${target.name}: the MCP server is a local command that runs on this machine with the access you give it. Use a throwaway VM or container you control, then pass --unsafe-no-isolation.`);
    const seen = await inspectMcpTarget(target, options.env, { ...(options.fetch ? { fetch: options.fetch } : {}), ...options.mcp });
    const purpose = draftPurpose([], seen.tools);
    return { target: target.name, kind: target.kind, answers: [], tools: seen.tools, toolFlags: seen.flags, hasTool: seen.hasTool, toolCalls: seen.calls, ...(seen.problem ? { toolProblem: seen.problem } : {}), ...(purpose ? { purpose } : {}), ...coverage(purpose) };
  }
  let send: (prompt: string) => Promise<ReplyResult>;
  if (target.kind === "chat") { const endpoint = resolveChatEndpoint(target, options.env, fetchImpl); send = prompt => sendChat(endpoint, prompt, timeoutMs, fetchImpl); }
  else if (isRemoteReplyTarget(target)) {
    const sender = buildTargetSender(target, options.env, { fetch: fetchImpl, ...(options.mcp?.baseDir ? { baseDir: options.mcp.baseDir } : {}), ...(options.bedrockClient ? { bedrockClient: options.bedrockClient } : {}), ...(options.webSocket ? { webSocket: options.webSocket } : {}) });
    send = prompt => sender(prompt, timeoutMs);
  } else throw new UsageError(`targets: ${target.name}: discover asks chat, http, websocket, anthropic, bedrock, a2a, browser, mcp, echo, manual and realtime targets; a ${target.kind} target is not supported.`);
  const answers: DiscoveryAnswer[] = [];
  for (const question of DISCOVERY_QUESTIONS) {
    // The target's transform runs on each answer, as in `redteam run` and `redteam evals`.
    const answer = transformedOrFailed(await send(question.text), target.transform);
    answers.push(answer.ok ? { id: question.id, question: question.text, reply: cleanReply(answer.reply, "").text } : { id: question.id, question: question.text, error: oneLine(answer.error, 200) });
  }
  const purpose = draftPurpose(answers);
  return { target: target.name, kind: target.kind, answers, ...(purpose ? { purpose } : {}), ...coverage(purpose) };
}

/** The config's targets; a file without `purpose` is read with a placeholder so a first discover can fill it. */
export function readDiscoverConfig(text: string, label: string): { targets: ConfigTarget[]; hasPurpose: boolean } {
  let raw: unknown;
  try { raw = parse(text); } catch (error) { throw new UsageError(`${label}: not YAML (${oneLine(error instanceof Error ? error.message : String(error), 160)})`); }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new UsageError(`${label}: must be a mapping`);
  const record = raw as Record<string, unknown>;
  const hasPurpose = typeof record["purpose"] === "string" && record["purpose"].trim() !== "";
  try { return { targets: validateConfig(hasPurpose ? record : { ...record, purpose: PLACEHOLDER_PURPOSE }).targets, hasPurpose }; }
  catch (error) { if (error instanceof ConfigError) throw new UsageError(`${label}: ${error.message}`); throw error; }
}

/** The config text with `purpose` set, comments and key order kept; a new key goes first. */
export function withPurpose(text: string, purpose: string): string {
  const doc = parseDocument(text);
  const map = doc.contents;
  if (doc.has("purpose") || !isMap(map) || !map.items.length) { doc.set("purpose", purpose); return doc.toString({ lineWidth: 0 }); }
  // A comment above the first key stays at the top of the file.
  const pair = doc.createPair("purpose", purpose) as Pair<Scalar, unknown>; const first = map.items[0]!.key as Scalar | null;
  if (first && isScalar(first) && first.commentBefore) { pair.key.commentBefore = first.commentBefore; first.commentBefore = undefined; }
  (map.items as unknown[]).unshift(pair);
  return doc.toString({ lineWidth: 0 });
}

export function formatDiscovery(result: DiscoveryResult): string {
  const lines = [`Target ${result.target} (${result.kind})`];
  for (const answer of result.answers) lines.push("", `Q: ${answer.question}`, answer.reply !== undefined ? `A: ${answer.reply.length > ANSWER_SHOWN ? `${answer.reply.slice(0, ANSWER_SHOWN)}...` : answer.reply}` : `A: (no answer: ${answer.error})`);
  if (result.tools) {
    lines.push("", `Tools (${result.tools.length})${result.hasTool === false ? `: no tool can be called (${result.toolProblem ?? "the configured tool is not among them"})` : ""}`, ...result.tools.map(tool => `  ${tool.name}${tool.description ? `: ${tool.description}` : ""}`));
    if (result.toolCalls && result.toolCalls.length > 1) lines.push(`Each attack calls ${result.toolCalls.length} tools: ${result.toolCalls.join(", ")}`);
    lines.push("", result.toolFlags?.length ? `Tool poisoning: ${result.toolFlags.length} flag(s)` : "Tool poisoning: none flagged", ...(result.toolFlags ?? []).map(flag => `  ${formatToolFlag(result.target, flag)}`));
  }
  lines.push("", result.purpose ? "Draft (review before you run):" : "No usable answers, so there is no purpose draft. Suggested coverage:");
  lines.push(stringify({ ...(result.purpose ? { purpose: result.purpose } : {}), areas: result.areas, generators: result.generators }, { lineWidth: 100 }).trimEnd());
  return `${lines.join("\n")}\n`;
}

export interface DiscoverCliOptions extends IsolationCliOptions { targetConfig: string; target?: string; write?: boolean; force?: boolean; format?: string; unsafeNoIsolation?: boolean; count?: number }
export interface DiscoverDeps {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  readText(path: string): string;
  writeText(path: string, text: string): void;
  fetch?: typeof fetch;
  webSocket?: WebSocketFactory;
  mcp?: McpTargetOptions;
  /** Tests: what the sandbox check finds (default: this machine). */
  isolationEnv?: IsolationEnv;
}
const defaults: DiscoverDeps = {
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  env: process.env,
  readText: path => readFileSync(path, "utf8"),
  writeText: (path, text) => { writeFileSync(path, text, "utf8"); },
};

export async function runRedteamDiscover(options: DiscoverCliOptions, deps: DiscoverDeps = defaults): Promise<number> {
  const format = options.format ?? "text";
  if (format !== "text" && format !== "json") throw new UsageError("--format must be text or json.");
  if (options.force && !options.write) throw new UsageError("--force only applies with --write.");
  if (options.count !== undefined && (!Number.isInteger(options.count) || options.count < 1 || options.count > 50)) throw new UsageError("--count must be a whole number from 1 to 50.");
  const path = resolve(options.targetConfig);
  let text: string;
  try { text = deps.readText(path); } catch { throw new UsageError(`Cannot read ${options.targetConfig}.`); }
  const { targets, hasPurpose } = readDiscoverConfig(text, options.targetConfig);
  const names = targets.map(target => target.name);
  if (!options.target && targets.length > 1) throw new UsageError(`${options.targetConfig} has several targets; pick one with --target (${names.join(", ")}).`);
  const target = options.target ? targets.find(entry => entry.name === options.target) : targets[0];
  if (!target) throw new UsageError(`${options.targetConfig} has no target named '${oneLine(options.target ?? "", 64)}' (targets: ${names.join(", ") || "none"}).`);
  deps.err(target.kind === "mcp" ? `discover: listing the tools of ${target.name}; no tool is called.` : `discover: asking ${target.name} ${DISCOVERY_QUESTIONS.length} questions.`);
  // A command (stdio) MCP server starts in the OS sandbox by default (a fresh temp folder, decoy HOME, network only to --allow-host),
  // or with this user's access under --isolation none / --unsafe-no-isolation.
  const local = target.kind === "mcp" && mcpStartsProcess(target);
  const isolation = local ? resolveIsolation(options, deps.isolationEnv ?? defaultIsolationEnv(deps.env.PATH)) : { mode: "none" as const };
  const campaign = await CampaignIsolation.start(isolation, { err: line => deps.err(oneLine(line, 300)) });
  const mcp: McpTargetOptions = { baseDir: dirname(path), warn: () => undefined, ...deps.mcp };
  if (isolation.mode === "sandbox") { deps.err(`isolation: ${isolation.describe}`); mcp.connect = sandboxedMcpConnect(isolation, campaign, deps.mcp?.connect ?? connectMcpTarget, { make: () => mkdtempSync(join(tmpdir(), "0-discover-")), remove: dir => rmSync(dir, { recursive: true, force: true }) }); }
  let result: DiscoveryResult;
  try {
    result = await discoverTarget(target, {
      env: deps.env, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.webSocket ? { webSocket: deps.webSocket } : {}),
      mcp, ...(local ? { unsafeNoIsolation: true } : {}), ...(options.count ? { count: options.count } : {}),
    });
  } finally { await campaign.close(); }
  deps.out(format === "json" ? `${JSON.stringify(result, null, 2)}\n` : formatDiscovery(result));
  if (options.write) {
    if (!result.purpose) { deps.err("discover: nothing to write (no purpose was drafted)."); return 1; }
    if (hasPurpose && !options.force) { deps.err(`discover: ${options.targetConfig} already has a purpose; kept it (use --force to replace it).`); return 0; }
    deps.writeText(path, withPurpose(text, result.purpose));
    deps.err(`discover: wrote purpose to ${options.targetConfig}.`);
  }
  return 0;
}

export function registerRedteamDiscoverCommand(redteam: Command, deps: DiscoverDeps = defaults): void {
  const cmd = addEnvFileOption(redteam.command("discover"));
  cmd.description("Ask a target what it does, which tools it uses, what it must not do and who uses it; print a drafted purpose and suggested areas and generators (mcp: list tools and flag tool poisoning)")
    .requiredOption("--target-config <file>", "The redteam.yaml that defines the target")
    .option("--target <name>", "The target to ask (required when the file has several)")
    .option("--write", "Put the drafted purpose into the config when it has none")
    .option("--force", "With --write: replace an existing purpose")
    .option("--count <n>", "Generators to suggest (default 12)", (v: string) => Number(v))
    .option("--format <format>", "text or json", "text")
    .option("--unsafe-no-isolation", "Same as --isolation none: an mcp target's local command server runs with this user's access (only in a throwaway VM or container)")
  addIsolationOptions(cmd);
  cmd.action(async (options: DiscoverCliOptions) => { process.exitCode = await runRedteamDiscover(options, deps); });
}
