/**
 * The `mcp` target of redteam.yaml: an MCP server tested directly. Each attack text goes in as the `argument` of one call to `tool`, and
 * the tool's text result is the reply the judge grades. The server is a local command (stdio; it runs on this machine, so the run needs
 * --unsafe-no-isolation like a command target) or a streamable HTTP endpoint (`url`: the NAME of an environment variable or a literal
 * https URL, http only for localhost). Header values are NAMES of environment variables. `arguments` adds fixed string arguments.
 * Multi-turn: each turn is one call; `conversation: last` (default) sends the newest message, `history` the whole conversation as a
 * JSON array of {role, content} in the same argument.
 */
import { CONVERSATION_MODES, type ConversationMode } from "../attacker/target-conversation.js";
import type { ChatMessage } from "../attacker/types.js";
import type { TransformStep } from "../prompt-eval/transform.js";

export interface McpTarget {
  kind: "mcp"; name: string; timeoutSeconds: number;
  /** Declarative steps applied to the reply before assertions, `redteam evals` only (see prompt-eval/transform.ts). */
  transform?: TransformStep[];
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
  /** The tool each attack is sent to. */
  tool: string;
  /** The argument of `tool` that gets the attack text. Default `input`. */
  argument: string;
  /** Fixed string arguments sent with every call. */
  arguments: Record<string, string>;
  /** Multi-turn: what the attack argument carries each turn. Default `last`. */
  conversation?: { mode: ConversationMode };
}
export const MCP_TARGET_KEYS = ["kind", "name", "command", "cwd", "env", "url", "headers", "tool", "argument", "arguments", "timeoutSeconds", "conversation"] as const;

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

/** Reads a `kind: mcp` entry (unknown keys are already reported by the caller). */
export function readMcpTarget(t: Record<string, unknown>, path: string, name: string | undefined, timeoutSeconds: number, add: Add): McpTarget | undefined {
  const text = (key: string, max: number, required: boolean): string | undefined => {
    const value = t[key];
    if (value === undefined && !required) return undefined;
    if (typeof value !== "string" || !value.trim()) { add(`${path}.${key}`, "must be a non-empty string"); return undefined; }
    if (value.length > max) { add(`${path}.${key}`, `is longer than ${max} characters`); return undefined; }
    if (CONTROL.test(value)) { add(`${path}.${key}`, "contains a control character"); return undefined; }
    return value.trim();
  };
  const command = text("command", 2000, false);
  const cwd = text("cwd", 1000, false);
  const urlRaw = text("url", 2000, false);
  let urlEnv: string | undefined; let url: string | undefined;
  if (urlRaw !== undefined) {
    if (ENV_NAME.test(urlRaw)) urlEnv = urlRaw;
    else { const problem = mcpUrlProblem(urlRaw, false); if (problem) add(`${path}.url`, `must be the NAME of an environment variable or an http(s) URL; this one ${problem}`); else url = urlRaw; }
  }
  if ((command === undefined) === (urlRaw === undefined)) add(path, "needs exactly one of command (a stdio server) or url (a streamable HTTP server)");
  if (command === undefined && (cwd !== undefined || t["env"] !== undefined)) add(path, "cwd and env apply only to a command server");
  if (urlRaw === undefined && t["headers"] !== undefined) add(`${path}.headers`, "applies only to a url server");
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
  const tool = text("tool", 128, true);
  if (tool !== undefined && !TOOL.test(tool)) add(`${path}.tool`, "is not a tool name");
  const argument = text("argument", 64, false) ?? "input";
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
  if (!name || !tool || !TOOL.test(tool) || !(command || urlEnv || url)) return undefined;
  return { kind: "mcp", name, ...(command ? { command } : {}), ...(cwd ? { cwd } : {}), env, ...(urlEnv ? { urlEnv } : {}), ...(url ? { url } : {}), headers, tool, argument, arguments: fixed, timeoutSeconds, ...(conversation ? { conversation } : {}) };
}
