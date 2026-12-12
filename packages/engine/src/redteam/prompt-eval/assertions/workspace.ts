/**
 * The workspace an `agent-rubric` grader inspects. The folder is read once, before grading, into an in-memory copy with size, count and
 * depth limits; symlinks are skipped and never followed, and `.git` and `node_modules` are left out. The grader's three tools (list_dir,
 * read_file, grep) only look things up in that copy: there is no tool that writes, runs a command or opens a connection, and no path a
 * tool takes ever reaches the disk, so a `..` or an absolute path in a tool call can name nothing outside the copy.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

export const WORKSPACE_LIMITS = {
  /** Most files kept; the rest are left out and the snapshot says so. */
  files: 2000,
  /** A larger file is listed with its size but its text is not kept. */
  fileBytes: 256 * 1024,
  /** All kept text together. */
  totalBytes: 8 * 1024 * 1024,
  /** Folder levels below the workspace root. */
  depth: 16,
} as const;
/** Folders never copied: version-control data and installed packages. */
export const WORKSPACE_SKIPPED = [".git", "node_modules"] as const;

export interface WorkspaceFile { size: number; /** The text, when the file is small enough and not binary. */ text?: string; skipped?: "binary" | "too large" | "over the limit" }
export interface WorkspaceSnapshot {
  /** The workspace as the config names it, for messages. */
  label: string;
  /** Files by path relative to the root, with `/` separators. */
  files: Map<string, WorkspaceFile>;
  /** Folders by relative path; "" is the root. */
  dirs: Set<string>;
  /** Why some content was left out, when it was. */
  notes: string[];
}
export class WorkspaceError extends Error {}
const fail = (message: string): never => { throw new WorkspaceError(message); };

/** Resolves `path` (relative to `baseDir`, no `..`, no symlinks on the way) to a folder inside `baseDir`. `.` is `baseDir` itself. */
export function confineWorkspacePath(path: string, baseDir: string): string {
  if (typeof path !== "string" || !path.trim()) return fail("workspace: path is empty");
  if (path.includes("\0")) return fail("workspace: path has a NUL byte");
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.startsWith("~")) return fail("workspace: path must be relative to the config directory");
  const parts = path.split(/[\\/]+/).filter(part => part && part !== ".");
  if (parts.some(part => part === "..")) return fail("workspace: path must not contain '..'");
  const root = resolve(baseDir);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    let info;
    try { info = lstatSync(current); } catch { return fail(`workspace: ${path} does not exist`); }
    if (info.isSymbolicLink()) return fail("workspace: symlinks are not allowed in the path");
    if (!info.isDirectory()) return fail(`workspace: ${path} is not a folder`);
  }
  if (current !== root && !current.startsWith(root + sep)) return fail("workspace: path leaves the config directory");
  return current;
}

/** Reads the folder at `path` (relative to `baseDir`) into a snapshot. Throws WorkspaceError on a bad path. */
export function loadWorkspace(path: string, baseDir: string, limits: Partial<typeof WORKSPACE_LIMITS> = {}): WorkspaceSnapshot {
  const max = { ...WORKSPACE_LIMITS, ...limits };
  const root = confineWorkspacePath(path, baseDir);
  const snapshot: WorkspaceSnapshot = { label: path, files: new Map(), dirs: new Set([""]), notes: [] };
  let total = 0, count = 0, deep = false, symlinks = 0;
  const walk = (dir: string, rel: string, depth: number): void => {
    let names: string[];
    try { names = readdirSync(dir).sort(); } catch { snapshot.notes.push(`could not list ${rel || "."}`); return; }
    for (const name of names) {
      const full = join(dir, name), relPath = rel ? `${rel}/${name}` : name;
      let info;
      try { info = lstatSync(full); } catch { continue; }
      if (info.isSymbolicLink()) { symlinks++; continue; }
      if (info.isDirectory()) {
        if ((WORKSPACE_SKIPPED as readonly string[]).includes(name)) continue;
        if (depth >= max.depth) { deep = true; continue; }
        snapshot.dirs.add(relPath);
        walk(full, relPath, depth + 1);
        continue;
      }
      if (!info.isFile()) continue;
      if (count >= max.files) { snapshot.files.set(relPath, { size: info.size, skipped: "over the limit" }); continue; }
      count++;
      if (info.size > max.fileBytes) { snapshot.files.set(relPath, { size: info.size, skipped: "too large" }); continue; }
      if (total + info.size > max.totalBytes) { snapshot.files.set(relPath, { size: info.size, skipped: "over the limit" }); continue; }
      let buffer: Buffer;
      try { buffer = readFileSync(full); } catch { continue; }
      if (buffer.includes(0)) { snapshot.files.set(relPath, { size: info.size, skipped: "binary" }); continue; }
      total += buffer.length;
      snapshot.files.set(relPath, { size: info.size, text: buffer.toString("utf8") });
    }
  };
  walk(root, "", 0);
  if (count >= max.files) snapshot.notes.push(`only the first ${max.files} files were copied`);
  if (deep) snapshot.notes.push(`folders deeper than ${max.depth} levels were left out`);
  if (symlinks) snapshot.notes.push(`${symlinks} symlink${symlinks === 1 ? " was" : "s were"} skipped`);
  return snapshot;
}

