import { parse as parseYaml } from "yaml";
import { extractMcpServers, scanMcp } from "./mcp.js";
import type { AgentConfigFinding } from "./rules.js";
import { scanSettings } from "./settings.js";
import { isObject } from "./util.js";

/**
 * Agent definitions written in Markdown, whose YAML front matter can define MCP servers and hooks:
 * Claude Code subagents in .claude/agents/ (https://code.claude.com/docs/en/sub-agents) and
 * Kiro agent profiles in .kiro/agents/ (https://kiro.dev/docs/custom-agents/configuration-reference) and
 * GitHub Copilot custom agents in .github/agents/ (https://docs.github.com/en/copilot/reference/custom-agents-configuration).
 */
export const AGENT_MARKDOWN = /(?:^|\/)\.(?:claude|kiro|github)\/agents\/.+\.md$/i;

/** The parsed front matter of a Markdown file and the text up to its closing fence, or undefined when it has none or it is not a YAML mapping. */
export function frontMatter(text: string): { fields: Record<string, unknown>; text: string } | undefined {
  const bom = text.startsWith("\uFEFF") ? 1 : 0;
  const head = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text.slice(bom));
  if (!head) return undefined;
  try {
    const parsed: unknown = parseYaml(head[1]!, { maxAliasCount: 100 });
    return isObject(parsed) ? { fields: parsed, text: text.slice(0, bom + head[0].length) } : undefined;
  } catch { return undefined; }
}

/** Whether Claude Code loads the file as a subagent: it needs a valid name and a description (https://code.claude.com/docs/en/sub-agents#supported-frontmatter-fields). */
const claudeLoads = (fields: Record<string, unknown>): boolean =>
  typeof fields.name === "string" && fields.name.length > 0 && fields.name.length <= 256 && !fields.name.startsWith("-") && !fields.name.includes(":")
  && typeof fields.description === "string" && fields.description.trim().length > 0;

/** Which tool's agents folder the file is in: the last .claude/agents, .kiro/agents or .github/agents in its path, so a parent folder named .github or .claude does not decide it. */
const agentsFolder = (kindPath: string): string | undefined => [...kindPath.toLowerCase().matchAll(/(?:^|\/)\.(claude|kiro|github)\/agents(?=\/)/g)].pop()?.[1];

/** Whether GitHub Copilot loads the file as a custom agent: it needs a description (https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference#custom-agent-frontmatter-fields). */
const copilotLoads = (fields: Record<string, unknown>): boolean => typeof fields.description === "string" && fields.description.trim().length > 0;

/** MCP servers and hooks in the front matter of a Markdown agent definition, checked like the same fields in a JSON file. */
export function scanAgentMarkdown(file: string, text: string, kindPath: string, allowHosts?: readonly string[], onTraversalLimit?: () => void): AgentConfigFinding[] {
  const head = frontMatter(text);
  if (!head) return [];
  const { fields } = head;
  const folder = agentsFolder(kindPath);
  const scan = (table: Record<string, unknown>, starts: string, verify?: string): AgentConfigFinding[] =>
    // Only the front matter is searched for locations, so the prompt below it never moves a finding.
    scanMcp(file, head.text, extractMcpServers({ mcpServers: table }), { ...(allowHosts ? { allowHosts } : {}), starts, ...(verify ? { verify } : {}) });
  const findings: AgentConfigFinding[] = [];
  // Copilot CLI reads mcp-servers from .github/agents and .claude/agents; Copilot in the cloud reads .github/agents.
  if ((folder === "github" || folder === "claude") && copilotLoads(fields)) {
    const table = servers(fields["mcp-servers"], false);
    const cliPermissions = "In Copilot CLI, tool calls follow the session's permissions.";
    if (folder === "github") {
      findings.push(...scan(table, "when Copilot runs this agent", `Copilot in the cloud calls its tools without asking first. ${cliPermissions} Check the server and its tools list.`));
    } else {
      findings.push(...scan(table, "when Copilot CLI runs this agent", `${cliPermissions} Check the server and its tools list.`));
    }
  }
  if (folder === "github" || (folder === "claude" && !claudeLoads(fields))) return findings;
  const settingsObj: Record<string, unknown> = {};
  const settingsKeys = folder === "kiro"
    ? ["hooks", "permissions", "tools", "excludedTools"]
    : ["hooks"];
  for (const key of settingsKeys) {
    if (fields[key] !== undefined) settingsObj[key] = fields[key];
  }
  return [
    ...findings,
    ...scan(servers(fields.mcpServers, true), "when this agent runs"),
    ...(Object.keys(settingsObj).length === 0 ? [] : scanSettings(file, head.text, settingsObj, kindPath, allowHosts, onTraversalLimit)),
  ];
}

/**
 * The server table of a front matter field. Claude Code lists servers as [{ name: config }, "name of a configured server"],
 * Kiro and Copilot use a map of name to config. The table has no prototype, so a server named __proto__ stays a server.
 */
function servers(field: unknown, list: boolean): Record<string, unknown> {
  const table: Record<string, unknown> = Object.create(null);
  const take = (item: unknown): void => { if (isObject(item)) for (const [name, config] of Object.entries(item).slice(0, 200)) table[name] = config; };
  if (Array.isArray(field)) { if (list) field.slice(0, 200).forEach(take); } else take(field);
  return table;
}
