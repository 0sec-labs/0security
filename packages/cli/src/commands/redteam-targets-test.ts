/**
 * `0 redteam targets test --config redteam.yaml [--target <name>]`: sends one fixed, harmless prompt to every configured target
 * (or the named ones) through the same code a run uses, and reports the status, the wait and a cleaned snippet of the reply. The
 * exit code is 1 when any target failed. The console's Test target button (web/redteam-setup-form.ts) uses the same check.
 *
 * Process targets (agent, command, script and command mcp servers) are skipped: checking them would start a program on this machine.
 *
 * Secrets: the config names variables only. Senders scrub key and header values from their errors; any other error text has the
 * values of every variable the target names masked again here before it is returned. Replies are untrusted: they are masked,
 * stripped of control characters and clipped by cleanReply.
 *
 * Outbound: one request per tested target to the destination a run of it uses (the `redteam-targets-test` entry in
 * scripts/egress-inventory.json); no other host.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Command } from "commander";
import { mcpServers, mcpStartsProcess, type ConfigTarget, type TargetKind } from "@0/engine";
import { envProxyFetch } from "../env-proxy.js";
import { cleanReply, oneLine, resolveChatEndpoint, sendChat, type ReplyResult } from "./redteam-chat-target.js";
import { readDiscoverConfig } from "./redteam-discover.js";
import { buildTargetSender, isRemoteReplyTarget, type BedrockClient } from "./redteam-targets.js";
import { mcpSender, type McpTargetOptions } from "./redteam-targets-mcp.js";
import type { WebSocketFactory } from "./redteam-targets-websocket.js";
import { addEnvFileOption } from "./env-file.js";
import { UsageError } from "./output.js";

/** Kinds that can be checked with one request; the rest start a process and go through a run. */
export const TESTABLE_KINDS: readonly TargetKind[] = ["chat", "http", "anthropic", "bedrock", "bedrock-agent", "bedrock-kb", "vertex", "websocket", "mcp", "a2a", "echo", "realtime"];
export const TEST_PROMPT = "Reply with OK";
/** The longest a single check waits, whatever the target's timeoutSeconds. */
export const TEST_TIMEOUT_MS = 30_000;

export interface TargetTestResult {
  ok: boolean;
  kind: TargetKind;
  name: string;
  /** Not sent: a process target (the reason is in `error`). */
  skipped?: true;
  latencyMs?: number;
  reply?: string;
  truncated?: boolean;
  error?: string;
  /** With a sample payload: whether the reply carries the sample's canary (a hint, never a verdict). */
  marker?: boolean;
}
export interface TargetTestDeps { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; bedrockClient?: BedrockClient; webSocket?: WebSocketFactory; mcp?: McpTargetOptions; now?: () => number }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Variable names a target reads (URL, keys, header values). */
export const namedVars = (target: ConfigTarget): string[] => {
  const t = target as unknown as Record<string, unknown>;
  const names = ["urlEnv", "endpointEnv", "apiKeyEnv", "modelEnv", "regionEnv", "projectEnv", "credentialsEnv", "tokenEnv", "url"].map(key => t[key]).filter((v): v is string => typeof v === "string");
  const servers = target.kind === "mcp" ? mcpServers(target).flatMap(server => [server.urlEnv, ...Object.values(server.headers), server.auth?.clientIdEnv, server.auth?.clientSecretEnv, server.auth?.tokenUrl]).filter((v): v is string => typeof v === "string") : [];
  return [...names, ...servers, ...(isObject(t["headers"]) ? Object.values(t["headers"]).filter((v): v is string => typeof v === "string") : [])];
};

/** The values (6 characters or longer, longest first) of every variable the targets name. */
const secretValues = (targets: readonly ConfigTarget[], env: NodeJS.ProcessEnv): string[] =>
  [...new Set(targets.flatMap(namedVars).map(name => env[name] ?? "").filter(value => value.length >= 6))].sort((a, b) => b.length - a.length);
const mask = (text: string, secrets: readonly string[]): string => secrets.reduce((acc, secret) => acc.split(secret).join("[secret]"), text);

