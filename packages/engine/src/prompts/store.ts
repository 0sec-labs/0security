/**
 * The prompt folder: `prompts/<name>.yaml` (the working copy) and `prompts/.versions/<name>.jsonl`, an append-only log of the versions
 * recorded and of every label move. Both are plain text meant to be committed, so git holds the history too and a review shows
 * exactly which version a label now points at. Nothing here talks to a network.
 *
 * A version is recorded only when someone asks (`prompts commit`, or `prompts label` on the working copy). Reading never writes.
 */
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync, type Stats } from "node:fs";
import { basename, extname, join } from "node:path";
import { parsePromptRef, parsePromptText, PROMPT_LABEL, PROMPT_NAME, PromptError, promptContent, promptVersion, shortVersion, validatePromptDocument, type PromptContent, type PromptFile, type PromptRef } from "./file.js";

export const VERSIONS_DIR = ".versions";
const MAX_FILE = 256 * 1024;
const MAX_LOG = 16 * 1024 * 1024;
const MAX_BY = 120;

export interface VersionEvent { type: "version"; version: string; at: string; by?: string; content: PromptContent; description?: string }
export interface LabelEvent { type: "label"; label: string; version: string; previous: string | null; at: string; by?: string; note?: string }
export type PromptEvent = VersionEvent | LabelEvent;

export interface PromptHistory { events: PromptEvent[]; versions: VersionEvent[]; labels: Record<string, string>; skippedLines: number }

export interface ResolvedPrompt {
  name: string;
  /** Full version hash. */
  version: string;
  content: PromptContent;
  description?: string;
  /** Where the content came from: the working file or the version log. */
  source: "file" | "log";
  label?: string;
}

export interface PromptSummary {
  name: string;
  description?: string;
  /** Version of the working file, or undefined when the file is missing or invalid. */
  current?: string;
  /** True when the working file's version is in the log. */
  recorded: boolean;
  versions: number;
  labels: Record<string, string>;
  problems?: string[];
}

export class PromptStoreError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) { super(message); this.name = "PromptStoreError"; }
}

const clean = (by: string | undefined): string | undefined => {
  const value = by?.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, MAX_BY);
  return value || undefined;
};

function isVersionEvent(value: unknown): value is VersionEvent {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>; const c = v["content"] as Record<string, unknown> | undefined;
  return v["type"] === "version" && typeof v["version"] === "string" && /^[0-9a-f]{64}$/.test(v["version"]) && typeof v["at"] === "string"
    && typeof c === "object" && c !== null && typeof c["template"] === "string" && Array.isArray(c["variables"]);
}
function isLabelEvent(value: unknown): value is LabelEvent {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return v["type"] === "label" && typeof v["label"] === "string" && PROMPT_LABEL.test(v["label"]) && typeof v["version"] === "string" && /^[0-9a-f]{64}$/.test(v["version"])
    && (v["previous"] === null || (typeof v["previous"] === "string" && /^[0-9a-f]{64}$/.test(v["previous"]))) && typeof v["at"] === "string";
}

