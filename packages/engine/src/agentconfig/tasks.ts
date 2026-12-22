import { launcherIssues } from "./launchers.js";
import type { AgentConfigFinding, AgentConfigSeverity } from "./rules.js";
import { finding, isObject, locator } from "./util.js";

/**
 * Rule agent-config/auto-run-task: VS Code tasks in a workspace .vscode/tasks.json that run by themselves.
 * VS Code and its forks (Cursor among them) read runOptions.runOn on each task, without regard to case:
 * folderOpen runs the task when the folder is opened, and worktreeCreated when a worktree is created from VS Code, for
 * example for an agent session (src/vs/workbench/contrib/tasks/common/taskConfiguration.ts and jsonSchema_v2.ts).
 * A folderOpen task also starts the tasks named in its dependsOn, so their commands are reported with it.
 * The scanner errs toward listing a command: it reads each platform block and the file's global command, and does not
 * try to reproduce every rule VS Code uses to merge them.
 */
export const TASKS_FILE = /(?:^|\/)\.vscode\/tasks\.json$/i;
const MAX_FINDINGS = 100;
const MAX_DEPENDENCIES = 200;
const MAX_COMMANDS = 50;
const MAX_COMMAND_CHARS = 2000;
const PLATFORMS = ["windows", "osx", "linux"] as const;
const AUTO = new Map([["folderopen", "when the folder is opened"], ["worktreecreated", "when a worktree is created from VS Code (for example for an agent session)"]]);
const NETWORK = /\b(?:curl|wget|nc|ncat|ssh|scp|sftp|ftp|telnet|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|DownloadString|DownloadFile)\b|https?:\/\//i;
/** Fields that name a task rather than define it, ignored when dependsOn gives a task by its fields. */
const NOT_IDENTITY = new Set(["label", "identifier", "taskName", "runOptions", "dependsOn", "dependsOrder", "group", "presentation", "problemMatcher", "detail", "hide", "isBackground"]);
type Node = Record<string, unknown>;

/** A command or argument in tasks.json: a string, a list of strings, or { value, quoting }. */
function word(value: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) { const parts = value.map(part => word(part, depth + 1)).filter((part): part is string => part !== undefined); return parts.length ? parts.join(" ") : undefined; }
  if (isObject(value)) return word(value.value, depth + 1);
  return undefined;
}
const words = (value: unknown): string[] => Array.isArray(value) ? value.map(item => word(item)).filter((arg): arg is string => arg !== undefined) : [];
const blocks = (node: Node): Node[] => PLATFORMS.map(platform => node[platform]).filter(isObject);
const labelOf = (task: Node): string | undefined => typeof task.label === "string" && task.label ? task.label : typeof task.taskName === "string" && task.taskName ? task.taskName : undefined;
const isCustom = (task: Node): boolean => task.type === undefined || task.type === "shell" || task.type === "process";
const depsOf = (task: Node): unknown[] => Array.isArray(task.dependsOn) ? task.dependsOn : task.dependsOn === undefined ? [] : [task.dependsOn];
const clip = (text: string): string => text.length > MAX_COMMAND_CHARS ? `${text.slice(0, MAX_COMMAND_CHARS - 3)}...` : text;

/** The command lines a task can run: its own, each platform block's, the file's global command for a custom task with none, and an npm script. */
function commandsOf(task: Node, global: Node): string[] {
  const found = new Set<string>();
  const line = (command: string | undefined, args: string[]): void => { if (command?.trim()) found.add(clip([command.trim(), ...args].join(" ").trim().replace(/\s+/g, " "))); };
  const own = word(task.command);
  // The task's own command line runs unless every platform block replaces the command.
  if (blocks(task).filter(block => block.command !== undefined).length < PLATFORMS.length) line(own, words(task.args));
  for (const block of blocks(task)) if (block.command !== undefined || block.args !== undefined) line(word(block.command) ?? own, block.args !== undefined ? words(block.args) : words(task.args));
  if (isCustom(task) && own === undefined && !blocks(task).some(block => block.command !== undefined) && !depsOf(task).length) {
    for (const node of [global, ...blocks(global)]) { const command = word(node.command); if (command !== undefined) line(command, [...words(node.args ?? global.args), ...words(task.args)]); }
  }
  if (task.type === "npm" && typeof task.script === "string" && task.script.trim()) found.add(clip(`npm script ${task.script}${typeof task.path === "string" && task.path ? ` in ${task.path}` : ""}`));
  return [...found];
}

/** Whether VS Code would keep the task: in a 2.0.0 file (the default) a custom task needs a label, and every custom task a command or a dependency. */
function kept(task: Node, global: Node, v2: boolean): boolean {
  if (!isCustom(task)) return true;
  if (v2 && !labelOf(task)) return false;
  return depsOf(task).length > 0 || commandsOf(task, global).length > 0;
}

/** The line of the task's own "label": "..." (or "taskName"), falling back to the runOn value. */
function lineOf(text: string, task: Node, where: (needle: string) => number, runOn: string): number {
  const label = labelOf(task);
  if (label) {
    const key = typeof task.label === "string" && task.label ? "label" : "taskName";
    const value = JSON.stringify(label);
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
      if (new RegExp(`"${key}"\\s*:\\s*$`).test(text.slice(Math.max(0, at - 64), at))) return text.slice(0, at).split("\n").length;
    }
  }
  return where(JSON.stringify(runOn));
}

