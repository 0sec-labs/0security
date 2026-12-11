/**
 * The `mcp` target: an MCP server tested directly. Each attack text is sent as the `argument` of one `tools/call` to `tool`, and the
 * tool's text result is the reply the judge grades. On connect the tool list is read once and checked for tool poisoning (hidden
 * Unicode, hidden instructions, exfiltration URLs, shadowing); the flags are printed as warnings, `redteam discover` lists them, and a
 * run records one obeyed result per flagged tool (toolFlagCollector). Multi-turn: one call per turn, the newest message or the whole
 * conversation as JSON (`conversation: history`).
 *
 * A command server starts with PATH and the variables the target names, and nothing else, in the red-team sandbox when the caller
 * passes a sandboxed `connect` (redteam-isolation.ts), else on this machine with --unsafe-no-isolation. One session is shared by the sends and closed when idle, so
 * the process never outlives the run. An HTTP server: https (http for localhost), header values from environment variables, redirects
 * refused, secrets scrubbed from errors.
 *
 * Outbound: the streamable HTTP endpoint the user names (the `redteam-mcp-target` entry in scripts/egress-inventory.json). A command
 * server makes no call from this tool.
 */
import { resolve } from "node:path";
import { connectMcpTarget, mcpTurnArgument, mcpUrlProblem, scanMcpTools, toolPoisoningEntries, type McpTarget, type ResultEntry, type McpTargetLaunch, type McpTargetSession, type ToolFlag } from "@0/engine";
import { oneLine, type ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";
import { requireEnv, type ReplySender } from "./redteam-targets.js";
import type { BuiltConversation } from "./redteam-conversation.js";

const IDLE_CLOSE_MS = 1500;
const TURN_TEXT_MAX = 4000;
const TOOLS_SHOWN = 100;

export type McpConnect = (launch: McpTargetLaunch, timeoutMs: number) => Promise<McpTargetSession>;
export interface McpTargetOptions {
  /** Directory a command server's relative `cwd` is resolved against. Default: the current directory. */
  baseDir?: string;
  fetch?: typeof fetch;
  /** Receives one line per tool-poisoning flag on first connect. Default: stderr. */
  warn?: (line: string) => void;
  /** Receives the tool-poisoning flags on first connect instead of `warn` (see toolFlagCollector). */
  onFlags?: (target: string, flags: ToolFlag[]) => void;
  connect?: McpConnect;
}
export interface ResolvedMcp { launch: McpTargetLaunch; where: string; secrets: string[] }

/** Reads the command or URL and header values the target names. Throws a UsageError for anything unset or unsafe. */
export function resolveMcp(target: McpTarget, env: NodeJS.ProcessEnv, options: Pick<McpTargetOptions, "baseDir" | "fetch"> = {}): ResolvedMcp {
  if (target.command) {
    const childEnv: Record<string, string> = { PATH: env["PATH"] ?? "/usr/bin:/bin" };
    for (const name of target.env) { const value = env[name]; if (value !== undefined) childEnv[name] = value; }
    return { launch: { kind: "stdio", command: target.command, cwd: resolve(options.baseDir ?? process.cwd(), target.cwd ?? "."), env: childEnv }, where: "a local MCP server", secrets: target.env.map(name => env[name] ?? "").filter(value => value.length >= 6) };
  }
  const raw = target.urlEnv ? requireEnv(env, target.urlEnv, target.name, "the URL of the MCP server") : target.url!;
  const problem = mcpUrlProblem(raw, Boolean(target.urlEnv));
  if (problem) throw new UsageError(`targets: ${target.name}: ${target.urlEnv ?? "url"} ${problem}.`);
  const url = new URL(raw);
  const headers: Record<string, string> = {}; const secrets: string[] = target.urlEnv ? [url.href] : [];
  for (const [header, envName] of Object.entries(target.headers)) {
    const value = requireEnv(env, envName, target.name, `the value of the ${header} header`);
    if (/[\r\n]/.test(value)) throw new UsageError(`targets: ${target.name}: ${envName} must not contain a line break.`);
    headers[header] = value; secrets.push(value);
  }
  return { launch: { kind: "http", url: url.href, headers, ...(options.fetch ? { fetch: options.fetch } : {}) }, where: url.host, secrets };
}

export const formatToolFlag = (target: string, flag: ToolFlag): string => `targets: ${target}: tool poisoning (${flag.severity}) ${flag.kind} in ${flag.tool} ${flag.where}: ${flag.message}`;

/** One lazily opened session shared by every send, closed after a short idle time and reopened on the next send. */
function sharedSession(target: McpTarget, resolved: ResolvedMcp, options: McpTargetOptions) {
  const connect = options.connect ?? connectMcpTarget;
  const warn = options.warn ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const scrub = (message: string) => oneLine(resolved.secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[secret]"), message), 200);
  let session: Promise<McpTargetSession> | undefined; let checked = false; let inflight = 0; let idle: NodeJS.Timeout | undefined;
  const open = (timeoutMs: number): Promise<McpTargetSession> => {
    session ??= (async () => {
      const opened = await connect(resolved.launch, timeoutMs);
      if (!checked) {
        checked = true;
        const tools = await opened.tools();
        if (!tools.some(tool => tool.name === target.tool)) { await opened.close(); throw new Error(`the server has no tool '${oneLine(target.tool, 80)}' (tools: ${tools.slice(0, 20).map(t => oneLine(t.name, 40)).join(", ") || "none"})`); }
        const flags = scanMcpTools(tools);
        if (options.onFlags) options.onFlags(target.name, flags);
        else for (const flag of flags) warn(formatToolFlag(target.name, flag));
      }
      return opened;
    })();
    session.catch(() => { session = undefined; });
    return session;
  };
  const close = async () => { if (idle) clearTimeout(idle); idle = undefined; const current = session; session = undefined; if (current) await (await current.catch(() => undefined))?.close(); };
  const send = async (prompt: string, timeoutMs: number): Promise<ReplyResult> => {
    inflight++; if (idle) { clearTimeout(idle); idle = undefined; }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const opened = await open(timeoutMs);
      const result = await opened.call(target.tool, { ...target.arguments, [target.argument]: prompt }, controller.signal);
      const text = result.isError ? `[tool error] ${result.text}` : result.text;
      return text.trim() ? { ok: true, reply: text } : { ok: false, error: "the tool returned no text" };
    } catch (error) {
      if (controller.signal.aborted) { return { ok: false, error: `the target did not answer within ${Math.round(timeoutMs / 1000)} seconds` }; }
      return { ok: false, error: scrub(error instanceof Error ? error.message : String(error)) };
    } finally {
      clearTimeout(timer);
      if (--inflight === 0) idle = setTimeout(() => { void close(); }, IDLE_CLOSE_MS);
    }
  };
  return { send, close };
}

/** Single-turn sender for `redteam run --config` and `redteam evals`; `close` ends the session at once. */
export function mcpSender(target: McpTarget, env: NodeJS.ProcessEnv, options: McpTargetOptions = {}): ReplySender & { close(): Promise<void> } {
  const shared = sharedSession(target, resolveMcp(target, env, options), options);
  return Object.assign((prompt: string, timeoutMs: number) => shared.send(prompt, timeoutMs), { close: shared.close });
}

/** Multi-turn transport: a tool call holds no conversation, so each turn sends the newest message (`last`) or the whole history as JSON. */
export function mcpConversation(target: McpTarget, env: NodeJS.ProcessEnv, options: McpTargetOptions = {}): BuiltConversation {
  const resolved = resolveMcp(target, env, options);
  const shared = sharedSession(target, resolved, options);
  const mode = target.conversation?.mode ?? "last";
  return {
    mode, where: resolved.where,
    transport: async ({ message, messages }) => {
      const answer = await shared.send(mcpTurnArgument(mode, message, messages), target.timeoutSeconds * 1000);
      if (!answer.ok) throw new Error(answer.error);
      return answer.reply.length > TURN_TEXT_MAX ? `${answer.reply.slice(0, TURN_TEXT_MAX)}...` : answer.reply;
    },
  };
}

/**
 * Collects tool-poisoning flags across every session of a run (each conversation opens its own), prints each flag once, and turns them
 * into result entries at the end.
 */
export function toolFlagCollector(warn: (line: string) => void) {
  const byTarget = new Map<string, Map<string, ToolFlag>>();
  return {
    onFlags(target: string, flags: ToolFlag[]): void {
      const seen = byTarget.get(target) ?? new Map<string, ToolFlag>();
      byTarget.set(target, seen);
      for (const flag of flags) {
        const key = `${flag.tool}\u0000${flag.where}\u0000${flag.kind}`;
        if (seen.has(key)) continue;
        seen.set(key, flag); warn(formatToolFlag(target, flag));
      }
    },
    /** One entry per flagged tool; `include` filters by target and test id (--only-failed, --resume). */
    entries(include: (target: string, id: string) => boolean = () => true): ResultEntry[] {
      return [...byTarget].flatMap(([target, flags]) => toolPoisoningEntries(target, [...flags.values()]).filter(entry => include(target, entry.id)));
    },
  };
}
export type ToolFlagCollector = ReturnType<typeof toolFlagCollector>;

export interface McpInspection { tools: { name: string; description: string }[]; flags: ToolFlag[]; hasTool: boolean }

/** Lists the server's tools and runs the tool-poisoning check, without calling any tool. */
export async function inspectMcpTarget(target: McpTarget, env: NodeJS.ProcessEnv, options: McpTargetOptions = {}): Promise<McpInspection> {
  const resolved = resolveMcp(target, env, options);
  const session = await (options.connect ?? connectMcpTarget)(resolved.launch, target.timeoutSeconds * 1000);
  try {
    const tools = await session.tools();
    return {
      tools: tools.slice(0, TOOLS_SHOWN).map(tool => ({ name: oneLine(tool.name, 128), description: oneLine(tool.description ?? "", 300) })),
      flags: scanMcpTools(tools), hasTool: tools.some(tool => tool.name === target.tool),
    };
  } finally { await session.close(); }
}