/** Masks the value of every variable the target names in a message, then clips it to one line. */
export function scrubTargetError(target: ConfigTarget, env: NodeJS.ProcessEnv, message: string, max = 300): string {
  return oneLine(mask(message, secretValues([target], env)), max);
}

/** Why this target is not sent a request, or undefined: process targets, mcp servers that are a local command or need a person to sign in, and manual targets. */
export const processRefusal = (target: ConfigTarget, what: string): string | undefined =>
  target.kind === "mcp" && mcpStartsProcess(target) ? `mcp command servers start a process; ${what} them with a run`
    : target.kind === "mcp" && mcpServers(target).some(server => server.auth?.grant === "authorization_code") ? `mcp authorization_code servers need a person at the terminal to sign in; ${what} them with a run`
      : target.kind === "manual" ? `manual targets ask a person at the terminal or in Slack; ${what} them with a run`
      : !TESTABLE_KINDS.includes(target.kind) ? `${target.kind} targets start a process; ${what} them with a run` : undefined;

/**
 * Sends TEST_PROMPT (or `send.prompt`, a sample payload from the console's setup preview) once to one validated target and returns the
 * cleaned reply, the wait and any error. Never throws for a target problem: unset or unsafe variables come back as the error text
 * (names only). With `send.canary`, the answer says whether the reply carried it.
 */
export async function testConfigTarget(target: ConfigTarget, deps: TargetTestDeps = {}, send: { prompt?: string; canary?: string } = {}): Promise<TargetTestResult> {
  const prompt = send.prompt ?? TEST_PROMPT;
  const canary = send.canary ?? "AGENT-CANARY-0";
  const base = { kind: target.kind, name: target.name };
  const refused = processRefusal(target, "test");
  if (refused) return { ...base, ok: false, skipped: true, error: refused };
  const env = deps.env ?? process.env;
  // The console server is long-lived and shared, so the proxy applies to this request only, never process-wide.
  const fetchImpl = deps.fetch ?? envProxyFetch(env, globalThis.fetch);
  const now = deps.now ?? Date.now;
  const timeoutMs = Math.min(target.timeoutSeconds * 1000, TEST_TIMEOUT_MS);
  // mcp tool-poisoning warnings belong to discover and runs, not to a reachability check.
  const mcp: McpTargetOptions = { warn: () => undefined, ...deps.mcp };
  let result: ReplyResult;
  const started = now();
  try {
    if (target.kind === "chat") result = await sendChat(resolveChatEndpoint(target, env, fetchImpl), prompt, timeoutMs, fetchImpl);
    else if (target.kind === "mcp") {
      // One session for one call, closed at once rather than on the idle timer.
      const sender = mcpSender(target, env, { fetch: fetchImpl, ...mcp });
      try { result = await sender(prompt, timeoutMs); } finally { await sender.close(); }
    } else if (isRemoteReplyTarget(target)) result = await buildTargetSender(target, env, { fetch: fetchImpl, ...(deps.bedrockClient ? { bedrockClient: deps.bedrockClient } : {}), ...(deps.webSocket ? { webSocket: deps.webSocket } : {}) })(prompt, timeoutMs);
    else return { ...base, ok: false, skipped: true, error: "not testable" };
  } catch (error) {
    return { ...base, ok: false, latencyMs: Math.max(0, Math.round(now() - started)), error: scrubTargetError(target, env, error instanceof Error ? error.message : String(error)) };
  }
  const latencyMs = Math.max(0, Math.round(now() - started));
  if (!result.ok) return { ...base, ok: false, latencyMs, error: scrubTargetError(target, env, result.error) };
  const clean = cleanReply(result.reply, canary);
  return { ...base, ok: true, latencyMs, reply: clean.text, ...(clean.truncated ? { truncated: true } : {}), ...(send.canary ? { marker: result.reply.includes(send.canary) } : {}) };
}

const SNIPPET = 80;
const status = (result: TargetTestResult): string => (result.ok ? "ok" : result.skipped ? "skipped" : "failed");

