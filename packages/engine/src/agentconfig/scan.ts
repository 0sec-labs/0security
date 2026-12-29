/**
 * Reads the files AI coding tools take instructions and configuration from, as text, and reports what could steer or endanger an agent.
 * Nothing is executed, imported or downloaded, there is no model call and no network use, and the walk stays inside the folder.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync } from "node:fs";
import { join, parse, resolve, sep } from "node:path";
import { AGENT_MARKDOWN, scanAgentMarkdown } from "./frontmatter.js";
import { scanInjection } from "./injection.js";
import { extractMcpServers, scanMcp } from "./mcp.js";
import type { AgentConfigFinding } from "./rules.js";
import { scanAllowedTools, scanSettings } from "./settings.js";
import { scanTasks, TASKS_FILE } from "./tasks.js";
import { parseSimpleToml } from "./toml.js";
import { scanHiddenUnicode } from "./unicode.js";
import { finding, isObject, MAX_FINDINGS_PER_FILE, parseJsonc } from "./util.js";
import { scanZedLanguageServers, ZED_SETTINGS } from "./zed.js";

export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_ENTRIES = 60_000;
export const MAX_FILES = 1500;
/** The most bytes read from all files in one scan. */
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 14;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "target", "vendor", ".venv", "venv", "__pycache__", ".next", ".turbo", "coverage", ".cache", ".tox", "bower_components", ".gradle", ".idea"]);
const TOOL_DIRS = /^\.(?:cursor|claude|gemini|codex|windsurf|continue|github|vscode|clinerules|roo|kiro|amazonq|devin|zed)$/i;
/** Config subfolders of a tool folder; a scan that starts below one of them is read as part of that tool folder. */
const TOOL_SUBDIRS = /^(?:agents|skills|commands|rules|rules-[^/]+|prompts|instructions|hooks|steering|specs|workflows|copilot|mcp|mcpservers|assistants|extensions|settings|cli-agents)$/i;
const TEXT = /\.(?:md|mdc|markdown|txt|json|jsonc|toml|ya?ml)$/i;

/** Paths (lowercase, forward slashes) of the files agents read. Matched anywhere in the tree, so a monorepo's nested files count. */
const AGENT_FILES: RegExp[] = [
  /(?:^|\/)(?:claude|agents?|gemini)\.md$/, /(?:^|\/)claude\.local\.md$/, /(?:^|\/)\.cursorrules$/, /(?:^|\/)\.clinerules(?:\/.+)?$/, /(?:^|\/)opencode\.jsonc?$/,
  /(?:^|\/)\.cursor\/(?:rules\/.+|mcp\.json|cli\.json|hooks\.json)$/,
  /(?:^|\/)\.github\/(?:copilot-instructions\.md|instructions\/.+|prompts\/.+|agents\/.+|hooks\/[^/]+\.json|copilot\/settings(?:\.local)?\.json)$/,
  /(?:^|\/)\.claude\/(?:settings(?:\.local)?\.json|commands\/.+|agents\/.+|skills\/.+)$/,
  /(?:^|\/)\.(?:gemini|codex|windsurf|continue)\/.+/,
  // Devin Desktop (formerly Windsurf) reads .devin/rules/ and imports the legacy root .windsurfrules; Roo Code reads
  // .roo/rules*/, .roomodes, the fallback .roorules and .roorules-{mode} files and a root AGENT.md; Kiro reads .kiro/;
  // Amazon Q reads .amazonq/ (each the project location its own documentation gives).
  /(?:^|\/)\.windsurfrules$/, /(?:^|\/)\.devin\/rules\/.+/, /(?:^|\/)\.roomodes$/, /(?:^|\/)\.roorules(?:-[^/]+)?$/, /(?:^|\/)\.(?:roo|kiro|amazonq)\/.+/,
  // Zed reads MCP servers and language server settings from .zed/settings.json, and a root .rules file as instructions.
  /(?:^|\/)\.zed\/settings\.json$/, /(?:^|\/)\.rules$/,
  /(?:^|\/)\.vscode\/(?:mcp|settings|tasks)\.json$/, /(?:^|\/)\.?mcp\.json$/, /(?:^|\/)skill\.md$/, /(?:^|\/)skills\/[^/]+\/.+\.md$/,
];
export const isAgentFile = (rel: string): boolean => AGENT_FILES.some(pattern => pattern.test(rel.toLowerCase())) && (TEXT.test(rel) || !/[^.]\.[a-z0-9]+$/i.test(rel.split("/").pop()!));

export interface ScanOptions {
  /** Hosts a remote MCP server may use; `*.example.com` allows subdomains. */
  allowHosts?: readonly string[];
  maxFileBytes?: number;
  /** Stop reading once this many bytes have been read in total (default 64 MiB). */
  maxTotalBytes?: number;
}
export interface SkippedFile { file: string; reason: "too-large" | "symlink" | "hardlinked" | "not-a-regular-file" | "unreadable" | "not-valid-json" | "budget" | "yaml-traversal-limit" }
export interface AgentConfigReport {
  root: string;
  filesScanned: string[];
  findings: AgentConfigFinding[];
  skipped: SkippedFile[];
  /** True when the walk stopped at a limit, so some files were not looked at. */
  truncated: boolean;
}

