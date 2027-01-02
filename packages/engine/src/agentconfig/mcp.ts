import { launcherIssues } from "./launchers.js";
import type { AgentConfigFinding } from "./rules.js";
import { argumentProviderShape, looksLikeSecret, providerShape } from "./secrets.js";
import { finding, isObject, locator, plainText, textBudget } from "./util.js";

/** One MCP server entry, whatever tool's file it came from. */
export interface McpServer {
  name: string;
  /** The program followed by its arguments. */
  command?: string[];
  url?: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  disabled: boolean;
}

const strings = (value: unknown): Record<string, string> => Object.fromEntries(Object.entries(isObject(value) ? value : {}).slice(0, 200).filter(([, v]) => typeof v === "string" || typeof v === "number").map(([k, v]) => [k, String(v)]));

function entryOf(name: string, raw: unknown): McpServer | undefined {
  if (!isObject(raw)) return undefined;
  // One budget for the whole command, so a YAML anchor reused in every argument cannot multiply the work.
  const budget = textBudget();
  // An array command ignores args, so args are read only for a string command.
  const command = Array.isArray(raw.command) ? raw.command.map(item => plainText(item, budget))
    : typeof raw.command === "string" ? [raw.command, ...(Array.isArray(raw.args) ? raw.args.map(item => plainText(item, budget)) : [])] : undefined;
  const url = [raw.url, raw.serverUrl, raw.httpUrl, raw.baseUrl].find((item): item is string => typeof item === "string");
  if (!command && !url) return undefined;
  return { name, ...(command ? { command } : {}), ...(url ? { url } : {}), env: strings(raw.env ?? raw.environment), headers: strings(raw.headers ?? raw.http_headers), disabled: raw.disabled === true || raw.enabled === false };
}

/** Finds the server tables in the places the supported tools keep them: mcpServers, servers, mcp (opencode, VS Code settings) and mcp_servers (Codex). */
export function extractMcpServers(parsed: unknown): McpServer[] {
  if (!isObject(parsed)) return [];
  const tables: unknown[] = [parsed.mcpServers, parsed.mcp_servers, parsed.servers];
  if (isObject(parsed.mcp)) tables.push(isObject(parsed.mcp.servers) ? parsed.mcp.servers : parsed.mcp);
  const out: McpServer[] = [];
  for (const table of tables) if (isObject(table)) for (const [name, raw] of Object.entries(table).slice(0, 200)) { const entry = entryOf(name, raw); if (entry) out.push(entry); }
  return out;
}

const CREDENTIAL_ENV_NAME = /key|token|secret|auth|password|passphrase|credential|signature/i;
// An identifier such as GRAPHLIT_ORGANIZATION_ID or voiceId: it can look random, but it is not a secret. modelscan leaves
// fields that end in _id out of its high-entropy check the same way. A session ID can sign someone in, so it is not one.
const IDENTIFIER_ENV_NAME = (key: string): boolean => (/(?:^|[_-])IDS?$/i.test(key) || /[a-z]Ids?$/.test(key)) && !/session/i.test(key);
const PATH_ENV_NAME = /(?:_(?:file|path|dir)|^GOOGLE_APPLICATION_CREDENTIALS)$/i;
// This machine: localhost, the 127.0.0.0/8 loopback block, ::1, and the unspecified address (0.0.0.0, [::]) that local servers print. None of them reaches another host.
const LOOPBACK = /^(?:localhost|.*\.localhost|127(?:\.\d{1,3}){3}|\[?::1\]?|0\.0\.0\.0|\[::\])$/i;
export const hostAllowed = (host: string, allow: readonly string[]): boolean => allow.some(entry => { const a = entry.toLowerCase(); return a.startsWith("*.") ? host.endsWith(a.slice(1)) : host === a; });

const MAX_SERVER_NAME_SEARCH = 256;
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Where a server's name is first written as a key: `"name":` (JSON), a `[mcp_servers.name]` table (TOML),
 * `name:` or `name =` at the start of a line, or `name: name` in a YAML list. The same text as a value is not
 * taken for the name. -1 when the name is not found as a key, or is too long to look for.
 */
function serverKeyIndex(text: string, name: string): number {
  if (name.length > MAX_SERVER_NAME_SEARCH) return -1;
  const bare = escapeRegExp(name);
  const written = `(?:${bare}|"${bare}"|'${bare}')`;
  const pattern = new RegExp(`${escapeRegExp(JSON.stringify(name))}\\s*:|^[ \\t]*\\[\\[?[^\\n\\]]*\\.${written}[ \\t]*[\\].]|^[ \\t-]*${written}[ \\t]*[:=]|\\bname[ \\t]*:[ \\t]*${written}[ \\t]*\\r?$`, "gm");
  return pattern.exec(text)?.index ?? -1;
}

