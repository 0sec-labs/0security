/**
 * Output files for `redteam run` and `redteam evals`: `-o a.json b.html c.csv d.yaml e.jsonl` writes one file per path, each in
 * the format its extension names. A `.jsonl` file is special: it is created when the run starts and gets one line per finished
 * test, so `tail -f` shows results as they come. The other files are written once, at the end.
 *
 * Also the shared quiet-output flags: --no-progress (no per-test line on stderr), --no-table and --cell-width for the text tables.
 */
import { extname, resolve } from "node:path";
import { MIN_CELL_WIDTH } from "@0/engine";
import type { Command } from "commander";
import { UsageError } from "./output.js";

export type OutputFormat = "text" | "json" | "jsonl" | "yaml" | "md" | "sarif" | "html" | "junit" | "eval-xml" | "csv";

/** The format each known file extension stands for. */
export const EXTENSION_FORMATS: Readonly<Record<string, OutputFormat>> = {
  ".txt": "text", ".json": "json", ".jsonl": "jsonl", ".yaml": "yaml", ".yml": "yaml", ".md": "md", ".markdown": "md",
  ".sarif": "sarif", ".html": "html", ".htm": "html", ".xml": "junit", ".csv": "csv",
};

export interface OutputTarget { path: string; format: OutputFormat }
export interface OutputPlan {
  /** Where the report goes when there is no -o: the --format, or text. Undefined when files are written instead. */
  stdout?: OutputFormat;
  /** Each -o file with its format (absolute paths). */
  files: OutputTarget[];
}

/**
 * Decides the format of stdout and each -o file. One file keeps the old rule (an explicit --format wins), and otherwise takes its
 * format from the extension, falling back to text. Several files each take theirs from the extension, so --format is refused then.
 * `allowed` lists the formats the command can write; `streamable` adds jsonl.
 */
export function planOutputs(output: string | readonly string[] | undefined, format: string | undefined, allowed: readonly string[]): OutputPlan {
  const formatOfPath = (path: string): OutputFormat | undefined =>
    allowed.includes("eval-xml") && path.toLowerCase().endsWith(".eval.xml") ? "eval-xml" : EXTENSION_FORMATS[extname(path).toLowerCase()];
  const paths = (typeof output === "string" ? [output] : [...(output ?? [])]).filter(path => path.trim() !== "");
  const check = (chosen: string, where: string): OutputFormat => {
    if (!allowed.includes(chosen)) throw new UsageError(`${where}: the format ${chosen} is not available here; use one of: ${allowed.join(", ")}.`);
    return chosen as OutputFormat;
  };
  const flags = allowed.filter(f => f !== "jsonl" && f !== "yaml" && f !== "eval-xml");
  if (format !== undefined && !flags.includes(format)) {
    const suffix = format === "eval-xml" ? "eval.xml" : format;
    const hint = allowed.includes(format) ? ` For ${format}, name an -o file ending in .${suffix}.` : "";
    throw new UsageError(`--format must be one of: ${flags.join(", ")}.${hint}`);
  }
  if (!paths.length) return { stdout: (format ?? "text") as OutputFormat, files: [] };
  const seen = new Set<string>();
  for (const path of paths) {
    const full = resolve(path);
    if (seen.has(full)) throw new UsageError(`-o ${path} is named twice.`);
    seen.add(full);
  }
  if (paths.length === 1) {
    const path = paths[0]!;
    return { files: [{ path: resolve(path), format: check(format ?? formatOfPath(path) ?? "text", `-o ${path}`) }] };
  }
  if (format !== undefined) throw new UsageError("With several -o files each file's format comes from its extension (.json, .jsonl, .yaml, .html, .csv, .md, .sarif, .xml for JUnit, .txt); drop --format.");
  return {
    files: paths.map(path => {
      const known = formatOfPath(path);
      if (!known) throw new UsageError(`-o ${path}: unknown extension; use one of ${Object.keys(EXTENSION_FORMATS).join(", ")} so the format is clear.`);
      return { path: resolve(path), format: check(known, `-o ${path}`) };
    }),
  };
}