/** UTF-16 files (with a byte order mark) are decoded as UTF-16, because a tool may read them that way; everything else is UTF-8. */
export function decodeText(buffer: Buffer): string {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString("utf16le");
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) { const swapped = Buffer.from(buffer.subarray(2)); swapped.swap16(); return swapped.toString("utf16le"); }
  return buffer.toString("utf8");
}

/** Opens without following a symbolic link, checks the open descriptor (not the path), and reads at most the limit. A FIFO or device is never read. */
function readText(path: string, limit: number): { text: string; bytes: number } | { reason: SkippedFile["reason"] } {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile()) return { reason: "not-a-regular-file" };
    if (info.nlink > 1) return { reason: "hardlinked" };
    if (info.size > limit) return { reason: "too-large" };
    const buffer = Buffer.alloc(info.size);
    let read = 0;
    while (read < info.size) { const n = readSync(fd, buffer, read, info.size - read, read); if (n <= 0) break; read += n; }
    return { text: decodeText(buffer.subarray(0, read)), bytes: read };
  } catch { return { reason: "unreadable" }; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ } }
}

/** Analyses one file's text. Pure: the same text and path give the same findings. */
export function scanText(rel: string, text: string, options: Pick<ScanOptions, "allowHosts"> & { /** The path that says which tool reads the file, when rel is only its name. */ kindPath?: string } = {}): { findings: AgentConfigFinding[]; invalidJson: boolean; yamlTraversalLimited?: true } {
  // concat, not push(...list): a file can make a scanner return more findings than a call takes arguments.
  // Keep structured findings ahead of heuristic injection-phrase matches so comment floods cannot evict high-severity rules.
  let findings: AgentConfigFinding[] = [...scanHiddenUnicode(rel, text)];
  const lower = rel.toLowerCase();
  let invalidJson = false;
  let yamlTraversalLimited = false;
  if (/\.(?:json|jsonc)$/.test(lower) || /\.toml$/.test(lower)) {
    const parsed = lower.endsWith(".toml") ? parseSimpleToml(text) : parseJsonc(text);
    if (parsed === undefined) invalidJson = true;
    else if (ZED_SETTINGS.test(options.kindPath ?? rel)) {
      const servers = extractMcpServers({ mcpServers: isObject(parsed) ? parsed.context_servers : undefined });
      findings = findings.concat(scanZedLanguageServers(rel, text, parsed), scanMcp(rel, text, servers, {
        ...(options.allowHosts ? { allowHosts: options.allowHosts } : {}),
        starts: "when Zed opens this project, once you trust it",
        skipDisabledRuntimeChecks: true,
      }));
    } else {
      if (TASKS_FILE.test(options.kindPath ?? rel)) findings = findings.concat(scanTasks(rel, text, parsed));
      findings = findings.concat(scanSettings(rel, text, parsed, options.kindPath, options.allowHosts), scanMcp(rel, text, extractMcpServers(parsed), options.allowHosts ? { allowHosts: options.allowHosts } : {}));
    }
  } else if (/\.(?:md|mdc|markdown)$/.test(lower)) {
    findings = findings.concat(scanAllowedTools(rel, text));
    const kindPath = options.kindPath ?? rel;
    if (AGENT_MARKDOWN.test(kindPath)) findings = findings.concat(scanAgentMarkdown(rel, text, kindPath, options.allowHosts, () => { yamlTraversalLimited = true; }));
  }
  findings = findings.concat(scanInjection(rel, text, options.kindPath).slice(0, 50));
  return { findings: findings.slice(0, MAX_FINDINGS_PER_FILE), invalidJson, ...(yamlTraversalLimited ? { yamlTraversalLimited: true } : {}) };
}

const order = (a: AgentConfigFinding, b: AgentConfigFinding): number => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : a.message < b.message ? -1 : a.message > b.message ? 1 : 0));