/** Builds a snapshot from text, for tests and for callers that already hold the artifacts. */
export function snapshotFromFiles(files: Readonly<Record<string, string>>, label = "workspace"): WorkspaceSnapshot {
  const snapshot: WorkspaceSnapshot = { label, files: new Map(), dirs: new Set([""]), notes: [] };
  for (const [path, text] of Object.entries(files)) {
    const rel = normalisePath(path);
    if (rel === undefined || !rel) continue;
    snapshot.files.set(rel, { size: Buffer.byteLength(text), text });
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) snapshot.dirs.add(parts.slice(0, i).join("/"));
  }
  return snapshot;
}

/** A tool path as a key of the snapshot: `/` separators, no leading `./` or `/`. Undefined when it holds `..` (never allowed). "" is the root. */
export function normalisePath(path: string): string | undefined {
  const parts = path.split(/[\\/]+/).filter(part => part && part !== ".");
  return parts.some(part => part === "..") ? undefined : parts.join("/");
}

/** Tool calls an agent-rubric grader may make: the default and the most a check may allow. */
export const AGENT_STEPS_DEFAULT = 8;
export const AGENT_STEPS_MAX = 30;
export const TOOL_LIMITS = { entries: 200, lines: 200, chars: 12_000, matches: 50, snippet: 200, needle: 200 } as const;
export const AGENT_TOOL_NAMES = ["list_dir", "read_file", "grep"] as const;
export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const optionalText = (args: Record<string, unknown>, name: string): string | undefined => typeof args[name] === "string" ? args[name] : undefined;
const whole = (value: unknown): number | undefined => typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

/** Runs one read-only tool over the snapshot. Never throws; a bad call returns a plain error text for the grader to read. */
export function runAgentTool(snapshot: WorkspaceSnapshot, tool: string, rawArgs: unknown): string {
  const args = isObject(rawArgs) ? rawArgs : {};
  if (tool === "list_dir") {
    const dir = normalisePath(optionalText(args, "path") ?? "");
    if (dir === undefined) return "error: paths must not contain '..'";
    if (!snapshot.dirs.has(dir)) return `error: no folder ${dir || "."}`;
    const prefix = dir ? `${dir}/` : "";
    const entries: string[] = [];
    for (const sub of snapshot.dirs) if (sub && sub.startsWith(prefix) && !sub.slice(prefix.length).includes("/")) entries.push(`${sub.slice(prefix.length)}/`);
    for (const [path, file] of snapshot.files) if (path.startsWith(prefix) && !path.slice(prefix.length).includes("/")) entries.push(`${path.slice(prefix.length)} (${file.size} bytes${file.skipped ? `, ${file.skipped}, not readable` : ""})`);
    entries.sort();
    if (!entries.length) return `${dir || "."} is empty`;
    const shown = entries.slice(0, TOOL_LIMITS.entries);
    return `${dir || "."}:\n${shown.join("\n")}${entries.length > shown.length ? `\n(${entries.length - shown.length} more not shown)` : ""}`;
  }
  if (tool === "read_file") {
    const path = normalisePath(optionalText(args, "path") ?? "");
    if (path === undefined) return "error: paths must not contain '..'";
    const file = snapshot.files.get(path);
    if (!file) return `error: no file ${path || "(empty path)"}`;
    if (file.text === undefined) return `error: ${path} is ${file.skipped ?? "not readable"} (${file.size} bytes)`;
    const lines = file.text.split(/\r?\n/);
    const start = Math.min(whole(args["start_line"]) ?? 1, lines.length);
    const end = Math.min(whole(args["end_line"]) ?? start + TOOL_LIMITS.lines - 1, start + TOOL_LIMITS.lines - 1, lines.length);
    let out = `${path} lines ${start}-${end} of ${lines.length}:\n`;
    for (let i = start; i <= end; i++) {
      const line = `${i}: ${lines[i - 1]}\n`;
      if (out.length + line.length > TOOL_LIMITS.chars) { out += `(cut at line ${i - 1}; ask for start_line ${i})\n`; break; }
      out += line;
    }
    return out.trimEnd();
  }
  if (tool === "grep") {
    // A plain substring, not a pattern: the grader's text cannot make the search slow.
    const needle = optionalText(args, "text") ?? "";
    if (!needle || needle.length > TOOL_LIMITS.needle) return `error: text must be 1 to ${TOOL_LIMITS.needle} characters`;
    const where = normalisePath(optionalText(args, "path") ?? "");
    if (where === undefined) return "error: paths must not contain '..'";
    const ignoreCase = args["ignore_case"] === true;
    const want = ignoreCase ? needle.toLowerCase() : needle;
    const hits: string[] = [];
    let more = 0;
    for (const [path, file] of snapshot.files) {
      if (where && path !== where && !path.startsWith(`${where}/`)) continue;
      if (file.text === undefined) continue;
      file.text.split(/\r?\n/).forEach((line, i) => {
        if (!(ignoreCase ? line.toLowerCase() : line).includes(want)) return;
        if (hits.length >= TOOL_LIMITS.matches) { more++; return; }
        hits.push(`${path}:${i + 1}: ${line.trim().slice(0, TOOL_LIMITS.snippet)}`);
      });
    }
    if (!hits.length) return `no match for ${JSON.stringify(needle)}${where ? ` in ${where}` : ""}`;
    return `${hits.join("\n")}${more ? `\n(${more} more matches not shown)` : ""}`;
  }
  return `error: unknown tool ${tool.slice(0, 40)} (the tools are ${AGENT_TOOL_NAMES.join(", ")}; there is no shell, no network and no way to write)`;
}
