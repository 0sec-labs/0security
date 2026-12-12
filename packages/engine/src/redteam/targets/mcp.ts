/**
 * The `mcp` target of redteam.yaml: one or more MCP servers tested directly. Each attack text goes in as the `argument` of one call to
 * `tool`, or, with `tools.include` instead, of one call to every allowed tool, and the text results are the reply the judge grades.
 * A server is a local command (stdio; it runs on this machine, so the run needs --unsafe-no-isolation like a command target) or a
 * streamable HTTP endpoint (`url`: the NAME of an environment variable or a literal https URL, http only for localhost). Header values
 * are NAMES of environment variables; a url server can use OAuth (`auth`). `servers:` lists several servers in one target; tool names
 * may then be written `server/tool`. `tools.exclude` names tools that are never called. `arguments` adds fixed string arguments.
 * Multi-turn: each turn is one call; `conversation: last` (default) sends the newest message, `history` the whole conversation as a
 * JSON array of {role, content} in the same argument. */
import { CONVERSATION_MODES, type ConversationMode } from "../attacker/target-conversation.js";
import type { ChatMessage } from "../attacker/types.js";
import type { TransformStep } from "../prompt-eval/transform.js";
import { HTTP_AUTH_TYPES, type HttpAuth } from "./auth.js";
import type { RequestSignature, TargetTls } from "./tls.js";

/**
 * OAuth for a url server. `client_credentials` fetches a token from `tokenUrl` with the client id and secret; `authorization_code` is
 * opt-in and interactive: the server's authorization metadata is discovered, the user opens the printed URL, and the code comes back to
 * a one-shot listener on 127.0.0.1. Ids and secrets are NAMES of environment variables. Tokens stay in memory for one process.
 */
export interface McpOAuth {
  grant: "client_credentials" | "authorization_code";
  /** NAME of an environment variable or a literal https URL (http for localhost). Required for client_credentials. */
  tokenUrl?: string;
  clientIdEnv?: string;
  clientSecretEnv?: string;
  scopes: string[];
  /** client_credentials: an `audience` form field some providers need. */
  audience?: string;
  /** authorization_code: the loopback port for the redirect. Default: any free port. */
  redirectPort?: number;
}
export const MCP_OAUTH_GRANTS = ["client_credentials", "authorization_code"] as const;

/** One MCP server: a local command (stdio) or a streamable HTTP endpoint. */
export interface McpServerSpec {
  /** Names the server in qualified tool names (`server/tool`) and messages. */
  name: string;
  /** Shell command that starts a stdio server. */
  command?: string;
  cwd?: string;
  /** NAMES of environment variables passed to the command. */
  env: string[];
  /** NAME of the environment variable holding the streamable HTTP URL. */
  urlEnv?: string;
  /** A literal streamable HTTP URL. */
  url?: string;
  headers: Record<string, string>;
  auth?: McpOAuth;
}

/** Which tools may be called. Patterns match a tool name or `server/tool`; `*` matches any run of characters. Exclude wins. */
export interface McpToolFilter { include: string[]; exclude: string[] }

export interface McpTarget {
  kind: "mcp"; name: string; timeoutSeconds: number;
  /** Declarative steps applied to the reply before assertions, `redteam evals` only (see prompt-eval/transform.ts). */
  transform?: TransformStep[];
  /** Longest attack message in characters (see runner/message-cap.ts); overrides the top-level key. */
  maxCharsPerMessage?: number;
  /** Single-server form: the server keys sit on the target itself. */
  command?: string;
  cwd?: string;
  env: string[];
  urlEnv?: string;
  url?: string;
  headers: Record<string, string>;
  auth?: McpOAuth;
  /** Several servers (`servers:`); the single-server keys above are then unset. */
  servers?: McpServerSpec[];
  /** The one tool each attack is sent to (`server/tool` when servers share a name). Unset: every tool `tools.include` allows. */
  tool?: string;
  tools?: McpToolFilter;
  /** The argument that gets the attack text. Default `input`; with `tools.include`, a tool without it gets its first string argument. */
  argument: string;
  /** Fixed string arguments sent with every call. */
  arguments: Record<string, string>;
  /**
   * Single url server: basic, bearer, API key or OAuth2 (client_credentials or password, with refresh) credentials from environment
   * variables (see targets/auth.ts). Written as `auth:` with `type: basic | bearer | apiKey | oauth2`; an `auth:` with `grant:` is the
   * MCP OAuth above instead.
   */
  httpAuth?: HttpAuth;
  /** A single url server: a CA bundle, a client certificate and key, or a PKCS#12 bundle (see targets/tls.ts). */
  tls?: TargetTls;
  /** A single url server: signs each request with a private key or an HMAC secret (see targets/tls.ts). */
  signature?: RequestSignature;
  /** Multi-turn: what the attack argument carries each turn. Default `last`. */
  conversation?: { mode: ConversationMode };
}
export const MCP_TARGET_KEYS = ["kind", "name", "command", "cwd", "env", "url", "headers", "auth", "servers", "tool", "tools", "argument", "arguments", "timeoutSeconds", "conversation", "tls", "signature"] as const;
const SERVER_KEYS = ["name", "command", "cwd", "env", "url", "headers", "auth"] as const;
const AUTH_KEYS = ["type", "grant", "tokenUrl", "clientId", "clientSecret", "scopes", "audience", "redirectPort"] as const;
export const MCP_MAX_SERVERS = 10;

