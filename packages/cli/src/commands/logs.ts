/**
 * `0 logs`: read the local debug logs that `0 redteam` and `0 eval` write under `~/.0/logs`.
 *
 *   0 logs                    print the newest log
 *   0 logs <file>             print one log by name (see --list)
 *   0 logs --list             list the logs, newest first
 *   0 logs -n 50 -g timeout   the last 50 lines that match a pattern
 *   0 logs --head 5 --level warn,error   the first 5 warnings or errors
 *   0 logs --follow           keep printing lines as they are written
 *   0 logs export             pack every log into a local .tar.gz for a bug report
 *
 * Everything stays on this machine: the logs are redacted when written and redacted again on export, and export only writes a file.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Command } from "commander";
import { debugLogDir, listDebugLogs, redactLogText, secretEnvValues, DEBUG_LOG_FILE_RE, DEBUG_LOG_MAX_FILES, type DebugLogFile } from "@0/engine";
import { tarGzArchive, type TarEntry } from "../utils/tar.js";
import { UsageError } from "./output.js";

/** The most log text one export packs; older logs past it are left out (and named in the output). */
export const EXPORT_MAX_BYTES = 64 * 1024 * 1024;

export interface LogsDeps {
  dir?: string;
  env?: NodeJS.ProcessEnv;
  out?: (text: string) => void;
  cwd?: string;
  now?: () => Date;
  signal?: AbortSignal;
}

export interface LogsOptions {
  list?: boolean;
  follow?: boolean;
  grep?: string;
  lines?: string;
  head?: string;
  level?: string;
  json?: boolean;
}

const logsDir = (deps: LogsDeps): string => deps.dir ?? debugLogDir((deps.env ?? process.env)["HOME"]);
const writer = (deps: LogsDeps) => deps.out ?? ((text: string) => { process.stdout.write(text.endsWith("\n") ? text : `${text}\n`); });

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A case-insensitive pattern from --grep; a bad regular expression is a usage error. */
export function grepPattern(pattern: string | undefined): RegExp | undefined {
  if (pattern === undefined) return undefined;
  try { return new RegExp(pattern, "i"); } catch (error) {
    throw new UsageError(`--grep: not a valid regular expression (${error instanceof Error ? error.message : String(error)}).`);
  }
}

function lineCount(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new UsageError("--lines takes a whole number of 1 or more.");
  return n;
}

/** The log a name picks (a file name from --list, never a path), or the newest log. */
export function pickLog(dir: string, file: string | undefined): DebugLogFile {
  const logs = listDebugLogs(dir);
  if (file === undefined) {
    const newest = logs.find((log) => log.name.endsWith(".log"));
    if (!newest) throw new UsageError(`No debug logs yet in ${dir}. \`0 redteam\` and \`0 eval\` write one per run.`);
    return newest;
  }
  if (basename(file) !== file || !DEBUG_LOG_FILE_RE.test(file)) throw new UsageError(`Give a log file name from \`0 logs --list\`, not a path: ${file}`);
  const found = logs.find((log) => log.name === file);
  if (!found) throw new UsageError(`No debug log named ${file} in ${dir}. See \`0 logs --list\`.`);
  return found;
}

const HEAD_LIMIT = 10_000;
const LEVELS = ["DEBUG", "INFO", "WARN", "ERROR"];

function logLevels(raw: string | undefined): Set<string> | undefined {
  if (raw === undefined) return undefined;
  const levels = raw.split(",").map(level => level.trim().toUpperCase());
  if (levels.some(level => !LEVELS.includes(level))) throw new UsageError("--level takes debug, info, warn or error, separated by commas.");
  return new Set(levels);
}

interface LineFilter { grep?: RegExp; levels?: ReadonlySet<string> }

function matches(line: string, filter: LineFilter): boolean {
  // The writer emits a timestamp and a padded severity. Ignore severity words in the message.
  if (filter.levels && !filter.levels.has(/^\S+\s+(\S+)/.exec(line)?.[1] ?? "")) return false;
  return !filter.grep || filter.grep.test(line);
}

/** Count matching entries, so unrelated lines do not consume the requested limit. */
export function selectLines(text: string, options: LineFilter & { lines?: number; head?: number }): string[] {
  const selected: string[] = [];
  const entries = text.split("\n");
  if (entries.at(-1) === "") entries.pop();
  for (const line of entries) {
    if (!matches(line, options)) continue;
    selected.push(line);
    if (selected.length === options.head) break;
  }
  return options.lines ? selected.slice(-options.lines) : selected;
}

/** Prints new lines appended to `path` until `signal` aborts. A rolled (shorter) file is read again from the start. */
export async function followLog(path: string, onLine: (line: string) => void, options: { signal: AbortSignal; from: number; intervalMs?: number }): Promise<void> {
  let offset = options.from;
  let pending = "";
  const poll = (): void => {
    let size: number;
    try { size = statSync(path).size; } catch { return; }
    if (size < offset) { offset = 0; pending = ""; }
    if (size === offset) return;
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(size - offset);
      const read = readSync(fd, buffer, 0, buffer.length, offset);
      offset += read;
      pending += buffer.subarray(0, read).toString("utf8");
    } finally { closeSync(fd); }
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  };
  await new Promise<void>((done) => {
    if (options.signal.aborted) return done();
    const timer = setInterval(poll, options.intervalMs ?? 500);
    options.signal.addEventListener("abort", () => { clearInterval(timer); poll(); done(); }, { once: true });
  });
}