export interface StreamDeps {
  writeOutput(path: string, text: string): void;
  /** Appends to a file made by writeOutput. Without it the whole stream is rewritten on each line (test doubles). */
  appendOutput?(path: string, text: string): void;
  err(text: string): void;
}

/**
 * The .jsonl outputs of a run. `open` creates them (owner-only, emptied) before anything is sent, so a bad path fails early;
 * `append` adds one JSON line per finished test. A write that fails mid-run is reported once and the run carries on.
 */
export class JsonlStream {
  private readonly paths: string[];
  private readonly buffers = new Map<string, string>();
  private readonly broken = new Set<string>();
  constructor(plan: OutputPlan, private readonly deps: StreamDeps) {
    this.paths = plan.files.filter(file => file.format === "jsonl").map(file => file.path);
  }
  get active(): boolean { return this.paths.length > 0; }
  open(): void {
    for (const path of this.paths) {
      try { this.deps.writeOutput(path, ""); } catch (error) { throw new UsageError(`Cannot write -o ${path}: ${error instanceof Error ? error.message : String(error)}`); }
      this.buffers.set(path, "");
    }
  }
  append(record: unknown): void {
    if (!this.paths.length) return;
    const line = `${JSON.stringify(record)}\n`;
    for (const path of this.paths) {
      if (this.broken.has(path)) continue;
      try {
        if (this.deps.appendOutput) this.deps.appendOutput(path, line);
        else { const next = (this.buffers.get(path) ?? "") + line; this.buffers.set(path, next); this.deps.writeOutput(path, next); }
      } catch (error) {
        this.broken.add(path);
        this.deps.err(`warning: cannot append to ${path}: ${error instanceof Error ? error.message : String(error)}; later results are not streamed there (the results file is still written)`);
      }
    }
  }
}

/** Writes each non-jsonl file of the plan (rendered by `render`) or prints the stdout format; jsonl files were streamed already. */
export async function writeOutputs(plan: OutputPlan, render: (format: OutputFormat) => Promise<string> | string, deps: { writeOutput(path: string, text: string): void; out(text: string): void; err(text: string): void }): Promise<void> {
  if (plan.stdout) { deps.out(await render(plan.stdout)); return; }
  for (const file of plan.files) {
    if (file.format !== "jsonl") {
      const body = await render(file.format);
      try { deps.writeOutput(file.path, body); } catch (error) { throw new UsageError(`Cannot write -o ${file.path}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    deps.err(`Wrote ${file.path}`);
  }
}

export interface QuietOptions { progress?: boolean; table?: boolean; cellWidth?: number }

/** Checks --cell-width; returns the table options for the text renderers. */
export function tableOptions(options: QuietOptions): { table: boolean; cellWidth?: number } {
  if (options.cellWidth !== undefined && (!Number.isInteger(options.cellWidth) || options.cellWidth < MIN_CELL_WIDTH || options.cellWidth > 10_000)) throw new UsageError(`--cell-width must be a whole number from ${MIN_CELL_WIDTH} to 10000.`);
  return { table: options.table !== false, ...(options.cellWidth !== undefined ? { cellWidth: options.cellWidth } : {}) };
}

/** Adds -o (several files), --no-progress, --no-table and --cell-width. */
export function addOutputOptions(command: Command, what: string): Command {
  return command
    .option("-o, --output <files...>", `Write ${what} to these files instead of stdout, each in the format of its extension (.json, .jsonl, .yaml, .html, .csv, .md, .sarif, .xml for JUnit, .txt for text); a .jsonl file gets one line per finished test while the run goes. With one file, --format wins over the extension`)
    .option("--no-progress", "Do not print a line on stderr for each finished test")
    .option("--no-table", "Leave the per-test table out of the text output; the summary stays")
    .option("--cell-width <n>", "Cut text table cells to this many characters (default 60)", (value: string) => Number(value));
}