export function scanTasks(file: string, text: string, parsed: unknown): AgentConfigFinding[] {
  if (!isObject(parsed)) return [];
  const v2 = parsed.version === undefined || (typeof parsed.version === "string" && parsed.version.startsWith("2"));
  // The file's tasks, and in the 0.1.0 format also each platform's own task list.
  const all = [parsed, ...blocks(parsed)].flatMap(node => Array.isArray(node.tasks) ? node.tasks : []).filter(isObject);
  const tasks = all.filter(task => kept(task, parsed, v2));
  if (!tasks.length) return [];
  const where = locator(text);
  const byName = new Map<string, Node>();
  for (const task of tasks) for (const name of [labelOf(task), typeof task.identifier === "string" ? task.identifier : undefined]) if (name && !byName.has(name)) byName.set(name, task);
  // dependsOn may give a task by its definition, such as { "type": "npm", "script": "build" }: match those fields. Cached, so repeats cost nothing.
  const byField = new Map<string, Node[]>();
  for (const task of tasks) for (const [field, value] of Object.entries(task)) if (!NOT_IDENTITY.has(field) && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")) {
    const key = `${field}\u0000${JSON.stringify(value)}`;
    const list = byField.get(key);
    if (list) list.push(task); else byField.set(key, [task]);
  }
  const byFields = new Map<string, Node | undefined>();
  const resolve = (dep: unknown): Node | undefined => {
    if (typeof dep === "string") return byName.get(dep);
    if (!isObject(dep)) return undefined;
    const fields = Object.entries(dep).filter(([key, value]) => !NOT_IDENTITY.has(key) && (typeof value === "string" || typeof value === "number" || typeof value === "boolean"));
    if (!fields.length) return undefined;
    const key = JSON.stringify(fields);
    if (!byFields.has(key)) {
      // Search only the tasks that share the rarest of the given fields.
      const lists = fields.map(([field, value]) => byField.get(`${field}\u0000${JSON.stringify(value)}`) ?? []);
      const smallest = lists.reduce((min, list) => (list.length < min.length ? list : min));
      byFields.set(key, smallest.find(task => fields.every(([field, value]) => task[field] === value)));
    }
    return byFields.get(key);
  };
  // Each task's dependencies are resolved once, however many automatic tasks reach it.
  const depCache = new Map<Node, Node[]>();
  const targetsOf = (task: Node): Node[] => {
    let got = depCache.get(task);
    if (!got) {
      const out = new Set<Node>();
      const checked = new Set<string>();
      for (const dep of depsOf(task)) {
        if (typeof dep === "string") { if (checked.has(dep)) continue; checked.add(dep); }
        const target = resolve(dep);
        if (target && target !== task) out.add(target);
      }
      got = [...out];
      depCache.set(task, got);
    }
    return got;
  };
  const commandCache = new Map<Node, string[]>();
  const commandsCached = (task: Node): string[] => { let got = commandCache.get(task); if (!got) { got = commandsOf(task, parsed); commandCache.set(task, got); } return got; };
  const found: AgentConfigFinding[] = [];
  for (const task of tasks) {
    if (found.length >= MAX_FINDINGS) break;
    const runOn = isObject(task.runOptions) && typeof task.runOptions.runOn === "string" ? task.runOptions.runOn : "";
    const when = AUTO.get(runOn.toLowerCase());
    if (!when) continue;
    // VS Code's Git extension runs a worktreeCreated task only when it has a command of its own.
    if (runOn.toLowerCase() === "worktreecreated" && !commandsCached(task).length) continue;
    // A folderOpen task starts the tasks it depends on; each is visited once, so a cycle or repeated names stop.
    const seen = new Set<Node>([task]);
    const queue = [task];
    const commands = new Set<string>();
    for (let i = 0; i < queue.length && commands.size < MAX_COMMANDS; i++) {
      const next = queue[i]!;
      for (const command of commandsCached(next)) if (commands.size < MAX_COMMANDS) commands.add(command);
      if (runOn.toLowerCase() !== "folderopen") continue;
      for (const target of targetsOf(next)) if (!seen.has(target) && seen.size < MAX_DEPENDENCIES) { seen.add(target); queue.push(target); }
    }
    const rank = (command: string): number => launcherIssues(command).some(issue => issue.severity === "high") ? 0 : NETWORK.test(command) ? 1 : 2;
    const unique = [...commands].map(command => [rank(command), command] as const).sort((a, b) => a[0] - b[0]).map(([, command]) => command);
    const top = unique.length ? rank(unique[0]!) : 2;
    const severity: AgentConfigSeverity = top < 2 ? "high" : "medium";
    const label = labelOf(task);
    const name = label ? `"${label}"` : "without a label";
    const detail = top === 0 ? "has a command that looks like it pipes a download into a shell" : top === 1 ? "has a command that looks like it uses the network" : "runs a command";
    let shown = "";
    let listed = 0;
    for (const command of unique) { const next = shown ? `${shown}; ${command}` : command; if (next.length > 300) { if (!shown) { shown = `${command.slice(0, 297)}...`; listed = 1; } break; } shown = next; listed++; }
    const more = unique.length - listed;
    const message = `Task ${name} runs ${when}${shown ? ` and ${detail}: ${shown.length > 160 ? `${shown.slice(0, 157)}...` : shown}${more > 0 ? ` (and ${more} more)` : ""}` : "."}`;
    found.push(finding("agent-config/auto-run-task", file, lineOf(text, task, where, runOn), shown || `runOn: ${runOn}`, message, { severity }));
  }
  return found;
}
