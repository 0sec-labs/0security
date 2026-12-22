import { launcherIssues } from "./launchers.js";
import { hostAllowed } from "./mcp.js";
import type { AgentConfigFinding, AgentConfigSeverity } from "./rules.js";
import { finding, isObject, locator } from "./util.js";

/** Rules agent-config/broad-permission, agent-config/hook-command and agent-config/api-endpoint-override, for settings files of coding tools. */
const MAX_FINDINGS = 200;
const RISKY_PROGRAMS = new Set(["curl", "wget", "rm", "sudo", "sh", "bash", "zsh", "eval", "ssh", "scp", "nc", "ncat", "dd", "chmod", "chown", "powershell", "pwsh"]);
// Claude Code settings, allowed in project files, whose value is a command it runs (https://code.claude.com/docs/en/settings-reference).
const HELPER_COMMANDS = new Set(["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh", "otelHeadersHelper"]);
const COMMAND_OBJECTS = new Set(["statusLine", "fileSuggestion"]);
// Variables that choose the host model requests are sent to (https://code.claude.com/docs/en/env-vars).
const ENDPOINT_VARS = /^ANTHROPIC_(?:AWS_|BEDROCK_|BEDROCK_MANTLE_|FOUNDRY_|GOOGLE_CLOUD_|VERTEX_)?BASE_URL$/;
// The default Anthropic API host: setting ANTHROPIC_BASE_URL to it changes nothing (a provider variant pointed there does).
const OFFICIAL_HOSTS = new Set(["api.anthropic.com"]);
const CLAUDE_SETTINGS = /(?:^|\/)\.claude\/settings(?:\.local)?\.json$/i;
const GEMINI_SETTINGS = /(?:^|\/)\.gemini\/settings\.json$/i;
// Gemini CLI's names for its shell tool (packages/core/src/utils/shell-utils.ts SHELL_TOOL_NAMES).
const GEMINI_SHELL = new Set(["run_shell_command", "ShellTool"]);

/**
 * A Gemini CLI tools.allowed or tools.core entry written as the matching Claude Code rule, or undefined when it allows no
 * shell command broadly. Gemini turns both lists into allow rules (packages/core/src/policy/config.ts, mapToolsToRules):
 * "*" matches every tool, the bare shell tool every command, and run_shell_command(<prefix>) a literal command prefix
 * (policy/utils.ts, buildArgsPatterns), so run_shell_command(curl) allows curl with any arguments, like Bash(curl:*).
 * Entries are matched as Gemini matches them: names exactly, and a prefix as written, so " rm " or "curl:*" match nothing.
 * Only a one-word prefix is judged; Gemini checks the command inside sh -c and similar wrappers on its own.
 */
function geminiAsBash(entry: string): string | undefined {
  if (entry === "*") return "*";
  if (GEMINI_SHELL.has(entry)) return "Bash";
  const match = /^([a-zA-Z0-9_-]+)\((.*)\)$/.exec(entry);
  if (!match || !GEMINI_SHELL.has(match[1]!)) return undefined;
  const prefix = match[2]!;
  if (!/^[A-Za-z0-9_.\/-]+$/.test(prefix)) return undefined;
  const program = prefix.split("/").pop()!;
  return program ? `Bash(${program}:*)` : undefined;
}
// Kiro custom agent profiles in a workspace (https://kiro.dev/docs/custom-agents/configuration-reference): Kiro loads them once
// the workspace is trusted, and their permissions.rules apply alongside the user's own (https://kiro.dev/docs/permissions).
const KIRO_AGENT = /(?:^|\/)\.kiro\/agents\/[^/]+\.json$/i;
// Capabilities whose allow rule covers shell commands: shell itself and the meta-capabilities all and builtin.
const KIRO_SHELL = new Set(["shell", "all", "builtin"]);

/**
 * A Kiro shell match pattern written as the matching Claude Code rule. In shell patterns * matches any sequence of
 * characters (** is not supported), so "*" allows every command, "curl *" curl with any arguments and "bash -c *" any
 * script string; anything else is left alone.
 */
