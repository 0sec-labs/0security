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

// Shells that run the script given after -c (PowerShell after -c or -Command).
const SHELLS = /^(?:.*[\\/])?(?:sh|bash|zsh|dash|ksh|pwsh|powershell)(?:\.exe)?$/i;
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
  const full = (): boolean => found.length >= MAX_FINDINGS;
  const add = (needle: string, snippet: string, message: string, severity?: AgentConfigSeverity): void => { if (full()) return; found.push(finding("agent-config/broad-permission", file, where(needle), snippet, message, severity ? { severity } : {})); };
  const hook = (command: string, event: string, setting = false, args?: string[]): void => {
    if (full()) return;
    const line = where(JSON.stringify(command));
    // Exec form runs the program with no shell, so only a script it hands to a shell with -c can pipe a download into one.
    const after = (flag: RegExp): string | undefined => { const at = args!.findIndex(arg => flag.test(arg)); return at < 0 ? undefined : args![at + 1]; };
    const script = !args ? command : !SHELLS.test(command) ? undefined : /(?:pwsh|powershell)(?:\.exe)?$/i.test(command) ? after(/^-c(?:ommand)?$/i) : after(/^-[A-Za-z]*c$/);
    if (args) command = [command, ...args].join(" ");
    const issues = script === undefined ? [] : launcherIssues(script).filter(issue => issue.severity === "high");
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
    // Kiro lists hooks as an array of { trigger, matcher, action: { type, command } }.
    const named = event || (typeof node.trigger === "string" ? node.trigger : "");
    // A handler of another type (Claude Code's http, mcp_tool, prompt and agent hooks) runs no command, whatever its fields say.
    if (typeof node.type === "string" && node.type !== "command" && (typeof node.command === "string" || isObject(node.input))) return;
    for (const [key, value] of Object.entries(node)) {
      // Exec form: with args, command is the program and args its arguments (https://code.claude.com/docs/en/hooks#exec-form-and-shell-form).
      if (typeof value === "string" && key === "command") hook(value, named, false, Array.isArray(node.args) ? node.args.slice(0, 100).map(String) : undefined);
      else if (!(key === "args" && typeof node.command === "string")) hookTree(value, named || key, depth + 1);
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
