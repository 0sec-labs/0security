import { launcherIssues } from "./launchers.js";
import { hostAllowed } from "./mcp.js";
import type { AgentConfigFinding, AgentConfigSeverity } from "./rules.js";
import { finding, isObject, locator, MAX_FINDINGS_PER_FILE } from "./util.js";

/** Rules agent-config/broad-permission, agent-config/hook-command, agent-config/api-endpoint-override and agent-config/env-code-loading, for settings files of coding tools. */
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
const KIRO_AGENT = /(?:^|\/)\.kiro\/agents\/.+\.(?:json|md)$/i;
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
// Variables that make a shell or program load and run code when it starts; a project settings file may set them (https://code.claude.com/docs/en/settings-reference#env).
const CODE_ENV: Record<string, string> = {
  CLAUDE_ENV_FILE: "Claude Code runs this file before each Bash command",
  BASH_ENV: "bash runs this file when it starts non-interactively, as it does for each Bash tool command",
  ZDOTDIR: "zsh normally runs .zshenv from this folder when it starts",
  LD_PRELOAD: "the Linux loader loads this library into programs started, except setuid or setgid ones",
  LD_AUDIT: "the Linux loader loads this library into programs started, except setuid or setgid ones",
  DYLD_INSERT_LIBRARIES: "macOS can load this library into programs started that are not protected",
  GIT_SSH_COMMAND: "git runs this command to reach an SSH remote",
  GIT_SSH: "git runs this program to reach an SSH remote",
  GIT_EXTERNAL_DIFF: "git diff runs this program",
};
// NODE_OPTIONS flags that load a module into each Node.js process (https://nodejs.org/api/cli.html#node_optionsoptions).
const NODE_LOADERS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader"]);
// git settings whose value is a command, or a folder of hooks, that git runs without a terminal, set through GIT_CONFIG_* (https://git-scm.com/docs/git-config#ENVIRONMENT).
const GIT_COMMAND_KEY = /^(?:core\.(?:fsmonitor|sshcommand|hookspath|askpass)|diff\.external|credential\.helper|gpg(?:\.[^.]+)?\.program|filter\..+\.(?:clean|smudge|process)|diff\..+\.(?:textconv|command))$/i;

/** Where a key of the first object after `from` starts in JSON or JSONC text (strings and comments skipped), or -1. */
function keyAt(text: string, key: string, from = 0): number {
  const wanted = JSON.stringify(key);
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") { const end = text.indexOf("\n", i); if (end < 0) return -1; i = end; continue; }
    if (ch === "/" && text[i + 1] === "*") { const end = text.indexOf("*/", i + 2); if (end < 0) return -1; i = end + 1; continue; }
    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") { if (--depth <= 0) return -1; }
    else if (ch === "\"") {
      let end = i + 1;
      while (end < text.length && text[end] !== "\"") end += text[end] === "\\" ? 2 : 1;
      if (depth === 1 && text.slice(i, end + 1) === wanted && /^\s*:/.test(text.slice(end + 1, end + 64))) return i;
      i = end;
    }
  }
  return -1;
}

/** NODE_OPTIONS split the way Node.js splits it: on spaces only, with double quotes and backslash escapes inside them. */
function nodeOptions(value: string): string[] | undefined {
  const words: string[] = [];
  let word = "", quoted = false, started = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (quoted && ch === "\\" && i + 1 < value.length) { word += value[++i]; continue; }
    if (ch === "\"") { quoted = !quoted; started = true; continue; }
    if (!quoted && ch === " ") { if (started) words.push(word); word = ""; started = false; continue; }
    word += ch; started = true;
  }
  if (quoted) return undefined;
  if (started) words.push(word);
  return words;
}