/** lstat that answers undefined for a missing path. A symbolic link is reported as one, never followed (a dangling one too). */
function lstatOf(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export class PromptStore {
  constructor(readonly dir: string, private readonly now: () => Date = () => new Date()) {}

  private filePath(name: string): string | undefined {
    for (const ext of [".yaml", ".yml"]) { const path = join(this.dir, `${name}${ext}`); if (lstatOf(path)) return path; }
    return undefined;
  }
  private logPath(name: string): string { return join(this.dir, VERSIONS_DIR, `${name}.jsonl`); }
  private checkName(name: string): void { if (!PROMPT_NAME.test(name)) throw new PromptStoreError(`'${name.slice(0, 64)}' is not a prompt name (lower-case letters, digits, '-' and '_')`); }

  /** Names of every prompt that has a working file or a version log, sorted. */
  names(): string[] {
    const names = new Set<string>();
    if (existsSync(this.dir)) for (const entry of readdirSync(this.dir)) {
      const ext = extname(entry); const name = basename(entry, ext);
      if ((ext === ".yaml" || ext === ".yml") && PROMPT_NAME.test(name)) names.add(name);
    }
    const logs = join(this.dir, VERSIONS_DIR);
    if (lstatOf(logs)?.isDirectory()) for (const entry of readdirSync(logs)) if (entry.endsWith(".jsonl") && PROMPT_NAME.test(entry.slice(0, -6))) names.add(entry.slice(0, -6));
    return [...names].sort();
  }

  /** The working file, parsed. Throws PromptStoreError (404) when it is missing, or PromptError when it is invalid. */
  readFile(name: string): PromptFile {
    this.checkName(name);
    const path = this.filePath(name);
    if (!path) throw new PromptStoreError(`prompt '${name}' has no file ${name}.yaml in ${this.dir}`, 404);
    const stat = lstatSync(path);
    if (!stat.isFile()) throw new PromptStoreError(`${basename(path)} is not a regular file`);
    if (stat.size > MAX_FILE) throw new PromptStoreError(`${basename(path)} is larger than ${MAX_FILE / 1024} KiB`);
    return parsePromptText(readFileSync(path, "utf8"), name);
  }

  history(name: string): PromptHistory {
    this.checkName(name);
    const path = this.logPath(name);
    const events: PromptEvent[] = []; let skippedLines = 0;
    const stat = lstatOf(path);
    if (stat && !stat.isFile()) throw new PromptStoreError(`${VERSIONS_DIR}/${name}.jsonl is not a regular file`);
    if (stat) {
      if (stat.size > MAX_LOG) throw new PromptStoreError(`the version log of '${name}' is larger than ${MAX_LOG / 1024 / 1024} MiB`);
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        let value: unknown; try { value = JSON.parse(line); } catch { skippedLines++; continue; }
        if (isVersionEvent(value) || isLabelEvent(value)) events.push(value); else skippedLines++;
      }
    }
    const versions: VersionEvent[] = []; const seen = new Set<string>(); const labels: Record<string, string> = {};
    for (const event of events) {
      if (event.type === "version") { if (!seen.has(event.version)) { seen.add(event.version); versions.push(event); } }
      else if (seen.has(event.version)) labels[event.label] = event.version;
    }
    return { events, versions, labels, skippedLines };
  }

  private append(name: string, event: PromptEvent): void {
    // Neither the folder nor the log may be a symbolic link, also a dangling one: a write must never land outside the prompt folder.
    const dir = join(this.dir, VERSIONS_DIR);
    const dirStat = lstatOf(dir);
    if (dirStat && !dirStat.isDirectory()) throw new PromptStoreError(`${VERSIONS_DIR} must be a folder, not a symbolic link`);
    if (!dirStat) mkdirSync(dir, { recursive: true });
    const path = this.logPath(name);
    const stat = lstatOf(path);
    if (stat && !stat.isFile()) throw new PromptStoreError(`${VERSIONS_DIR}/${name}.jsonl is not a regular file`);
    let fd: number;
    try { fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o644); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new PromptStoreError(`${VERSIONS_DIR}/${name}.jsonl is not a regular file`); throw error; }
    try { writeSync(fd, `${JSON.stringify(event)}\n`); } finally { closeSync(fd); }
  }

  /** Records the working file as a version when it is not in the log yet. */
  commit(name: string, by?: string): { version: string; created: boolean } {
    return this.record(name, this.readFile(name), by);
  }

  /** Record a reviewed template separately, preserving the original variables, model and settings. */
  recordCandidate(name: string, sourceVersion: string, template: string, by?: string): { version: string; created: boolean } {
    if (!PROMPT_NAME.test(name) || !/^[0-9a-f]{64}$/.test(sourceVersion)) throw new PromptStoreError("Expected a prompt name and full source version.", 400);
    const source = this.resolve(`${name}@${sourceVersion}`);
    if (promptVersion(source.content) !== sourceVersion) throw new PromptStoreError("Source content no longer matches its version.", 409);
    const { prompt, problems } = validatePromptDocument({ ...source.content, template }, name);
    if (!prompt || problems.length) throw new PromptError(problems);
    return this.record(name, prompt, by);
  }

  private record(name: string, prompt: PromptFile, by?: string): { version: string; created: boolean } {
    const version = promptVersion(prompt);
    if (this.history(name).versions.some(v => v.version === version)) return { version, created: false };
    const who = clean(by);
    this.append(name, { type: "version", version, at: this.now().toISOString(), ...(who ? { by: who } : {}), content: promptContent(prompt), ...(prompt.description ? { description: prompt.description } : {}) });
    return { version, created: true };
  }

  /** Finds the one recorded version a prefix names, or the working file's when it matches. */
  private findVersion(name: string, prefix: string, history: PromptHistory): { version: string; content: PromptContent; description?: string; source: "file" | "log" } {
    const matches = history.versions.filter(v => v.version.startsWith(prefix));
    if (matches.length > 1) throw new PromptStoreError(`version '${prefix}' of '${name}' is ambiguous; give more characters`, 409);
    if (matches.length === 1) { const m = matches[0]!; return { version: m.version, content: m.content, ...(m.description ? { description: m.description } : {}), source: "log" }; }
    let file: PromptFile | undefined; try { file = this.readFile(name); } catch { file = undefined; }
    if (file) { const version = promptVersion(file); if (version.startsWith(prefix)) return { version, content: promptContent(file), ...(file.description ? { description: file.description } : {}), source: "file" }; }
    throw new PromptStoreError(`'${name}' has no version ${prefix}`, 404);
  }

  /** Resolves `name`, `name@version` or `name:label` (a string or a parsed reference). */
  resolve(reference: string | PromptRef): ResolvedPrompt {
    const ref = typeof reference === "string" ? parsePromptRef(reference) : reference;
    if (typeof ref === "string") throw new PromptStoreError(ref);
    this.checkName(ref.name);
    if (ref.kind === "current") {
      const file = this.readFile(ref.name);
      return { name: ref.name, version: promptVersion(file), content: promptContent(file), ...(file.description ? { description: file.description } : {}), source: "file" };
    }
    const history = this.history(ref.name);
    if (ref.kind === "version") return { name: ref.name, ...this.findVersion(ref.name, ref.version, history) };
    const version = history.labels[ref.label];
    if (!version) throw new PromptStoreError(`'${ref.name}' has no label '${ref.label}'`, 404);
    const found = history.versions.find(v => v.version === version)!;
    return { name: ref.name, version, content: found.content, ...(found.description ? { description: found.description } : {}), source: "log", label: ref.label };
  }

  /**
   * Points `label` at a version: a recorded version prefix, or `current` (the working file, recorded first when needed).
   * Returns the version and the one the label pointed at before (null for a new label).
   */
  setLabel(name: string, version: string, label: string, by?: string, note?: string): { version: string; previous: string | null; changed: boolean } {
    this.checkName(name);
    if (!PROMPT_LABEL.test(label)) throw new PromptStoreError("a label is a lower-case word of letters, digits, '-' and '_' (at most 32)");
    let target: string;
    if (version === "current") target = this.commit(name, by).version;
    else {
      if (!/^[0-9a-f]{4,64}$/.test(version)) throw new PromptStoreError("a version is 4 to 64 hex characters, or 'current'");
      const found = this.findVersion(name, version, this.history(name));
      target = found.source === "file" ? this.commit(name, by).version : found.version;
    }
    const previous = this.history(name).labels[label] ?? null;
    if (previous === target) return { version: target, previous, changed: false };
    const who = clean(by);
    this.append(name, { type: "label", label, version: target, previous, at: this.now().toISOString(), ...(who ? { by: who } : {}), ...(note ? { note: note.slice(0, 200) } : {}) });
    return { version: target, previous, changed: true };
  }

  /** Moves `label` back to the version it pointed at before its last move. */
  rollback(name: string, label: string, by?: string): { version: string; previous: string } {
    this.checkName(name);
    const moves = this.history(name).events.filter((e): e is LabelEvent => e.type === "label" && e.label === label);
    const last = moves.at(-1);
    if (!last) throw new PromptStoreError(`'${name}' has no label '${label}'`, 404);
    if (!last.previous) throw new PromptStoreError(`label '${label}' of '${name}' has no earlier version to go back to`, 409);
    const moved = this.setLabel(name, last.previous, label, by, `rollback from ${shortVersion(last.version)}`);
    return { version: moved.version, previous: last.version };
  }

  summary(name: string): PromptSummary {
    let current: string | undefined; let description: string | undefined; let problems: string[] | undefined;
    try { const file = this.readFile(name); current = promptVersion(file); description = file.description; }
    catch (error) {
      if (error instanceof PromptError) problems = error.problems;
      else if (!(error instanceof PromptStoreError && error.status === 404)) problems = [error instanceof Error ? error.message : String(error)];
    }
    const history = this.history(name);
    return { name, ...(description ? { description } : {}), ...(current ? { current } : {}), recorded: Boolean(current && history.versions.some(v => v.version === current)), versions: history.versions.length, labels: history.labels, ...(problems ? { problems } : {}) };
  }

  list(): PromptSummary[] { return this.names().map(name => this.summary(name)); }
}