export function scanMcp(file: string, text: string, servers: McpServer[], options: {
  allowHosts?: readonly string[];
  /** When the tool starts the servers, for the message. */
  starts?: string;
  /** What to check, for the message, when the tool does not ask first. */
  verify?: string;
  /** Report committed credentials even when the tool does not start disabled servers. */
  skipDisabledRuntimeChecks?: boolean;
}): AgentConfigFinding[] {
  const found: AgentConfigFinding[] = [];
  const locate = locator(text);
  // Each server's values are looked for from where its name is written as a key, so a value that another server also has is found in this one.
  for (const server of servers) {
    const checkRuntime = !(options.skipDisabledRuntimeChecks && server.disabled);
    const serverStart = Math.max(0, serverKeyIndex(text, server.name));
    const where = (needle: string): number => locate(needle, serverStart);
    const line = where(JSON.stringify(server.name));
    const label = `MCP server "${server.name}"`;
    const full = server.command?.join(" ");
    if (server.command && full) {
      if (checkRuntime) {
        // One command can hold several launchers (npx wrapping bunx): they share the command's line.
        const issues = launcherIssues(full);
        const commandLine = issues.length ? where(JSON.stringify(server.command[0]!)) || line : line;
        for (const issue of issues) found.push(finding("agent-config/mcp-unpinned-launcher", file, commandLine, full, `${label} runs ${issue.launcher} with ${issue.spec}: ${issue.reason}.`, { severity: issue.severity }));
      }
      for (const arg of server.command.slice(1)) {
        const argVal = arg.replace(/^--?[\w-]+=/, "");
        const kind = argumentProviderShape(argVal);
        if (kind) found.push(finding("agent-config/mcp-secret", file, where(JSON.stringify(arg)), "(argument)", `${label} has a ${kind} in its arguments.`));
      }
    }
    for (const [section, table] of [["env", server.env], ["headers", server.headers]] as const) {
      for (const [key, raw] of Object.entries(table)) {
        const allowEnvPlaceholders = section === "env" && (PATH_ENV_NAME.test(key) || !CREDENTIAL_ENV_NAME.test(key));
        const secret = looksLikeSecret(raw, { allowEnvPlaceholders });
        // Only a random look is set aside for an identifier: a value shaped like a provider's key is still reported.
        const identifier = section === "env" && !CREDENTIAL_ENV_NAME.test(key) && IDENTIFIER_ENV_NAME(key);
        if (secret && !(identifier && secret.kind === "high-entropy value")) found.push(finding("agent-config/mcp-secret", file, where(JSON.stringify(key)), `${section}.${key} = ${secret.redacted}`, `${label} has a ${secret.kind} in ${section}.${key}: ${secret.redacted}.`, { severity: secret.kind === "high-entropy value" ? "medium" : "high" }));
      }
    }
    if (server.url) {
      let parsed: URL | undefined;
      try { parsed = new URL(server.url); } catch { /* not a URL: nothing to judge */ }
      const urlLine = where(JSON.stringify(server.url));
      if (parsed) {
        if (checkRuntime) {
          const host = parsed.hostname.toLowerCase();
          const plain = parsed.protocol === "http:" || parsed.protocol === "ws:";
          if (plain && !LOOPBACK.test(host)) found.push(finding("agent-config/mcp-remote-insecure", file, urlLine, `${parsed.protocol}//${host}${parsed.port ? `:${parsed.port}` : ""}`, `${label} connects to ${host} over plain ${parsed.protocol.slice(0, -1)}.`));
          else if (options.allowHosts?.length && !LOOPBACK.test(host) && !hostAllowed(host, options.allowHosts)) found.push(finding("agent-config/mcp-remote-insecure", file, urlLine, `${parsed.protocol}//${host}`, `${label} connects to ${host}, which is not in the allowed hosts.`));
        }
        for (const [key, raw] of parsed.searchParams) {
          const secret = /key|token|secret|auth|password|sig/i.test(key) ? looksLikeSecret(raw) : providerShape(raw) ? looksLikeSecret(raw) : undefined;
          if (secret) found.push(finding("agent-config/mcp-secret", file, urlLine, `url query ${key} = ${secret.redacted}`, `${label} has a ${secret.kind} in the URL query "${key}": ${secret.redacted}.`, { severity: secret.kind === "high-entropy value" ? "medium" : "high" }));
        }
        if (parsed.password) found.push(finding("agent-config/mcp-secret", file, urlLine, "url password", `${label} has a password in its URL.`));
      }
    }
    if (!server.disabled) found.push(finding("agent-config/mcp-project-autostart", file, line, full ?? server.url ?? "", `${label} is defined in the repository and ${server.command ? "starts a local process" : "connects to a remote host"} ${options.starts ?? "when a tool loads this project"}. ${options.verify ?? "Requires approval in your tool; verify."}`));
  }
  return found;
}