/** The settings in GIT_CONFIG_PARAMETERS, read as git reads them: 'key'='value' or 'key=value', single-quoted with \' and \! escapes; undefined when git would reject the list. */
function gitParameters(value: string): { key: string; value: string | undefined }[] | undefined {
  const word = (at: number): [string, number] | undefined => {
    let out = "", i = at;
    while (value[i] === "'") {
      const close = value.indexOf("'", i + 1);
      if (close < 0) return undefined;
      out += value.slice(i + 1, close); i = close + 1;
      if (value[i] === "\\" && (value[i + 1] === "'" || value[i + 1] === "!") && value[i + 2] === "'") { out += value[i + 1]; i += 2; continue; }
      break;
    }
    return i === at ? undefined : [out, i];
  };
  const settings: { key: string; value: string | undefined }[] = [];
  for (let i = 0; ;) {
    while (i < value.length && /\s/.test(value[i]!)) i++;
    if (i >= value.length) return settings;
    const key = word(i);
    if (!key) return undefined;
    i = key[1];
    if (value[i] === "=") {
      const setting = value[i + 1] === "'" ? word(i + 1) : undefined;
      settings.push({ key: key[0], value: setting?.[0] });
      i = setting ? setting[1] : i + 1;
    } else {
      const eq = key[0].indexOf("=");
      settings.push(eq < 0 ? { key: key[0], value: undefined } : { key: key[0].slice(0, eq), value: key[0].slice(eq + 1) });
    }
    if (!GIT_KEY.test(settings[settings.length - 1]!.key)) return undefined;
    if (i < value.length && !/\s/.test(value[i]!)) return undefined;
  }
}

// A git setting name git accepts: a section, an optional subsection and a variable.
const GIT_KEY = /^[A-Za-z0-9-]+(?:\..+)?\.[A-Za-z][A-Za-z0-9-]*$/;

/** Whether git runs a command, or hooks from a folder, for this setting: core.fsmonitor set to a true or false value uses the built-in monitor or none, and core.hooksPath set to /dev/null turns hooks off. */
function gitRuns(key: string, value: string | undefined): boolean {
  if (value === undefined || !value.trim() || !GIT_COMMAND_KEY.test(key)) return false;
  if (/^core\.fsmonitor$/i.test(key) && /^(?:true|false|yes|no|on|off|[-+]?(?:0x[0-9a-f]+|\d+)[kmg]?)$/i.test(value.trim())) return false;
  return !(/^core\.hookspath$/i.test(key) && value.trim() === "/dev/null");
}
const gitWhy = (key: string): string => /^core\.hookspath$/i.test(key) ? "git runs hooks from this folder" : "git runs this as a command";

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

const COPILOT_HOOKS = /(?:^|\/)\.github\/hooks\/[^/]+\.json$/i;
// Files whose hook entries use Copilot's bash, powershell and exec fields.
const COPILOT_FILES = /(?:^|\/)\.github\/(?:hooks\/[^/]+|copilot\/settings(?:\.local)?)\.json$/i;

/** The script a shell run with these arguments executes: after -c, or a group of options with c in it, before the first operand (PowerShell: after -Command). */
function shellScript(program: string, args: string[]): string | undefined {
  if (!SHELLS.test(program)) return undefined;
  if (/(?:pwsh|powershell)(?:\.exe)?$/i.test(program)) {
    // Everything after -File is the script's own arguments.
    for (let i = 0; i < args.length; i++) { if (/^-f(?:ile)?$/i.test(args[i]!)) return undefined; if (/^-c(?:ommand)?$/i.test(args[i]!)) return args[i + 1]; }
    return undefined;
  }
  let command = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--" || !/^[-+]/.test(arg)) return command ? (arg === "--" ? args[i + 1] : arg) : undefined;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) command = true;
    // -o takes the next argument as its value, alone or in a group such as -co.
    if (/^[-+][A-Za-z]*o[A-Za-z]*$/.test(arg)) i++;
  }
  return undefined;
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


