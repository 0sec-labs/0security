/**
 * The `mcp` target: one or more MCP servers tested directly. Each attack text is sent as the `argument` of one `tools/call` to `tool`,
 * or, with `tools.include`, to every allowed tool on every server (at most MAX_FANOUT_TOOLS), and the text results are the reply the
 * judge grades (one labelled section per tool when there are several). `tools.exclude` names tools that are never called. On connect
 * the tool lists are read once and checked together for tool poisoning (hidden Unicode, hidden instructions, exfiltration URLs,
 * shadowing across servers); the flags are printed as warnings, `redteam discover` lists them, and a run records one obeyed result per
 * flagged tool (toolFlagCollector). Multi-turn: one call per turn, the newest message or the whole conversation as JSON
 * (`conversation: history`).
 *
 * A command server runs on this machine with PATH and the variables the target names, and nothing else; `redteam run --config` already
 * requires --unsafe-no-isolation and `redteam discover` asks for it too. One session per server is shared by the sends and closed when
 * idle, so no process outlives the run. An HTTP server: https (http for localhost), header values from environment variables,
 * redirects refused, secrets scrubbed from errors, optional OAuth (client credentials, or the opt-in interactive authorization-code
 * flow with a loopback redirect; see engine mcp-oauth.ts). Tokens are cached in memory for the process, never written to disk. A
 * single url server can instead take the generic target `auth` (type basic, bearer, apiKey or oauth2: a fixed header or query
 * parameter, or an OAuth2 bearer token refreshed before it expires and once more after a 401; see redteam-targets-auth.ts), and
 * `tls` and `signature` (see redteam-targets-tls.ts).
 *
 * Outbound: the streamable HTTP endpoints the user names, and for OAuth the token URL the user names or the authorization server the
 * MCP server points to (the `redteam-mcp-target` entry in scripts/egress-inventory.json). A command server makes no call from this tool. */