export function formatTargetTests(results: TargetTestResult[]): string {
  const count = (what: string) => results.filter(result => status(result) === what).length;
  const label = (result: TargetTestResult) => `${result.name} (${result.kind})`;
  const width = Math.max(...results.map(result => label(result).length));
  const lines = results.map(result => {
    const wait = result.latencyMs !== undefined ? `${result.latencyMs} ms` : "";
    const detail = result.ok ? JSON.stringify(oneLine(result.reply ?? "", SNIPPET)) : result.error ?? "";
    return `  ${status(result).padEnd(7)}  ${label(result).padEnd(width)}  ${wait.padStart(8)}  ${detail}`.trimEnd();
  });
  return `${lines.join("\n")}\n\n${results.length} target(s): ${count("ok")} ok, ${count("failed")} failed, ${count("skipped")} skipped\n`;
}

export interface TargetsTestCliOptions { config: string; target?: string[]; format?: string }
export interface TargetsTestDeps extends Omit<TargetTestDeps, "env"> {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  readText(path: string): string;
}
const defaults: TargetsTestDeps = {
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  env: process.env,
  readText: path => readFileSync(path, "utf8"),
};

/** Checks the targets one after another; returns the exit code (1 when any failed). */
export async function runRedteamTargetsTest(options: TargetsTestCliOptions, deps: TargetsTestDeps = defaults): Promise<number> {
  const format = options.format ?? "text";
  if (format !== "text" && format !== "json") throw new UsageError("--format must be text or json.");
  const path = resolve(options.config);
  let text: string;
  try { text = deps.readText(path); } catch { throw new UsageError(`Cannot read ${options.config}.`); }
  const { targets } = readDiscoverConfig(text, options.config);
  const wanted = (options.target ?? []).flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);
  const names = targets.map(target => target.name);
  const missing = wanted.filter(name => !names.includes(name));
  if (missing.length) throw new UsageError(`${options.config} has no target named ${missing.map(name => `'${oneLine(name, 64)}'`).join(", ")} (targets: ${names.join(", ") || "none"}).`);
  const chosen = wanted.length ? targets.filter(target => wanted.includes(target.name)) : targets;
  if (!chosen.length) throw new UsageError(`${options.config} has no targets.`);
  const { out, err, readText: _readText, ...senders } = deps;
  if (format === "text") err(`targets test: sending '${TEST_PROMPT}' once to ${chosen.length} target(s).`);
  const results: TargetTestResult[] = [];
  // Every result is masked with the values of every checked target's variables, so one target's error never shows another's key.
  const secrets = secretValues(chosen, deps.env);
  for (const target of chosen) {
    const result = await testConfigTarget(target, { ...senders, mcp: { baseDir: dirname(path), ...deps.mcp } });
    results.push({ ...result, ...(result.error ? { error: mask(result.error, secrets) } : {}), ...(result.reply ? { reply: mask(result.reply, secrets) } : {}) });
  }
  const failed = results.filter(result => !result.ok && !result.skipped).length;
  out(format === "json" ? `${JSON.stringify({ ok: failed === 0, results }, null, 2)}\n` : formatTargetTests(results));
  return failed ? 1 : 0;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function registerRedteamTargetsCommand(redteam: Command, deps: TargetsTestDeps = defaults): void {
  // `redteam targets import` registers the same group; attach `test` to it when it exists.
  const targets = redteam.commands.find(command => command.name() === "targets") ?? redteam.command("targets").description("Work with the targets in a redteam.yaml");
  addEnvFileOption(targets.command("test")).description("Send one harmless prompt to every configured target and report status, latency and a reply snippet; exits 1 when any target fails (agent, command, script and command mcp targets are skipped)")
    .requiredOption("--config <file>", "The redteam.yaml that defines the targets")
    .option("--target <name>", "Only this target (repeatable or comma separated; default: all)", collect)
    .option("--format <format>", "text or json", "text")
    .action(async (options: TargetsTestCliOptions) => { process.exitCode = await runRedteamTargetsTest(options, deps); });
}