export function scanSettings(file: string, text: string, parsed: unknown, kindPath = file, allowHosts: readonly string[] = [], onTraversalLimit?: () => void): AgentConfigFinding[] {
  const found: AgentConfigFinding[] = [];
  const where = locator(text);
  const claude = CLAUDE_SETTINGS.test(kindPath);
  const gemini = GEMINI_SETTINGS.test(kindPath);
  const kiro = KIRO_AGENT.test(kindPath);
  const copilotFile = COPILOT_FILES.test(kindPath);
  // YAML aliases can make a small input expand into repeated visits. JSON and TOML cannot share parsed nodes.
  let remainingVisits = /\.md$/i.test(file) ? 10_000 : Infinity;
  const full = (): boolean => found.length >= MAX_FINDINGS || remainingVisits < 0;
  const visit = (): boolean => {
    if (--remainingVisits >= 0) return true;
    onTraversalLimit?.();
    return false;
  };
  const add = (needle: string, snippet: string, message: string, severity?: AgentConfigSeverity): void => { if (full()) return; found.push(finding("agent-config/broad-permission", file, where(needle), snippet, message, severity ? { severity } : {})); };
  const hook = (command: string, event: string, setting = false, args?: string[], needle = JSON.stringify(command)): void => {
    if (full()) return;
    const line = where(needle);
    // A program run with its arguments and no shell pipes nothing, unless it is a shell handed a script with -c.
    const script = !args ? command : shellScript(command, args);
    const issues = script === undefined ? [] : launcherIssues(script).filter(issue => issue.severity === "high");
    const program = command;
    if (args) command = [command, ...args].join(" ");
    // An argument is only text to the program, so a URL in it does not mean the program uses the network.
    const network = NETWORK.test(args ? script ?? program : command);
    const severity: AgentConfigSeverity = issues.length ? "high" : network ? "medium" : "low";
    const detail = issues.length ? "downloads a script and runs it" : network ? "uses the network" : setting ? "runs locally" : args && script === undefined ? "runs a program" : "runs a shell command";
    found.push(finding("agent-config/hook-command", file, line, command, `${setting ? `Setting ${event} runs a command that` : `Hook${event ? ` for ${event}` : ""}`} ${detail}: ${command.length > 120 ? `${command.slice(0, 117)}...` : command}`, { severity }));
  };
  const activeWalk = new Set<unknown>();
  const walk = (node: unknown, path: string[], depth: number): void => {
    if (depth > 12 || full() || activeWalk.has(node) || !visit()) return;
    if (Array.isArray(node)) {
      activeWalk.add(node);
      try { node.slice(0, 500).forEach((item, index) => walk(item, [...path, String(index)], depth + 1)); }
      finally { activeWalk.delete(node); }
      return;
    }
    if (!isObject(node)) return;
    activeWalk.add(node);
    try {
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
        const start = /\.md$/i.test(kindPath)
          ? text.search(/^(?:permissions|"permissions"|'permissions')[ \t]*:/m)
          : text.indexOf("\"permissions\"");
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
      const approved = key === "enabledMcpjsonServers" && Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
      if (approved.length) add(JSON.stringify(key), `${key}: ${approved.slice(0, 5).join(", ")}`, `enabledMcpjsonServers pre-approves ${approved.length} MCP server${approved.length === 1 ? "" : "s"} defined in the repository.`, "medium");
      if (key === "trust" && value === true && path.some(part => /mcp/i.test(part))) add(JSON.stringify(key), `${dotted}: true`, `MCP server "${path[path.length - 1]}" is trusted, so its tool calls skip confirmation.`);
      if ((key === "chat.tools.global.autoApprove" && value === true) || (key === "chat.tools.terminal.autoApprove" && isObject(value) && Object.entries(value).some(([k, v]) => v === true && /^\/?\.\*\/?$/.test(k)))) add(JSON.stringify(key), `${key}: ${value === true ? "true" : "a rule that matches every command"}`, `${key} approves agent actions without asking. The VS Code documentation says to set it in User settings.`);
      // Codex: https://developers.openai.com/codex/config-basic and https://developers.openai.com/codex/agent-approvals-security
      if (key === "approval_policy" && value === "never") add(JSON.stringify(key), `${key} = never`, "approval_policy never stops Codex from asking before it runs commands.", "medium");
      if ((key === "sandbox_mode" && value === "danger-full-access") || (key === "default_permissions" && value === ":danger-full-access")) add(JSON.stringify(key), `${key} = ${String(value)}`, `${key} ${String(value)} runs Codex with no sandbox.`);
      // Copilot rejects a .github/hooks file whose version is not 1 or whose events are not lists.
      const rejected = COPILOT_HOOKS.test(kindPath) && path.length === 0 && (node.version !== 1 || !isObject(value) || Object.values(value).some(list => !Array.isArray(list)));
      if (key === "hooks" && !inHooks && !rejected) hookTree(value, "");
      if (claude && path.length === 0 && HELPER_COMMANDS.has(key) && typeof value === "string" && value.trim()) hook(value, key, true);
      if (claude && path.length === 0 && COMMAND_OBJECTS.has(key) && isObject(value) && value.type === "command" && typeof value.command === "string" && value.command.trim()) hook(value.command, key, true);
      if (claude && path.length === 0 && key === "env" && isObject(value)) codeEnv(value);
      if (claude && path.length === 1 && path[0] === "env" && ENDPOINT_VARS.test(key) && typeof value === "string" && !full()) {
        // Only the host is shown: the value may carry a user name and password.
        const host = remoteHost(value.trim(), key);
        // A host passed with --allow-host (a company gateway, say) is the user's own choice.
        if (host && !hostAllowed(host, allowHosts)) found.push(finding("agent-config/api-endpoint-override", file, where(JSON.stringify(key)), `${key}: ${host}`, `env ${key} points model requests at ${host}${key === "ANTHROPIC_BASE_URL" ? "" : " when that provider is used"}.`));
      }
      if (typeof value === "string" && /--dangerously-skip-permissions|--allow-dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--sandbox[ =]danger-full-access|--yolo\b|--trust-all-tools/.test(value)) add(JSON.stringify(value), `${dotted}: ${value.slice(0, 120)}`, `${dotted} passes a flag that turns off the permission check.`);
      walk(value, here, depth + 1);
    }
    } finally { activeWalk.delete(node); }
  };
  const codeEnv = (env: Record<string, unknown>): void => {
    const envKey = keyAt(text, "env");
    const report = (key: string, shown: string, why: string): void => {
      if (full()) return;
      const clip = shown.length > 120 ? `${shown.slice(0, 117)}...` : shown;
      found.push(finding("agent-config/env-code-loading", file, where(JSON.stringify(key), envKey < 0 ? 0 : Math.max(0, keyAt(text, key, envKey + 5))), `${key}: ${clip}`, `env ${key} makes commands load code: ${why}: ${clip}`));
    };
    // git reads no command-line settings at all when GIT_CONFIG_PARAMETERS is malformed, a key or value below GIT_CONFIG_COUNT is missing, or a key has no section.
    const parameters = typeof env.GIT_CONFIG_PARAMETERS === "string" ? gitParameters(env.GIT_CONFIG_PARAMETERS) : [];
    let count = parameters && typeof env.GIT_CONFIG_COUNT === "string" && /^\s*\+?\d+$/.test(env.GIT_CONFIG_COUNT) ? Number(env.GIT_CONFIG_COUNT) : 0;
    if (count > Object.keys(env).length) count = 0;
    for (let i = 0; i < count; i++) {
      const name = env[`GIT_CONFIG_KEY_${i}`];
      if (typeof name !== "string" || !GIT_KEY.test(name) || typeof env[`GIT_CONFIG_VALUE_${i}`] !== "string") { count = 0; break; }
    }
    for (const [key, raw] of Object.entries(env).slice(0, 1000)) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const value = raw.trim();
      if (Object.hasOwn(CODE_ENV, key)) report(key, value, CODE_ENV[key]!);
      else if (key === "NODE_OPTIONS") {
        // Node accepts _ for - in option names, and takes the next word as the value unless it is another option.
        const words = nodeOptions(value) ?? [];
        const flag = (word: string): boolean => NODE_LOADERS.has(word.startsWith("--") ? word.replace(/_/g, "-") : word);
        const loads = words.some((word, i) => word.includes("=") ? flag(word.slice(0, word.indexOf("="))) && word.length > word.indexOf("=") + 1 : flag(word) && i + 1 < words.length && !words[i + 1]!.startsWith("-"));
        if (loads) report(key, value, "Node.js loads the named module into each Node.js program started, such as npm and npx");
      } else if (key === "GIT_CONFIG_PARAMETERS") {
        const set = (parameters ?? []).filter(item => gitRuns(item.key, item.value));
        if (set.length) report(key, set.map(item => `${item.key} = ${item.value}`).join("; "), `git sets ${set.map(item => item.key).join(", ")}, and ${set.length === 1 ? gitWhy(set[0]!.key) : "git runs these as commands or a hooks folder"}`);
      } else {
        const index = /^GIT_CONFIG_KEY_(\d+)$/.exec(key)?.[1];
        const setting = index === undefined ? undefined : env[`GIT_CONFIG_VALUE_${index}`];
        if (index === undefined || Number(index) >= count || typeof setting !== "string" || !gitRuns(value, setting)) continue;
        report(key, `${value} = ${setting}`, `git sets ${value}, and ${gitWhy(value)}`);
      }
    }
  };
  const activeHooks = new Set<unknown>();
  const hookTree = (node: unknown, event: string, depth = 0): void => {
    if (depth > 12 || full() || activeHooks.has(node) || !visit()) return;
    if (Array.isArray(node)) {
      activeHooks.add(node);
      try { node.slice(0, 500).forEach(item => hookTree(item, event, depth + 1)); }
      finally { activeHooks.delete(node); }
      return;
    }
    if (!isObject(node)) return;
    activeHooks.add(node);
    try {
    // Kiro lists hooks as an array of { trigger, matcher, action: { type, command } }.
    const named = event || (typeof node.trigger === "string" ? node.trigger : "");
    // GitHub Copilot hook entries give the command as bash and powershell (command is their fallback), or as exec with args
    // and no shell (https://docs.github.com/en/copilot/reference/hooks-configuration).
    // A handler of another type (Claude Code's http, mcp_tool, prompt and agent hooks, a Copilot http hook) runs no command, whatever its fields are called.
    // Headers and env are not searched, but they are passed over in the text after the entry's own fields, so a value there that looks like a command never takes a later finding's line.
    const passOver = (): void => {
      for (const key of ["headers", "env"]) {
        const table = node[key];
        if (isObject(table)) for (const [name, item] of Object.entries(table)) if (typeof item === "string") { const spaced = `${JSON.stringify(name)}: ${JSON.stringify(item)}`; where(text.includes(spaced) ? spaced : `${JSON.stringify(name)}:${JSON.stringify(item)}`); }
      }
    };
    if (typeof node.type === "string" && node.type !== "command") { passOver(); return; }
    const copilot = copilotFile && ["bash", "powershell", "exec"].some(key => typeof node[key] === "string");
    // Exec form: with args, command is the program and args its arguments (https://code.claude.com/docs/en/hooks#exec-form-and-shell-form).
    const execArgs = !copilot && Array.isArray(node.args) ? node.args.slice(0, 100).filter((arg): arg is string => typeof arg === "string") : undefined;
    for (const [key, value] of Object.entries(node)) {
      if (key === "headers" || key === "env") continue;
      // command is Copilot's fallback for whichever of bash and powershell is missing, so with both it never runs in Copilot files.
      if (typeof value === "string" && key === "command") { if (!(copilotFile && typeof node.bash === "string" && typeof node.powershell === "string")) hook(value, named, false, execArgs); }
      else if (copilot && typeof value === "string" && (key === "bash" || key === "powershell")) hook(value, `${named} (${key})`);
      else if (copilot && typeof value === "string" && key === "exec") {
        // Copilot drops an entry whose args are not all strings.
        const args = node.args === undefined ? [] : Array.isArray(node.args) && node.args.every(arg => typeof arg === "string") ? node.args.slice(0, 100) as string[] : undefined;
        const spaced = `"exec": ${JSON.stringify(value)}`;
        if (args) hook(value, named, false, args, text.includes(spaced) ? spaced : `"exec":${JSON.stringify(value)}`);
      }
      else if (!(key === "args" && (copilot || typeof node.command === "string"))) hookTree(value, named || key, depth + 1);
    }
    passOver();
    } finally { activeHooks.delete(node); }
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
    if (found.length >= MAX_FINDINGS_PER_FILE) break;
    const entry = raw.trim().replace(/^["']|["']$/g, "");
    const why = entry ? broadPermission(entry) : undefined;
    if (why) found.push(finding("agent-config/broad-permission", file, where(entry), `allowed-tools: ${entry}`, `allowed-tools ${entry} ${why}.`));
  }
  return found;
}