export async function runLogs(file: string | undefined, options: LogsOptions, deps: LogsDeps = {}): Promise<void> {
  const dir = logsDir(deps);
  const out = writer(deps);
  const filter = { grep: grepPattern(options.grep), levels: logLevels(options.level) };
  let head: number | undefined;
  if (options.head !== undefined) {
    head = Number(options.head);
    if (!/^\d+$/.test(options.head) || head < 1 || head > HEAD_LIMIT) throw new UsageError(`--head takes a whole number from 1 to ${HEAD_LIMIT}.`);
    if (options.lines !== undefined || options.follow) throw new UsageError("--head cannot be combined with --lines or --follow.");
  }
  if (options.list && (head !== undefined || filter.levels)) throw new UsageError("--list shows files and cannot be combined with --head or --level.");
  const lines = lineCount(options.lines);
  if (options.list) {
    const logs = listDebugLogs(dir);
    if (options.json) { out(JSON.stringify(logs.map((log) => ({ name: log.name, path: log.path, size: log.size, modified: log.modified.toISOString() })), null, 2)); return; }
    if (!logs.length) { out(`No debug logs yet in ${dir}.`); return; }
    for (const log of logs) out(`${log.name}  ${formatSize(log.size).padStart(8)}  ${log.modified.toISOString()}`);
    return;
  }
  const log = pickLog(dir, file);
  const text = readFileSync(log.path, "utf8");
  const secrets = secretEnvValues(deps.env ?? process.env);
  const selected = selectLines(redactLogText(text, secrets), { ...filter, lines, head });
  if (selected.length) out(selected.join("\n"));
  if (!options.follow) return;
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  if (!deps.signal) process.once("SIGINT", stop);
  try {
    await followLog(log.path, (line) => {
      const clean = redactLogText(line, secrets);
      if (clean && matches(clean, filter)) out(clean);
    }, { signal: deps.signal ?? controller.signal, from: Buffer.byteLength(text) });
  } finally { if (!deps.signal) process.off("SIGINT", stop); }
}

export interface ExportOptions { output?: string; force?: boolean }

/** Packs the logs into a .tar.gz on disk and returns its path. Each file is redacted again on the way in. */
export function exportLogs(options: ExportOptions, deps: LogsDeps = {}): { path: string; files: string[]; skipped: string[] } {
  const dir = logsDir(deps);
  const env = deps.env ?? process.env;
  const logs = listDebugLogs(dir);
  if (!logs.length) throw new UsageError(`No debug logs yet in ${dir}; nothing to export.`);
  const stamp = (deps.now ?? (() => new Date()))().toISOString().replace(/[:.]/g, "-");
  const path = resolve(deps.cwd ?? process.cwd(), options.output ?? `0-logs-${stamp}.tar.gz`);
  if (existsSync(path) && !options.force) throw new UsageError(`${path} exists. Pass --force to replace it, or choose another --output.`);
  const secrets = secretEnvValues(env);
  const entries: TarEntry[] = [];
  const skipped: string[] = [];
  let total = 0;
  for (const log of logs) {
    if (total + log.size > EXPORT_MAX_BYTES) { skipped.push(log.name); continue; }
    total += log.size;
    const data = Buffer.from(redactLogText(readFileSync(log.path, "utf8"), secrets), "utf8");
    entries.push({ name: log.name, data, modified: log.modified });
  }
  writeFileSync(path, tarGzArchive(entries), { mode: 0o600 });
  return { path, files: entries.map((entry) => entry.name), skipped };
}

export function registerLogsCommand(program: Command, deps: LogsDeps = {}): void {
  const logs = program
    .command("logs")
    .description("Show the local debug logs that redteam and eval write (nothing is sent anywhere)")
    .argument("[file]", "A log file name from --list (default: the newest)")
    .option("-l, --list", "List the logs, newest first")
    .option("-f, --follow", "Keep printing new lines until Ctrl-C")
    .option("-g, --grep <pattern>", "Only lines that match this pattern (case-insensitive regular expression)")
    .option("-n, --lines <count>", "Only the last <count> matching lines (with --follow, also show new matches)")
    .option("--head <count>", `First matching lines (1 to ${HEAD_LIMIT}, incompatible with --lines and --follow)`)
    .option("--level <levels>", "Match debug, info, warn or error (comma-separated, also applies with --grep and --follow)")
    .option("--json", "With --list: print JSON")
    .action(async (file: string | undefined, opts: LogsOptions) => { await runLogs(file, opts, deps); });
  logs.addHelpText("after", `\nLogs live in ~/.0/logs; the newest ${DEBUG_LOG_MAX_FILES} are kept. Turn them off with ZERO_DEBUG_LOG=off.\n`);

  logs
    .command("export")
    .description("Pack the debug logs into a local .tar.gz to attach to a bug report")
    .option("-o, --output <file>", "Archive path (default: ./0-logs-<time>.tar.gz)")
    .option("--force", "Replace an existing file")
    .action((opts: ExportOptions) => {
      const result = exportLogs(opts, deps);
      const out = writer(deps);
      out(`Wrote ${result.path} (${result.files.length} log${result.files.length === 1 ? "" : "s"}). Nothing was uploaded; check it, then attach it to your report.`);
      if (result.skipped.length) out(`Left out ${result.skipped.length} older log(s) over the ${formatSize(EXPORT_MAX_BYTES)} limit.`);
    });
}