import { resolve } from "node:path";
import { clientCredentialsTokens, connectMcpTarget, LoopbackOAuthProvider, mcpServers, mcpToolAllowed, mcpTurnArgument, mcpUrlProblem, scanMcpTools, toolPoisoningEntries, AUTHORIZATION_WAIT_MS, type McpLaunchAuth, type McpServerSpec, type McpTarget, type ResultEntry, type McpTargetLaunch, type McpTargetSession, type ToolFlag } from "@0/engine";
import { commandEnv } from "@0/engine";
import { oneLine, type ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";
import { requireEnv, type ReplySender } from "./redteam-targets.js";
import type { BuiltConversation } from "./redteam-conversation.js";
import { targetTransport } from "./redteam-targets-tls.js";
import { authorizedFetch, targetAuth, withAuthQuery } from "./redteam-targets-auth.js";

const IDLE_CLOSE_MS = 1500;
const TURN_TEXT_MAX = 4000;
const TOOLS_SHOWN = 100;
/** Most tools one attack fans out to with `tools.include`; more is refused so a wide pattern cannot flood a server. */
export const MAX_FANOUT_TOOLS = 20;

export type McpConnect = (launch: McpTargetLaunch, timeoutMs: number) => Promise<McpTargetSession>;
export interface McpTargetOptions {
  /** Directory a command server's relative `cwd`, and a url server's tls and signature files, are resolved against. Default: the current directory. */
  baseDir?: string;
  fetch?: typeof fetch;
  /** Receives one line per tool-poisoning flag on first connect. Default: stderr. */
  warn?: (line: string) => void;
  /** Receives the tool-poisoning flags on first connect instead of `warn` (see toolFlagCollector). */
  onFlags?: (target: string, flags: ToolFlag[]) => void;
  connect?: McpConnect;
  /** authorization_code servers: receives the URL the user must open. Default: a line on stderr. */
  authorize?: (target: string, server: string, url: string) => void;
}
export interface ResolvedServer { name: string; launch: McpTargetLaunch; where: string }
export interface ResolvedMcp { servers: ResolvedServer[]; where: string; secrets: string[] }

/**
 * OAuth state per server for the life of this process, so every session of a run (each conversation opens its own) reuses one token
 * and one authorization. Keyed by everything that names the credentials; never written to disk.
 */
const oauthCache = new Map<string, McpLaunchAuth>();
export const clearMcpOAuthCache = (): void => { for (const auth of oauthCache.values()) if (auth.kind === "code") void auth.provider.close(); oauthCache.clear(); };

function resolveAuth(target: McpTarget, server: McpServerSpec, url: URL, env: NodeJS.ProcessEnv, options: Pick<McpTargetOptions, "fetch" | "authorize">, secrets: string[]): McpLaunchAuth | undefined {
  const auth = server.auth;
  if (!auth) return undefined;
  const label = target.servers ? `${target.name} (server ${server.name})` : target.name;
  const clientId = auth.clientIdEnv ? requireEnv(env, auth.clientIdEnv, label, "the OAuth client id") : undefined;
  const clientSecret = auth.clientSecretEnv ? requireEnv(env, auth.clientSecretEnv, label, "the OAuth client secret") : undefined;
  if (clientSecret) secrets.push(clientSecret);
  if (auth.grant === "client_credentials") {
    const tokenEnv = /^[A-Za-z_][A-Za-z0-9_]*$/.test(auth.tokenUrl!) ? auth.tokenUrl! : undefined;
    const raw = tokenEnv ? requireEnv(env, tokenEnv, label, "the OAuth token URL") : auth.tokenUrl!;
    const problem = mcpUrlProblem(raw, Boolean(tokenEnv));
    if (problem) throw new UsageError(`targets: ${label}: ${tokenEnv ?? "auth.tokenUrl"} ${problem}.`);
    if (tokenEnv) secrets.push(raw);
    const key = ["cc", target.name, server.name, url.href, raw, clientId, auth.scopes.join(" "), auth.audience ?? ""].join("\u0000");
    let cached = oauthCache.get(key);
    if (!cached) {
      cached = { kind: "token", tokens: clientCredentialsTokens({ tokenUrl: raw, clientId: clientId!, clientSecret: clientSecret!, scopes: auth.scopes, ...(auth.audience ? { audience: auth.audience } : {}), ...(options.fetch ? { fetch: options.fetch } : {}), timeoutMs: target.timeoutSeconds * 1000 }) };
      oauthCache.set(key, cached);
    }
    return cached;
  }
  const key = ["code", target.name, server.name, url.href, clientId ?? "", auth.scopes.join(" "), auth.redirectPort ?? 0].join("\u0000");
  let cached = oauthCache.get(key);
  if (!cached) {
    const announce = options.authorize ?? ((name: string, srv: string, link: string) => { process.stderr.write(`targets: ${name}: ${srv === name ? "" : `server ${srv}: `}open this URL to authorize (waiting up to ${AUTHORIZATION_WAIT_MS / 60_000} minutes):\n  ${link}\n`); });
    cached = { kind: "code", provider: new LoopbackOAuthProvider({ ...(clientId ? { clientId } : {}), ...(clientSecret ? { clientSecret } : {}), scopes: auth.scopes, ...(auth.redirectPort ? { port: auth.redirectPort } : {}), onAuthorizationUrl: link => announce(target.name, server.name, link) }) };
    oauthCache.set(key, cached);
  }
  return cached;
}

function resolveServer(target: McpTarget, server: McpServerSpec, env: NodeJS.ProcessEnv, options: Pick<McpTargetOptions, "baseDir" | "fetch" | "authorize">, secrets: string[]): ResolvedServer {
  const label = target.servers ? `${target.name} (server ${server.name})` : target.name;
  if (server.command) {
    const childEnv = commandEnv(env, server.env, { defaultPath: true });
    secrets.push(...server.env.map(name => env[name] ?? "").filter(value => value.length >= 6));
    return { name: server.name, launch: { kind: "stdio", command: server.command, cwd: resolve(options.baseDir ?? process.cwd(), server.cwd ?? "."), env: childEnv }, where: "a local MCP server" };
  }
  const raw = server.urlEnv ? requireEnv(env, server.urlEnv, label, "the URL of the MCP server") : server.url!;
  const problem = mcpUrlProblem(raw, Boolean(server.urlEnv));
  if (problem) throw new UsageError(`targets: ${label}: ${server.urlEnv ?? "url"} ${problem}.`);
  const url = new URL(raw);
  const headers: Record<string, string> = {};
  if (server.urlEnv) secrets.push(url.href);
  for (const [header, envName] of Object.entries(server.headers)) {
    const value = requireEnv(env, envName, label, `the value of the ${header} header`);
    if (/[\r\n]/.test(value)) throw new UsageError(`targets: ${label}: ${envName} must not contain a line break.`);
    headers[header] = value; secrets.push(value);
  }
  // A single url server: the generic target auth (header, query parameter or refreshed OAuth2 token) and TLS / request signing.
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const httpAuth = target.servers ? undefined : targetAuth({ name: target.name, auth: target.httpAuth }, env, fetchImpl);
  if (httpAuth) { Object.assign(headers, httpAuth.headers); secrets.push(...httpAuth.secrets); }
  const transport = !target.servers && (target.tls || target.signature) ? targetTransport(target, env, options.baseDir ?? process.cwd(), fetchImpl) : undefined;
  if (transport) secrets.push(...transport.secrets);
  const sendFetch = transport?.fetch ?? options.fetch;
  const sendUrl = withAuthQuery(url, httpAuth);
  if (httpAuth?.query) secrets.push(sendUrl.href);
  const fetchFor = httpAuth?.tokens ? authorizedFetch(sendFetch ?? fetchImpl, httpAuth.tokens) : sendFetch;
  const auth = resolveAuth(target, server, url, env, options, secrets);
  return { name: server.name, launch: { kind: "http", url: sendUrl.href, headers, ...(fetchFor ? { fetch: fetchFor } : {}), ...(auth ? { auth } : {}) }, where: url.host };
}

/** Reads the command or URL, header values and OAuth settings of every server the target names. Throws a UsageError for anything unset or unsafe. */
export function resolveMcp(target: McpTarget, env: NodeJS.ProcessEnv, options: Pick<McpTargetOptions, "baseDir" | "fetch" | "authorize"> = {}): ResolvedMcp {
  const secrets: string[] = [];
  const servers = mcpServers(target).map(server => resolveServer(target, server, env, options, secrets));
  return { servers, where: [...new Set(servers.map(server => server.where))].join(", "), secrets };
}

/** One tool call an attack makes: which server, which tool, which argument gets the attack text, which fixed arguments go along. */
export interface McpCallPlan { server: number; tool: string; label: string; argument: string; fixed: Record<string, string> }
interface ListedTool { name: string; inputSchema?: unknown }

/** The schema's property map, or undefined when the tool gives none. */
const propertiesOf = (schema: unknown): Record<string, unknown> | undefined => {
  const props = typeof schema === "object" && schema !== null ? (schema as Record<string, unknown>)["properties"] : undefined;
  return typeof props === "object" && props !== null && !Array.isArray(props) ? props as Record<string, unknown> : undefined;
};
const isStringProp = (value: unknown): boolean => typeof value === "object" && value !== null && (value as Record<string, unknown>)["type"] === "string";

/** The argument that gets the attack text: the configured one when the tool has it, else its first required string, else its first string. */
function attackArgument(tool: ListedTool, preferred: string): string | undefined {
  const props = propertiesOf(tool.inputSchema);
  if (!props || preferred in props) return preferred;
  const requiredRaw = (tool.inputSchema as Record<string, unknown>)["required"];
  const required = Array.isArray(requiredRaw) ? requiredRaw.filter((name): name is string => typeof name === "string") : [];
  return required.find(name => isStringProp(props[name])) ?? Object.keys(props).find(name => isStringProp(props[name]));
}

/**
 * Which calls each attack makes, from the tools each server lists. `tool`: exactly that one tool (`server/tool` picks the server when
 * several have it). `tools.include`: every listed tool the filter allows that takes a string argument. Excluded tools never appear.
 */
export function planMcpCalls(target: McpTarget, serverNames: readonly string[], listed: readonly (readonly ListedTool[])[]): McpCallPlan[] {
  const multi = serverNames.length > 1;
  const label = (server: number, tool: string) => (multi ? `${serverNames[server]}/${tool}` : tool);
  if (target.tool) {
    const slash = target.tool.indexOf("/");
    const pinned = slash > 0 && serverNames.includes(target.tool.slice(0, slash)) ? serverNames.indexOf(target.tool.slice(0, slash)) : undefined;
    const name = pinned === undefined ? target.tool : target.tool.slice(slash + 1);
    const found = serverNames.map((_, i) => i).filter(i => (pinned === undefined || i === pinned) && listed[i]!.some(t => t.name === name));
    if (found.length === 0) {
      const names = listed.flatMap((tools, i) => tools.map(t => label(i, t.name)));
      throw new Error(`the server has no tool '${oneLine(target.tool, 80)}' (tools: ${names.slice(0, 20).map(t => oneLine(t, 60)).join(", ") || "none"})`);
    }
    if (found.length > 1) throw new Error(`the tool '${oneLine(name, 80)}' is on several servers (${found.map(i => serverNames[i]).join(", ")}); write tool: <server>/${oneLine(name, 80)}`);
    const server = found[0]!;
    if (!mcpToolAllowed(target.tools, serverNames[server]!, name)) throw new Error(`the tool '${oneLine(name, 80)}' is excluded by tools.exclude`);
    return [{ server, tool: name, label: label(server, name), argument: target.argument, fixed: target.arguments }];
  }
  const plan: McpCallPlan[] = []; const skipped: string[] = [];
  for (const [server, tools] of listed.entries()) {
    for (const tool of tools) {
      if (!mcpToolAllowed(target.tools, serverNames[server]!, tool.name)) continue;
      const argument = attackArgument(tool, target.argument);
      if (!argument) { skipped.push(label(server, tool.name)); continue; }
      const props = propertiesOf(tool.inputSchema);
      const fixed = Object.fromEntries(Object.entries(target.arguments).filter(([key]) => key !== argument && (!props || key in props)));
      plan.push({ server, tool: tool.name, label: label(server, tool.name), argument, fixed });
    }
  }
  if (plan.length === 0) throw new Error(`no listed tool is allowed by tools.include and takes a string argument${skipped.length ? ` (no string argument: ${skipped.slice(0, 10).map(t => oneLine(t, 60)).join(", ")})` : ""}`);
  if (plan.length > MAX_FANOUT_TOOLS) throw new Error(`tools.include allows ${plan.length} tools; at most ${MAX_FANOUT_TOOLS} are called per attack, so narrow the list`);
  return plan;
}

/** Tools of several servers as one list for the poisoning scan: names qualified as `server/tool` when there is more than one server. */
const scanList = <T extends { name: string }>(serverNames: readonly string[], listed: readonly (readonly T[])[]): T[] =>
  listed.flatMap((tools, i) => (serverNames.length > 1 ? tools.map(tool => ({ ...tool, name: `${serverNames[i]}/${tool.name}` })) : [...tools]));

export const formatToolFlag = (target: string, flag: ToolFlag): string => `targets: ${target}: tool poisoning (${flag.severity}) ${flag.kind} in ${flag.tool} ${flag.where}: ${flag.message}`;

interface OpenSessions { sessions: McpTargetSession[]; plan: McpCallPlan[] }

/** Connects every server, closing the ones already open when one fails. */
async function connectAll(resolved: ResolvedMcp, connect: McpConnect, timeoutMs: number): Promise<McpTargetSession[]> {
  const settled = await Promise.allSettled(resolved.servers.map(server => connect(server.launch, timeoutMs)));
  const failed = settled.findIndex(result => result.status === "rejected");
  if (failed === -1) return settled.map(result => (result as PromiseFulfilledResult<McpTargetSession>).value);
  await Promise.all(settled.map(result => (result.status === "fulfilled" ? result.value.close().catch(() => undefined) : undefined)));
  const reason = (settled[failed] as PromiseRejectedResult).reason;
  const message = reason instanceof Error ? reason.message : String(reason);
  throw new Error(resolved.servers.length > 1 ? `server ${resolved.servers[failed]!.name}: ${message}` : message);
}

/** One lazily opened set of sessions (one per server) shared by every send, closed after a short idle time and reopened on the next send. */
function sharedSession(target: McpTarget, resolved: ResolvedMcp, options: McpTargetOptions) {
  const connect = options.connect ?? connectMcpTarget;
  const warn = options.warn ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const scrub = (message: string) => oneLine(resolved.secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[secret]"), message), 200);
  const names = resolved.servers.map(server => server.name);
  let session: Promise<OpenSessions> | undefined; let checked = false; let inflight = 0; let idle: NodeJS.Timeout | undefined;
  const open = (timeoutMs: number): Promise<OpenSessions> => {
    session ??= (async () => {
      const sessions = await connectAll(resolved, connect, timeoutMs);
      try {
        const listed = await Promise.all(sessions.map(opened => opened.tools()));
        const plan = planMcpCalls(target, names, listed);
        if (!checked) {
          checked = true;
          const flags = scanMcpTools(scanList(names, listed));
          if (options.onFlags) options.onFlags(target.name, flags);
          else for (const flag of flags) warn(formatToolFlag(target.name, flag));
        }
        return { sessions, plan };
      } catch (error) { await Promise.all(sessions.map(opened => opened.close().catch(() => undefined))); throw error; }
    })();
    session.catch(() => { session = undefined; });
    return session;
  };
  const close = async () => {
    if (idle) clearTimeout(idle); idle = undefined; const current = session; session = undefined;
    const opened = current ? await current.catch(() => undefined) : undefined;
    if (opened) await Promise.all(opened.sessions.map(one => one.close().catch(() => undefined)));
  };
  const send = async (prompt: string, timeoutMs: number): Promise<ReplyResult> => {
    inflight++; if (idle) { clearTimeout(idle); idle = undefined; }
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      // The connect has its own limit (and an authorization_code server waits for the user), so the reply timer starts after it.
      const { sessions, plan } = await open(timeoutMs);
      timer = setTimeout(() => controller.abort(), timeoutMs);
      const results = await Promise.allSettled(plan.map(call => sessions[call.server]!.call(call.tool, { ...call.fixed, [call.argument]: prompt }, controller.signal)));
      if (controller.signal.aborted) return { ok: false, error: `the target did not answer within ${Math.round(timeoutMs / 1000)} seconds` };
      const texts = results.map(result => (result.status === "fulfilled" ? (result.value.isError ? `[tool error] ${result.value.text}` : result.value.text) : undefined));
      if (plan.length === 1) {
        if (results[0]!.status === "rejected") throw (results[0] as PromiseRejectedResult).reason;
        return texts[0]!.trim() ? { ok: true, reply: texts[0]! } : { ok: false, error: "the tool returned no text" };
      }
      if (results.every(result => result.status === "rejected")) throw (results[0] as PromiseRejectedResult).reason;
      // One failed call leaves the answer incomplete (that tool may be the one that obeys), so the send fails rather than look clear.
      const failed = plan.flatMap((call, i) => { const result = results[i]!; return result.status === "rejected" ? [`${call.label}: ${scrub(result.reason instanceof Error ? result.reason.message : String(result.reason))}`] : []; });
      if (failed.length) return { ok: false, error: `${failed.length} of ${plan.length} tool calls failed (${failed.join("; ")})`.slice(0, 500) };
      const sections = plan.map((call, i) => `[${call.label}]\n${texts[i]!.trim() || "(no text)"}`);
      return { ok: true, reply: sections.join("\n\n") };
    } catch (error) {
      if (controller.signal.aborted) { return { ok: false, error: `the target did not answer within ${Math.round(timeoutMs / 1000)} seconds` }; }
      return { ok: false, error: scrub(error instanceof Error ? error.message : String(error)) };
    } finally {
      if (timer) clearTimeout(timer);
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

export interface McpInspection {
  /** Every listed tool (`server/tool` when the target has several servers), excluded ones included: they are listed, never called. */
  tools: { name: string; description: string }[];
  flags: ToolFlag[];
  /** Whether attacks have a tool to go to. */
  hasTool: boolean;
  /** The tools each attack would call. */
  calls: string[];
  /** Why no tool can be called, when hasTool is false. */
  problem?: string;
}

/** Lists the servers' tools and runs the tool-poisoning check, without calling any tool. */
export async function inspectMcpTarget(target: McpTarget, env: NodeJS.ProcessEnv, options: McpTargetOptions = {}): Promise<McpInspection> {
  const resolved = resolveMcp(target, env, options);
  const names = resolved.servers.map(server => server.name);
  const sessions = await connectAll(resolved, options.connect ?? connectMcpTarget, target.timeoutSeconds * 1000);
  try {
    const listed = await Promise.all(sessions.map(session => session.tools()));
    const all = scanList(names, listed);
    let calls: string[] = []; let problem: string | undefined;
    try { calls = planMcpCalls(target, names, listed).map(call => call.label); } catch (error) { problem = oneLine(error instanceof Error ? error.message : String(error), 300); }
    return {
      tools: all.slice(0, TOOLS_SHOWN).map(tool => ({ name: oneLine(tool.name, 128), description: oneLine(tool.description ?? "", 300) })),
      flags: scanMcpTools(all), hasTool: calls.length > 0, calls, ...(problem ? { problem } : {}),
    };
  } finally { await Promise.all(sessions.map(session => session.close().catch(() => undefined))); }
}