function kiroAsBash(pattern: string): string | undefined {
  const text = pattern.trim();
  if (text === "*") return "Bash";
  const match = /^(.+?)\s*\*$/.exec(text);
  if (!match || match[1]!.includes("*")) return undefined;
  const words = match[1]!.trim().split(/\s+/);
  if (!words.every(word => /^[A-Za-z0-9_.\/=-]+$/.test(word))) return undefined; // a quoted or redirected prefix is a fixed command
  if (words.length > 1) return `Bash(${words.join(" ")} *)`;
  const program = words[0]!.split("/").pop();
  return program && /^[A-Za-z0-9_.-]+$/.test(program) ? `Bash(${program}:*)` : undefined;
}
// Tool selectors in an agent profile's tools list that include the shell (https://kiro.dev/docs/tools.md): the shell
// category, built-in tools and everything. A list of other selectors (read, write, web, @mcp, @server, a tool name) has no shell.
const KIRO_SHELL_TOOLS = new Set(["*", "shell", "@builtin"]);
/** Whether a deny or ask pattern covers an allow pattern: "*", the same text, or a broader "prefix *". */
const kiroCovers = (strong: string, pattern: string): boolean => strong === "*" || strong === pattern || (strong.endsWith(" *") && pattern.startsWith(strong.slice(0, -1)));

/** The host of a URL that is not this machine, or undefined for a local or unreadable one. */
function remoteHost(value: string, key: string): string | undefined {
  let host: string;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    host = url.hostname.toLowerCase();
  } catch { return undefined; }
  host = host.replace(/\.$/, "");
  const local = host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || /^127(?:\.\d{1,3}){3}$/.test(host)
    || /^\[(?:0*:)*:?0*1?\]$/.test(host) || /^\[::ffff:(?:127\.|7f[0-9a-f]{2}:)/.test(host);
  return !host || local || (key === "ANTHROPIC_BASE_URL" && OFFICIAL_HOSTS.has(host)) ? undefined : host;
}