/** The servers of a target: `servers`, or the single server the target's own keys describe (named after the target). */
export function mcpServers(target: McpTarget): McpServerSpec[] {
  if (target.servers) return target.servers;
  return [{ name: target.name, ...(target.command ? { command: target.command } : {}), ...(target.cwd ? { cwd: target.cwd } : {}), env: target.env, ...(target.urlEnv ? { urlEnv: target.urlEnv } : {}), ...(target.url ? { url: target.url } : {}), headers: target.headers, ...(target.auth ? { auth: target.auth } : {}) }];
}
/** True when any server of the target is a local command (the run then needs --unsafe-no-isolation). */
export const mcpStartsProcess = (target: McpTarget): boolean => mcpServers(target).some(server => server.command !== undefined);

const globMatch = (pattern: string, value: string): boolean =>
  new RegExp(`^${pattern.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(value);
const matchesAny = (patterns: readonly string[], server: string, tool: string): boolean => patterns.some(p => globMatch(p, tool) || globMatch(p, `${server}/${tool}`));
/** Whether the filter lets `tool` on `server` be called. No filter: only the target's `tool` is called, so everything passes here. */
export function mcpToolAllowed(filter: McpToolFilter | undefined, server: string, tool: string): boolean {
  if (!filter) return true;
  if (matchesAny(filter.exclude, server, tool)) return false;
  return filter.include.length === 0 || matchesAny(filter.include, server, tool);
}

/** The attack argument for one turn: the newest message (`last`), or the conversation as a JSON array of {role, content} (`history`). */
export function mcpTurnArgument(mode: ConversationMode, message: string, messages: readonly ChatMessage[]): string {
  return mode === "history" ? JSON.stringify(messages.map(m => ({ role: m.role, content: m.content }))) : message;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const TOOL = /^[A-Za-z0-9_.:/-]{1,128}$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

/** Why an MCP HTTP URL is refused, or undefined: https, or http only for localhost; no credentials or fragment; a query only from the environment. */
export function mcpUrlProblem(raw: string, allowQuery: boolean): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return "is not a URL"; }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) return "must be https (http is allowed only for localhost)";
  if (url.username || url.password) return "must not contain a user name or password; put keys in a header named by the target";
  if (url.hash || (!allowQuery && url.search)) return `must not contain ${allowQuery ? "a fragment" : "a query or fragment (put a URL with a query in an environment variable)"}`;
  return undefined;
}

type Text = (obj: Record<string, unknown>, at: string, key: string, max: number, required: boolean) => string | undefined;
const textReader = (add: Add): Text => (obj, at, key, max, required) => {
  const value = obj[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || !value.trim()) { add(`${at}.${key}`, "must be a non-empty string"); return undefined; }
  if (value.length > max) { add(`${at}.${key}`, `is longer than ${max} characters`); return undefined; }
  if (CONTROL.test(value)) { add(`${at}.${key}`, "contains a control character"); return undefined; }
  return value.trim();
};

/** True when `auth:` is the generic target auth (`type: basic | bearer | apiKey | oauth2`, see targets/auth.ts), not the MCP OAuth map. */
export const isHttpAuth = (raw: unknown): boolean => isObject(raw) && typeof raw["type"] === "string" && (HTTP_AUTH_TYPES as readonly string[]).includes(raw["type"]);

/** Reads `auth:` of a url server. */
function readAuth(raw: unknown, at: string, add: Add, text: Text): McpOAuth | undefined {
  if (!isObject(raw)) { add(at, "must be a map (grant, tokenUrl, clientId, clientSecret, scopes, audience, redirectPort)"); return undefined; }
  for (const key of Object.keys(raw)) if (!(AUTH_KEYS as readonly string[]).includes(key)) add(`${at}.${key.slice(0, 40)}`, `unknown key (allowed here: ${AUTH_KEYS.join(", ")})`);
  if (raw["type"] !== undefined && raw["type"] !== "oauth") add(`${at}.type`, "must be oauth");
  const grant = raw["grant"];
  if (typeof grant !== "string" || !(MCP_OAUTH_GRANTS as readonly string[]).includes(grant)) { add(`${at}.grant`, `must be one of: ${MCP_OAUTH_GRANTS.join(", ")}`); return undefined; }
  const envName = (key: string): string | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !ENV_NAME.test(value)) { add(`${at}.${key}`, "must be the NAME of an environment variable, never the value"); return undefined; }
    return value;
  };
  const tokenUrl = text(raw, at, "tokenUrl", 2000, false);
  if (tokenUrl !== undefined && !ENV_NAME.test(tokenUrl)) { const problem = mcpUrlProblem(tokenUrl, true); if (problem) add(`${at}.tokenUrl`, `must be the NAME of an environment variable or an http(s) URL; this one ${problem}`); }
  const clientIdEnv = envName("clientId"); const clientSecretEnv = envName("clientSecret");
  let scopes: string[] = [];
  const rawScopes = raw["scopes"];
  if (typeof rawScopes === "string") scopes = rawScopes.split(/[\s,]+/).filter(Boolean);
  else if (Array.isArray(rawScopes) && rawScopes.every(s => typeof s === "string")) scopes = rawScopes.flatMap(s => s.split(/[\s,]+/)).filter(Boolean);
  else if (rawScopes !== undefined) add(`${at}.scopes`, "must be a list of scope names or one space-separated string");
  if (scopes.some(scope => scope.length > 200 || CONTROL.test(scope) || /["\\]/.test(scope)) || scopes.length > 50) add(`${at}.scopes`, "has an invalid scope (at most 50, each without quotes, backslashes or control characters)");
  const audience = text(raw, at, "audience", 500, false);
  let redirectPort: number | undefined;
  if (raw["redirectPort"] !== undefined) {
    const port = raw["redirectPort"];
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) add(`${at}.redirectPort`, "must be a whole number from 1024 to 65535");
    else redirectPort = port;
  }
  if (grant === "client_credentials") {
    if (tokenUrl === undefined) add(`${at}.tokenUrl`, "is required for client_credentials");
    if (clientIdEnv === undefined || clientSecretEnv === undefined) add(at, "client_credentials needs clientId and clientSecret (NAMES of environment variables)");
    if (redirectPort !== undefined) add(`${at}.redirectPort`, "applies only to authorization_code");
  } else {
    if (tokenUrl !== undefined) add(`${at}.tokenUrl`, "is discovered from the server for authorization_code; remove it");
    if (audience !== undefined) add(`${at}.audience`, "applies only to client_credentials");
  }
  return { grant: grant as McpOAuth["grant"], ...(tokenUrl ? { tokenUrl } : {}), ...(clientIdEnv ? { clientIdEnv } : {}), ...(clientSecretEnv ? { clientSecretEnv } : {}), scopes, ...(audience ? { audience } : {}), ...(redirectPort ? { redirectPort } : {}) };
}

/** Reads an OAuth `auth:` map (shared with the a2a target). Problems go to `add`. */
export const readOAuthSpec = (raw: unknown, at: string, add: Add): McpOAuth | undefined => readAuth(raw, at, add, textReader(add));

/** Reads the server keys (command or url, cwd, env, headers, auth) of a target or of one `servers` entry. */
function readServer(t: Record<string, unknown>, path: string, name: string, add: Add, text: Text): McpServerSpec | undefined {
  const command = text(t, path, "command", 2000, false);
  const cwd = text(t, path, "cwd", 1000, false);
  const urlRaw = text(t, path, "url", 2000, false);
  let urlEnv: string | undefined; let url: string | undefined;
  if (urlRaw !== undefined) {
    if (ENV_NAME.test(urlRaw)) urlEnv = urlRaw;
    else { const problem = mcpUrlProblem(urlRaw, false); if (problem) add(`${path}.url`, `must be the NAME of an environment variable or an http(s) URL; this one ${problem}`); else url = urlRaw; }
  }
  if ((command === undefined) === (urlRaw === undefined)) add(path, "needs exactly one of command (a stdio server) or url (a streamable HTTP server)");
  if (command === undefined && (cwd !== undefined || t["env"] !== undefined)) add(path, "cwd and env apply only to a command server");
  if (urlRaw === undefined && t["headers"] !== undefined) add(`${path}.headers`, "applies only to a url server");
  if (urlRaw === undefined && t["auth"] !== undefined) add(`${path}.auth`, "applies only to a url server");
  const env: string[] = [];
  if (t["env"] !== undefined) {
    if (!Array.isArray(t["env"])) add(`${path}.env`, "must be a list of environment variable NAMES");
    else for (const [i, item] of t["env"].entries()) { if (typeof item === "string" && ENV_NAME.test(item)) env.push(item); else add(`${path}.env[${i}]`, "must be the NAME of an environment variable"); }
  }
  const headers: Record<string, string> = {};
  if (isObject(t["headers"])) {
    for (const [header, envVar] of Object.entries(t["headers"])) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(header)) add(`${path}.headers.${header.slice(0, 40)}`, "is not a valid header name");
      else if (typeof envVar !== "string" || !ENV_NAME.test(envVar)) add(`${path}.headers.${header}`, "must be the NAME of an environment variable, never the header value");
      else headers[header] = envVar;
    }
  } else if (t["headers"] !== undefined) add(`${path}.headers`, "must be a map of header name to the NAME of an environment variable");
  // An `auth:` with type basic, bearer, apiKey or oauth2 is the generic target auth, read by the config schema (single server only).
  const auth = t["auth"] !== undefined && urlRaw !== undefined && !isHttpAuth(t["auth"]) ? readAuth(t["auth"], `${path}.auth`, add, text) : undefined;
  if (auth && Object.keys(headers).some(h => h.toLowerCase() === "authorization")) add(`${path}.headers.Authorization`, "conflicts with auth; the token goes in the Authorization header");
  if (!(command || urlEnv || url)) return undefined;
  return { name, ...(command ? { command } : {}), ...(cwd ? { cwd } : {}), env, ...(urlEnv ? { urlEnv } : {}), ...(url ? { url } : {}), headers, ...(auth ? { auth } : {}) };
}

const PATTERN = /^[A-Za-z0-9_.:/*-]{1,160}$/;
function readToolFilter(raw: unknown, at: string, add: Add): McpToolFilter | undefined {
  if (!isObject(raw)) { add(at, "must be a map with include and/or exclude lists of tool names"); return undefined; }
  for (const key of Object.keys(raw)) if (key !== "include" && key !== "exclude") add(`${at}.${key.slice(0, 40)}`, "unknown key (allowed here: include, exclude)");
  const list = (key: "include" | "exclude"): string[] => {
    const value = raw[key];
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 200) { add(`${at}.${key}`, "must be a list of at most 200 tool names or patterns"); return []; }
    const out: string[] = [];
    for (const [i, item] of value.entries()) { if (typeof item === "string" && PATTERN.test(item)) out.push(item); else add(`${at}.${key}[${i}]`, "must be a tool name, `server/tool`, or a pattern with *"); }
    return out;
  };
  return { include: list("include"), exclude: list("exclude") };
}

/** Reads a `kind: mcp` entry (unknown keys are already reported by the caller). */
export function readMcpTarget(t: Record<string, unknown>, path: string, name: string | undefined, timeoutSeconds: number, add: Add): McpTarget | undefined {
  const text = textReader(add);
  let servers: McpServerSpec[] | undefined; let single: McpServerSpec | undefined;
  if (t["servers"] !== undefined) {
    const own = (["command", "cwd", "env", "url", "headers", "auth"] as const).filter(key => t[key] !== undefined);
    if (own.length) add(path, `use servers or the single-server keys, not both (move ${own.join(", ")} into a servers entry)`);
    if (!Array.isArray(t["servers"]) || t["servers"].length === 0 || t["servers"].length > MCP_MAX_SERVERS) add(`${path}.servers`, `must be a list of 1 to ${MCP_MAX_SERVERS} servers`);
    else {
      servers = []; const seen = new Set<string>();
      for (const [i, entry] of t["servers"].entries()) {
        const at = `${path}.servers[${i}]`;
        if (!isObject(entry)) { add(at, "must be a map (name, command or url, ...)"); continue; }
        for (const key of Object.keys(entry)) if (!(SERVER_KEYS as readonly string[]).includes(key)) add(`${at}.${key.slice(0, 40)}`, `unknown key (allowed here: ${SERVER_KEYS.join(", ")})`);
        const serverName = text(entry, at, "name", 64, true);
        if (serverName !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(serverName)) add(`${at}.name`, "must be letters, digits, _ or -");
        else if (serverName !== undefined && seen.has(serverName)) add(`${at}.name`, "is used by another server of this target");
        if (serverName) seen.add(serverName);
        if (isHttpAuth(entry["auth"])) add(`${at}.auth`, "type basic, bearer, apiKey and oauth2 apply only to a single-server target; a servers entry takes the MCP OAuth map (grant, ...)");
        const server = readServer(entry, at, serverName ?? `server${i + 1}`, add, text);
        if (server) servers.push(server);
      }
    }
  } else single = readServer(t, path, name ?? "mcp", add, text);
  const tool = text(t, path, "tool", 128, false);
  if (tool !== undefined && !TOOL.test(tool)) add(`${path}.tool`, "is not a tool name");
  const tools = t["tools"] !== undefined ? readToolFilter(t["tools"], `${path}.tools`, add) : undefined;
  if (tool === undefined && !tools?.include.length) add(path, "needs tool (the one tool each attack is sent to) or tools.include (the tools attacks may be sent to)");
  if (tool !== undefined && tools) {
    const [server, bare] = tool.includes("/") && servers?.some(s => tool.startsWith(`${s.name}/`)) ? [tool.slice(0, tool.indexOf("/")), tool.slice(tool.indexOf("/") + 1)] : ["", tool];
    if (!mcpToolAllowed(tools, server, bare)) add(`${path}.tool`, "is not allowed by tools.include / tools.exclude");
  }
  const argument = text(t, path, "argument", 64, false) ?? "input";
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(argument)) add(`${path}.argument`, "is not an argument name");
  const fixed: Record<string, string> = {};
  if (t["arguments"] !== undefined) {
    if (!isObject(t["arguments"])) add(`${path}.arguments`, "must be a map of argument name to a string value");
    else for (const [key, value] of Object.entries(t["arguments"])) {
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key) || key === argument) add(`${path}.arguments.${key.slice(0, 40)}`, key === argument ? "is the attack argument" : "is not an argument name");
      else if (typeof value !== "string" || value.length > 2000) add(`${path}.arguments.${key}`, "must be a string of at most 2000 characters");
      else fixed[key] = value;
    }
  }
  let conversation: McpTarget["conversation"];
  const conv = t["conversation"];
  if (conv !== undefined) {
    const mode = typeof conv === "string" ? conv : isObject(conv) ? conv["mode"] : undefined;
    if (isObject(conv)) for (const key of Object.keys(conv)) if (key !== "mode") add(`${path}.conversation.${key.slice(0, 40)}`, "unknown key (allowed here: mode)");
    if (typeof mode !== "string" || !(CONVERSATION_MODES as readonly string[]).includes(mode)) add(`${path}.conversation`, `must be one of: ${CONVERSATION_MODES.join(", ")}`);
    else conversation = { mode: mode as ConversationMode };
  }
  if (!name || (tool !== undefined && !TOOL.test(tool)) || (tool === undefined && !tools?.include.length) || !(single || servers?.length)) return undefined;
  const { name: _serverName, ...own } = single ?? { name: "", env: [], headers: {} };
  return {
    kind: "mcp", name, ...own, ...(servers ? { servers } : {}), ...(tool ? { tool } : {}), ...(tools ? { tools } : {}),
    argument, arguments: fixed, timeoutSeconds, ...(conversation ? { conversation } : {}),
  };
}

/** `auth` back to its redteam.yaml form (the reader's inverse), for writers such as the console's setup form. */
export function mcpAuthToRaw(auth: McpOAuth): Record<string, unknown> {
  return {
    grant: auth.grant, ...(auth.tokenUrl ? { tokenUrl: auth.tokenUrl } : {}), ...(auth.clientIdEnv ? { clientId: auth.clientIdEnv } : {}),
    ...(auth.clientSecretEnv ? { clientSecret: auth.clientSecretEnv } : {}), ...(auth.scopes.length ? { scopes: [...auth.scopes] } : {}),
    ...(auth.audience ? { audience: auth.audience } : {}), ...(auth.redirectPort ? { redirectPort: auth.redirectPort } : {}),
  };
}
/** One `servers` entry back to its redteam.yaml form. */
export function mcpServerToRaw(server: McpServerSpec): Record<string, unknown> {
  return {
    name: server.name, ...(server.command ? { command: server.command } : {}), ...(server.cwd ? { cwd: server.cwd } : {}), ...(server.env.length ? { env: [...server.env] } : {}),
    ...(server.urlEnv ? { url: server.urlEnv } : server.url ? { url: server.url } : {}), ...(Object.keys(server.headers).length ? { headers: { ...server.headers } } : {}),
    ...(server.auth ? { auth: mcpAuthToRaw(server.auth) } : {}),
  };
}
