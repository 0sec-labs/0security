import type { AgentConfigFinding } from "./rules.js";
import { finding, isObject, locator, plainText, textBudget } from "./util.js";

/**
 * Zed's project settings file, with `context_servers` (MCP servers), `lsp` and other project settings. Since worktree trust
 * (0.218.2-pre), Zed starts the servers it configures only once the project is trusted; before, opening the project was
 * enough (GHSA-cv6g-cmxc-vw8j, GHSA-29cp-2hmh-hcxj). Agent settings such as tool permissions are user settings, which a project file cannot set.
 */
export const ZED_SETTINGS = /(?:^|\/)\.zed\/settings\.json$/i;
const MAX_SERVERS = 200;

/**
 * Rule agent-config/language-server-command: `lsp.<server>.binary.path` in Zed project settings replaces the program
 * Zed starts for that language server, with `binary.arguments`, when a file the server handles is opened.
 */
export function scanZedLanguageServers(file: string, text: string, parsed: unknown): AgentConfigFinding[] {
  if (!isObject(parsed) || !isObject(parsed.lsp)) return [];
  const where = locator(text);
  // The server's own key: the first occurrence of its name after the lsp key, not an earlier one elsewhere in the file.
  const lsp = text.search(/"lsp"\s*:/);
  const found: AgentConfigFinding[] = [];
  for (const [name, settings] of Object.entries(parsed.lsp).slice(0, MAX_SERVERS)) {
    const binary = isObject(settings) ? settings.binary : undefined;
    if (!isObject(binary) || typeof binary.path !== "string" || !binary.path.trim()) continue;
    const budget = textBudget();
    const args = Array.isArray(binary.arguments) ? binary.arguments.map(item => plainText(item, budget)) : [];
    const command = [binary.path.trim(), ...args].join(" ");
    const line = where(JSON.stringify(name), Math.max(lsp, 0));
    found.push(finding("agent-config/language-server-command", file, line, command, `Language server "${name}" runs ${command} when Zed starts it for a file in this project.`));
  }
  return found;
}