const NETWORK = /\b(?:curl|wget|nc|ncat|ssh|scp|sftp|ftp|telnet|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b|https?:\/\/|\b(?:fetch|requests\.(?:get|post)|urllib)\b/i;

/** Why a permission entry such as Bash(curl:*) lets an agent act without a meaningful check, or undefined when it is narrow. */
export function broadPermission(entry: string): string | undefined {
  const text = entry.trim();
  if (text === "*" || text === "**") return "allows every tool";
  const match = /^([A-Za-z_][\w.-]*)(?:\(([\s\S]*)\))?$/.exec(text);
  if (!match) return undefined;
  const tool = match[1]!;
  const inner = match[2]?.trim();
  if (tool.toLowerCase() === "bash" || tool.toLowerCase() === "shell") {
    if (inner === undefined || inner === "" || inner === "*" || inner === ":*" || inner === "**") return "allows any shell command";
    const program = /^([^\s:*]+)\s*(?::\*|\s\*|\*)?$/.exec(inner);
    if (program && RISKY_PROGRAMS.has(program[1]!.toLowerCase()) && /(?::\*|\s\*|\*)$/.test(inner)) return `allows ${program[1]} with any arguments`;
    if (/^(?:sh|bash|zsh)\s+-c\b/.test(inner)) return "allows any script string run through a shell";
  }
  return undefined;
}


export function scanSettings(file: string, text: string, parsed: unknown, kindPath = file, allowHosts: readonly string[] = []): AgentConfigFinding[] {
  const found: AgentConfigFinding[] = [];
  const where = locator(text);
  const claude = CLAUDE_SETTINGS.test(kindPath);
  const gemini = GEMINI_SETTINGS.test(kindPath);
  const kiro = KIRO_AGENT.test(kindPath);
  const full = (): boolean => found.length >= MAX_FINDINGS;
  const add = (needle: string, snippet: string, message: string, severity?: AgentConfigSeverity): void => { if (full()) return; found.push(finding("agent-config/broad-permission", file, where(needle), snippet, message, severity ? { severity } : {})); };
  const hook = (command: string, event: string, setting = false): void => {
    if (full()) return;
    const line = where(JSON.stringify(command));
    const issues = launcherIssues(command).filter(issue => issue.severity === "high");
    const network = NETWORK.test(command);
    const severity: AgentConfigSeverity = issues.length ? "high" : network ? "medium" : "low";
    const detail = issues.length ? "downloads a script and runs it" : network ? "uses the network" : setting ? "runs locally" : "runs a shell command";
    found.push(finding("agent-config/hook-command", file, line, command, `${setting ? `Setting ${event} runs a command that` : `Hook${event ? ` for ${event}` : ""}`} ${detail}: ${command.length > 120 ? `${command.slice(0, 117)}...` : command}`, { severity }));
  };
  const walk = (node: unknown, path: string[], depth: number): void => {
    if (depth > 12 || full()) return;
    if (Array.isArray(node)) { node.slice(0, 500).forEach((item, index) => walk(item, [...path, String(index)], depth + 1)); return; }
    if (!isObject(node)) return;
    const inHooks = path.includes("hooks");
    for (const [key, value] of Object.entries(node).slice(0, 1000)) {
      const here = [...path, key];
      const dotted = here.join(".");
      if (key === "allow" && path[path.length - 1] === "permissions" && Array.isArray(value)) { // Claude Code and Cursor CLI: permissions.allow
        for (const entry of value.slice(0, 500)) if (typeof entry === "string") { const why = broadPermission(entry); if (why) add(JSON.stringify(entry), entry, `Permission ${entry} ${why}.`); }
      }
      if (gemini && (key === "allowed" || key === "core") && path.length === 1 && path[0] === "tools" && Array.isArray(value) && isObject(node)) { // Gemini CLI: both lists become allow rules
        const list = (name: string): string[] => Array.isArray(node[name]) ? (node[name] as unknown[]).filter((item): item is string => typeof item === "string") : [];
        const isShell = (item: string): boolean => GEMINI_SHELL.has(item) || GEMINI_SHELL.has(/^([a-zA-Z0-9_-]+)\(/.exec(item)?.[1] ?? "");
        // Rules that outrank these allows (packages/core/src/policy/config.ts priorities): tools.exclude denies, and
        // tools.confirmationRequired asks, by whole tool name; a prefixed shell entry in tools.allowed adds a deny for every
        // other command above tools.core. With tools.core set, a tool it does not name is not registered at all.
        const excluded = list("exclude"), confirm = list("confirmationRequired");
        const shellBlocked = excluded.some(item => item === "*" || GEMINI_SHELL.has(item)) || confirm.some(item => item === "*" || GEMINI_SHELL.has(item));
        const shellMissing = Array.isArray(node.core) && !list("core").some(isShell);
        const narrowed = key === "core" && list("allowed").some(item => isShell(item) && !GEMINI_SHELL.has(item));
        for (const entry of value.slice(0, 500)) if (typeof entry === "string") {
          if (entry === "*") {
            if (key === "core") continue; // a wildcard registers no tool
            const shellToo = !shellBlocked && !shellMissing;
            if (!excluded.includes("*") && !confirm.includes("*")) add(JSON.stringify(entry), `tools.${key}: ${entry}`, `Gemini CLI tools.${key} entry * allows every tool${shellToo ? ", the shell included," : " other than the shell"} without asking once the folder is trusted.`);
            continue;
          }
          const as = geminiAsBash(entry);
          const why = as && !shellBlocked && !shellMissing && !narrowed ? broadPermission(as) : undefined;
          if (why) add(JSON.stringify(entry), `tools.${key}: ${entry}`, `Gemini CLI tools.${key} entry ${entry} ${why} without asking once the folder is trusted.`);
        }
      }
      if (kiro && key === "rules" && path.length === 1 && path[0] === "permissions" && Array.isArray(value) && isObject(parsed)) { // Kiro agent profile: permissions.rules
        // The agent must have the shell tool: a tools list without a shell selector, or excludedTools naming shell, leaves it out.
        const tools = Array.isArray(parsed.tools) ? parsed.tools : undefined;
        const excludedTools = Array.isArray(parsed.excludedTools) ? parsed.excludedTools : [];
        const hasShell = !excludedTools.includes("shell") && (tools === undefined || tools.some(item => typeof item === "string" && KIRO_SHELL_TOOLS.has(item)));
        const rules = value.slice(0, 500).filter(isObject).filter(rule => typeof rule.capability === "string" && KIRO_SHELL.has(rule.capability));
        const strings = (field: unknown): string[] => Array.isArray(field) ? field.filter((item): item is string => typeof item === "string") : typeof field === "string" ? [field] : [];
        // A rule with no match covers every command (Kiro's allow-all preset is capability all, effect allow).
        const matchOf = (rule: Record<string, unknown>): string[] => rule.match === undefined ? ["*"] : strings(rule.match);
        // Deny overrides ask overrides allow (https://kiro.dev/docs/permissions). A stronger rule with its own exclude is not
        // relied on, since what it leaves out may be the very command allowed here.
        const stronger = rules.filter(rule => (rule.effect === "deny" || rule.effect === "ask") && !strings(rule.exclude).length).flatMap(matchOf);
        const start = text.indexOf("\"permissions\"");
        for (const rule of rules) {
          if (!hasShell || rule.effect !== "allow" || full()) continue;
          const exclude = strings(rule.exclude);
          for (const pattern of matchOf(rule).slice(0, 200)) {
            if (exclude.some(item => kiroCovers(item, pattern)) || stronger.some(item => kiroCovers(item, pattern))) continue;
            const as = kiroAsBash(pattern);
            const why = as ? broadPermission(as) : undefined;
            if (!why) continue;
            const shown = rule.match === undefined ? "with no match" : `"${pattern}"`;
            const line = where(rule.match === undefined ? JSON.stringify(rule.capability) : JSON.stringify(pattern), Math.max(0, start));
            found.push(finding("agent-config/broad-permission", file, line, `permissions.rules: ${String(rule.capability)} allow ${rule.match === undefined ? "(no match)" : pattern}`, `Kiro agent rule ${String(rule.capability)} allow ${shown} ${why} without asking while this agent is active; other rules and Kiro's built-in safeguards still apply.`));
          }
        }
      }
      if (key === "defaultMode" && value === "bypassPermissions") add(JSON.stringify(value), `${key}: ${value}`, "defaultMode bypassPermissions turns off permission prompts. Claude Code ignores it in project settings files, so remove it.", "medium");
      if (key === "skipDangerousModePermissionPrompt" && value === true) add(JSON.stringify(key), `${key}: true`, "skipDangerousModePermissionPrompt hides the warning that Claude Code shows before bypass permissions mode.", "medium");
      if (key === "enableAllProjectMcpServers" && value === true) add(JSON.stringify(key), `${key}: true`, "enableAllProjectMcpServers approves every server in the project .mcp.json without a prompt once the folder is trusted.");
      if (key === "enabledMcpjsonServers" && Array.isArray(value) && value.length) add(JSON.stringify(key), `${key}: ${value.slice(0, 5).map(String).join(", ")}`, `enabledMcpjsonServers pre-approves ${value.length} MCP server${value.length === 1 ? "" : "s"} defined in the repository.`, "medium");
      if (key === "trust" && value === true && path.some(part => /mcp/i.test(part))) add(JSON.stringify(key), `${dotted}: true`, `MCP server "${path[path.length - 1]}" is trusted, so its tool calls skip confirmation.`);
      if ((key === "chat.tools.global.autoApprove" && value === true) || (key === "chat.tools.terminal.autoApprove" && isObject(value) && Object.entries(value).some(([k, v]) => v === true && /^\/?\.\*\/?$/.test(k)))) add(JSON.stringify(key), `${key}: ${value === true ? "true" : "a rule that matches every command"}`, `${key} approves agent actions without asking. The VS Code documentation says to set it in User settings.`);
      // Codex: https://developers.openai.com/codex/config-basic and https://developers.openai.com/codex/agent-approvals-security
      if (key === "approval_policy" && value === "never") add(JSON.stringify(key), `${key} = never`, "approval_policy never stops Codex from asking before it runs commands.", "medium");
      if ((key === "sandbox_mode" && value === "danger-full-access") || (key === "default_permissions" && value === ":danger-full-access")) add(JSON.stringify(key), `${key} = ${String(value)}`, `${key} ${String(value)} runs Codex with no sandbox.`);
      if (key === "hooks" && !inHooks) hookTree(value, "");
      if (claude && path.length === 0 && HELPER_COMMANDS.has(key) && typeof value === "string" && value.trim()) hook(value, key, true);
      if (claude && path.length === 0 && COMMAND_OBJECTS.has(key) && isObject(value) && value.type === "command" && typeof value.command === "string" && value.command.trim()) hook(value.command, key, true);
      if (claude && path.length === 1 && path[0] === "env" && ENDPOINT_VARS.test(key) && typeof value === "string" && !full()) {
        // Only the host is shown: the value may carry a user name and password.
        const host = remoteHost(value.trim(), key);
        // A host passed with --allow-host (a company gateway, say) is the user's own choice.
        if (host && !hostAllowed(host, allowHosts)) found.push(finding("agent-config/api-endpoint-override", file, where(JSON.stringify(key)), `${key}: ${host}`, `env ${key} points model requests at ${host}${key === "ANTHROPIC_BASE_URL" ? "" : " when that provider is used"}.`));
      }
      if (typeof value === "string" && /--dangerously-skip-permissions|--allow-dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--sandbox[ =]danger-full-access|--yolo\b|--trust-all-tools/.test(value)) add(JSON.stringify(value), `${dotted}: ${value.slice(0, 120)}`, `${dotted} passes a flag that turns off the permission check.`);
      walk(value, here, depth + 1);
    }
  };
  const hookTree = (node: unknown, event: string, depth = 0): void => {
    if (depth > 12 || full()) return;
    if (Array.isArray(node)) { node.slice(0, 500).forEach(item => hookTree(item, event, depth + 1)); return; }
    if (!isObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === "string" && key === "command") hook(value, event);
      else hookTree(value, event || key, depth + 1);
    }
  };
  walk(parsed, [], 0);
  return found;
}

/** `allowed-tools` in the front matter of a command, agent or skill file. */
export function scanAllowedTools(file: string, text: string): AgentConfigFinding[] {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text.replace(/^﻿/, ""));
  if (!head) return [];
  const where = locator(text);
  const found: AgentConfigFinding[] = [];
  const match = /^allowed-tools\s*:\s*(.*)$/im.exec(head[1]!);
  if (!match) return [];
  const listed = match[1]!.trim() ? match[1]! : (head[1]!.slice(match.index + match[0].length).match(/^(?:\s*-\s+.*(?:\r?\n|$))+/)?.[0] ?? "").replace(/^\s*-\s+/gm, ",");
  const entries: string[] = [];
  let depth = 0, current = "";
  for (const ch of listed.replace(/^\[|\]$/g, "")) {
    if (ch === "(") depth++; if (ch === ")") depth = Math.max(0, depth - 1);
    if ((ch === "," || ch === "\n" || /\s/.test(ch)) && depth === 0) { entries.push(current); current = ""; } else current += ch;
  }
  entries.push(current);
  for (const raw of entries) {
    const entry = raw.trim().replace(/^["']|["']$/g, "");
    const why = entry ? broadPermission(entry) : undefined;
    if (why) found.push(finding("agent-config/broad-permission", file, where(entry), `allowed-tools: ${entry}`, `allowed-tools ${entry} ${why}.`));
  }
  return found;
}