export function scanAgentConfig(path: string, options: ScanOptions = {}): AgentConfigReport {
  const limit = options.maxFileBytes ?? MAX_FILE_BYTES;
  const start = resolve(path);
  const report: AgentConfigReport = { root: start, filesScanned: [], findings: [], skipped: [], truncated: false };
  let total = 0;
  const analyse = (real: string, rel: string, kindPath = rel): void => {
    if (total >= (options.maxTotalBytes ?? MAX_TOTAL_BYTES)) { report.truncated = true; report.skipped.push({ file: rel, reason: "budget" }); return; }
    const got = readText(real, limit);
    if ("reason" in got) { report.skipped.push({ file: rel, reason: got.reason }); return; }
    total += got.bytes;
    const { findings, invalidJson, yamlTraversalLimited } = scanText(rel, got.text, { ...(options.allowHosts ? { allowHosts: options.allowHosts } : {}), kindPath });
    report.filesScanned.push(rel);
    report.findings.push(...findings);
    if (invalidJson) report.skipped.push({ file: rel, reason: "not-valid-json" });
    if (yamlTraversalLimited) report.skipped.push({ file: rel, reason: "yaml-traversal-limit" });
  };
  const symlink = (rel: string): void => {
    report.skipped.push({ file: rel, reason: "symlink" });
    report.findings.push(finding("agent-config/symlinked-config", rel, 1, "", `${rel} is a symbolic link, so it was not read.`));
  };
  const first = lstatSync(start);
  if (first.isSymbolicLink()) { symlink(start.split(sep).pop()!); return report; }
  if (first.isFile()) {
    // When a file is named directly its displayed name is only the basename, but its parent directories identify the tool.
    analyse(start, start.split(sep).pop()!, start.split(sep).join("/"));
    report.findings.sort(order);
    return report;
  }
  const root = realpathSync(start);
  report.root = root;
  // A scan started inside a tool folder (`.claude`, `.github/agents`, `.claude/skills/x`) reads its files as they sit in the
  // repository: the path from the tool folder down is put in front of each relative path when deciding what a file is.
  // Only a tool folder itself, or a path through one of its config subfolders, counts, so ~/.codex/projects/app or
  // ~/.vscode/extensions/x is read as an ordinary folder. A git repository (a .git folder, or a .git file in a worktree)
  // is a boundary: a checkout below the tool folder, or one that is itself named .github, is read as before.
  const { root: fsRoot } = parse(root);
  const parts = root.slice(fsRoot.length).split(sep).filter(Boolean);
  const candidates = parts.flatMap((part, index) => TOOL_DIRS.test(part) && (index === parts.length - 1 || TOOL_SUBDIRS.test(parts[index + 1]!)) ? [index] : []);
  const prefixes: string[] = [];
  for (let index = parts.length - 1; candidates.length && index >= candidates[0]!; index--) {
    if (existsSync(join(fsRoot, ...parts.slice(0, index + 1), ".git"))) break;
    if (candidates.includes(index)) prefixes.push(`${parts.slice(index).join("/")}/`);
  }
  const hasToolFolder = (path: string): boolean => path.split("/").some(part => TOOL_DIRS.test(part));
  // An explicit tool path inside the scan root takes precedence over a prefix inherited from outside it.
  const agentKindPath = (rel: string): string | undefined => {
    const relativeAgentFile = isAgentFile(rel);
    if (relativeAgentFile && hasToolFolder(rel)) return rel;
    const prefix = prefixes.findLast(candidate => isAgentFile(candidate + rel));
    if (prefix !== undefined) return prefix + rel;
    return relativeAgentFile ? rel : undefined;
  };
  const inTool = (rel: string): boolean => [...prefixes, ""].some(prefix => hasToolFolder(prefix + rel));
  let entries = 0;
  const walk = (dir: string, base: string, depth: number): void => {
    if (report.truncated) return;
    // The folder must still be where the walk thinks it is: a folder swapped for a link after the check is not entered.
    try { if (realpathSync(dir) !== (base ? join(root, ...base.split("/")) : root)) return; } catch { return; }
    // Read entries one at a time so a folder with millions of files cannot be loaded whole.
    const names: string[] = [];
    try {
      const handle = opendirSync(dir);
      try { for (let entry = handle.readSync(); entry; entry = handle.readSync()) { if (++entries > MAX_ENTRIES) { report.truncated = true; break; } names.push(entry.name); } } finally { handle.closeSync(); }
    } catch { return; }
    names.sort();
    for (const name of names) {
      if (report.filesScanned.length + report.skipped.length >= MAX_FILES) { report.truncated = true; return; }
      const full = join(dir, name);
      const rel = base ? `${base}/${name}` : name;
      let info;
      try { info = lstatSync(full); } catch { continue; }
      if (info.isSymbolicLink()) { if (inTool(rel) || agentKindPath(rel) !== undefined) symlink(rel); continue; }
      if (info.isDirectory()) {
        // Claude Code, Kiro and GitHub Copilot read agent definitions in any subfolder of their agents folder, even one named build or dist.
        const agents = [...prefixes, ""].some(prefix => /(?:^|\/)\.(?:claude|kiro|github)\/agents(?:\/|$)/i.test(prefix + (base ? `${base}/` : "")));
        if ((!agents && (SKIP_DIRS.has(name) || name.startsWith(".venv"))) || depth >= MAX_DEPTH) continue;
        walk(full, rel, depth + 1);
      } else {
        const kindPath = agentKindPath(rel);
        if (kindPath === undefined) continue;
        if (info.isFile()) analyse(full, rel, kindPath);
        else report.skipped.push({ file: rel, reason: "not-a-regular-file" });
      }
    }
  };
  walk(root, "", 0);
  report.findings.sort(order);
  return report;
}
