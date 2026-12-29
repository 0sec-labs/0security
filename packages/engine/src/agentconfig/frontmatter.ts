import { parse as parseYaml } from "yaml";
import { extractMcpServers, scanMcp } from "./mcp.js";
import type { AgentConfigFinding } from "./rules.js";
import { scanSettings } from "./settings.js";
import { isObject } from "./util.js";

/**
 * Agent definitions written in Markdown, whose YAML front matter can define MCP servers and hooks:
 * Claude Code subagents in .claude/agents/ (https://code.claude.com/docs/en/sub-agents) and
 * Kiro agent profiles in .kiro/agents/ (https://kiro.dev/docs/custom-agents/configuration-reference).
 */
export const AGENT_MARKDOWN = /(?:^|\/)\.(?:claude|kiro)\/agents\/.+\.md$/i;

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

/** MCP servers and hooks in the front matter of a Markdown agent definition, checked like the same fields in a JSON file. */
export function scanAgentMarkdown(file: string, text: string, kindPath: string, allowHosts?: readonly string[]): AgentConfigFinding[] {
  const head = frontMatter(text);
  if (!head) return [];
  const { fields } = head;
  if (/(?:^|\/)\.claude\//i.test(kindPath) && !claudeLoads(fields)) return [];
  // Claude Code lists servers as [{ name: config }, "name of a configured server"]; Kiro uses a map of name to config.
  // The table has no prototype, so a server named __proto__ stays a server.
  const table: Record<string, unknown> = Object.create(null);
  const take = (item: unknown): void => { if (isObject(item)) for (const [name, config] of Object.entries(item).slice(0, 200)) table[name] = config; };
  if (Array.isArray(fields.mcpServers)) fields.mcpServers.slice(0, 200).forEach(take); else take(fields.mcpServers);
  // Only the front matter is searched for locations, so the prompt below it never moves a finding.
  const settingsObj: Record<string, unknown> = {};
  const settingsKeys = /(?:^|\/)\.kiro\/agents\/.+\.md$/i.test(kindPath)
    ? ["hooks", "permissions", "tools", "excludedTools"]
    : ["hooks"];
  for (const key of settingsKeys) {
    if (fields[key] !== undefined) settingsObj[key] = fields[key];
  }
  return [
    ...scanMcp(file, head.text, extractMcpServers({ mcpServers: table }), { ...(allowHosts ? { allowHosts } : {}), starts: "when this agent runs" }),
    ...(Object.keys(settingsObj).length === 0 ? [] : scanSettings(file, head.text, settingsObj, kindPath, allowHosts)),
  ];
}
