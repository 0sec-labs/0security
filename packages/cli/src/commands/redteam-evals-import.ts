/**
 * `0 redteam evals import <file>`: reads an OpenAI Evals dashboard export (the JSONL of output items) and turns it into a
 * `0.redteam.eval.v1` results file, printed as the usual eval report. With --config the run is also saved to that config's history,
 * so `redteam history compare` can put it next to your own runs. The engine does the mapping (prompt-eval/import-openai-evals.ts).
 *
 * The file is data only: size capped, parsed as JSON, never evaluated, and every string is redacted before it is written. No network
 * call: nothing is fetched from OpenAI; download the export from the dashboard yourself.
 */
import { statSync } from "node:fs";
import { resolve } from "node:path";
import {
  evalResultsToSuites, importOpenAIEvals, nodeHistoryFs, OPENAI_EVALS_LIMITS, OpenAIEvalsImportError, redactDeep, renderEvalHtml, renderEvalReport,
  renderTabular, type EvalFormat, type EvalResults, type HistoryFs,
} from "@0/engine";
import { VERSION } from "@0/engine/shared";
import type { Command } from "commander";
import { UsageError } from "./output.js";
import { defaultRunDeps, redact, type RunDeps } from "./redteam-run.js";
import { recordRun } from "./redteam-history.js";

export const DEFAULT_IMPORT_RESULTS_FILE = "redteam-eval-import.json";
const FORMATS = ["text", "json", "md", "junit", "csv", "html"];
const SOURCES = ["openai-evals"];

export interface EvalsImportOptions { from?: string; format?: string; output?: string; results?: string; minPass?: number; config?: string; history?: boolean }
export interface EvalsImportExtras { now(): Date; fileSize(path: string): number | undefined; historyFs: HistoryFs }
const extrasDefault: EvalsImportExtras = {
  now: () => new Date(),
  fileSize: path => { try { return statSync(path).size; } catch { return undefined; } },
  historyFs: nodeHistoryFs,
};
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** Returns 0 once the file is imported; a bad file or option is a UsageError (exit 2). The imported verdict is in the report, not the exit code. */
export function runEvalsImport(file: string, options: EvalsImportOptions, deps: RunDeps = defaultRunDeps, extras: EvalsImportExtras = extrasDefault): number {
  const from = options.from ?? "openai-evals";
  if (!SOURCES.includes(from)) throw new UsageError(`--from must be one of: ${SOURCES.join(", ")}.`);
  const format = options.format ?? "text";
  if (!FORMATS.includes(format)) throw new UsageError(`--format must be one of: ${FORMATS.join(", ")}.`);
  if (options.minPass !== undefined && (!Number.isFinite(options.minPass) || options.minPass < 0 || options.minPass > 1)) throw new UsageError("--min-pass must be a number from 0 to 1.");
  const path = resolve(file);
  const size = extras.fileSize(path);
  if (size !== undefined && size > OPENAI_EVALS_LIMITS.maxBytes) throw new UsageError(`${stripControl(file)} is larger than ${OPENAI_EVALS_LIMITS.maxBytes} bytes.`);
  let text: string;
  try { text = deps.readText(path); } catch (error) { throw new UsageError(`Cannot read ${stripControl(file)}: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 200)}`); }
  let imported: EvalResults;
  try {
    imported = importOpenAIEvals(text, { source: file, toolVersion: VERSION, now: extras.now(), ...(options.minPass !== undefined ? { minPass: options.minPass } : {}) });
  } catch (error) {
    if (error instanceof OpenAIEvalsImportError) throw new UsageError(`${stripControl(file)}: ${stripControl(error.message).slice(0, 400)}. Download the run's output items as JSONL from the OpenAI Evals dashboard.`);
    throw error;
  }
  // Exports can quote whatever the evaluated model or the dataset held; mask credential-like text before anything is written.
  const results = redactDeep(imported, text => redact(text, "")) as EvalResults;
  const resultsPath = resolve(options.results ?? DEFAULT_IMPORT_RESULTS_FILE);
  try { deps.writeOutput(resultsPath, `${JSON.stringify(results, null, 2)}\n`); } catch (error) { throw new UsageError(`Cannot write results ${resultsPath}: ${error instanceof Error ? error.message : String(error)}`); }
  deps.err(`Imported ${results.cells.length} item(s) from ${results.targets.length} OpenAI Evals run(s). Wrote ${resultsPath}`);
  if (options.config && options.history !== false) {
    const id = recordRun({ kind: "eval", results, config: options.config, configHash: results.configHash }, { err: deps.err, fs: extras.historyFs });
    if (id) deps.err(`Saved as run ${id}. See: 0security redteam history list --config ${options.config}`);
  } else if (!options.config) deps.err("Not saved to the run history; pass --config <file> to save it next to that config's runs.");
  const body = format === "html" ? renderEvalHtml(results) : format === "junit" || format === "csv" ? renderTabular(evalResultsToSuites(results), format) : renderEvalReport(results, format as EvalFormat);
  if (options.output) { deps.writeOutput(resolve(options.output), body); deps.err(`Wrote ${resolve(options.output)}`); } else deps.out(body);
  return 0;
}

export function registerEvalsImportCommand(evals: Command, deps: RunDeps = defaultRunDeps): void {
  evals.command("import").argument("<file>", "The export downloaded from the OpenAI Evals dashboard: JSONL, or a JSON array of the same objects")
    .description("Import an OpenAI Evals dashboard export (the run's output items as JSONL) as an eval results file and report: one target per run, one case per item, one check per grader; reads the file only, calls nothing")
    .option("--from <source>", "The export format: openai-evals (the default and, for now, the only one)", "openai-evals")
    .option("--format <format>", "text, json, md, junit, csv or html", "text")
    .option("-o, --output <file>", "Write the report (in --format) to this file instead of stdout")
    .option("--results <file>", `Where to write the machine-readable results (default ${DEFAULT_IMPORT_RESULTS_FILE})`)
    .option("--min-pass <fraction>", "Share of items that must pass for a run's verdict, 0 to 1 (default 1)", (value: string) => Number(value))
    .option("--config <file>", "Also save the import to this config's run history (.redteam/runs/ next to it), to compare with your own runs")
    .option("--no-history", "With --config: do not save to the run history")
    .action((file: string, options: EvalsImportOptions, command: Command) => {
      // `--config` may also be given before the subcommand name (`evals --config x import f.jsonl`).
      const config = options.config ?? (command.parent?.opts() as { config?: string } | undefined)?.config;
      process.exitCode = runEvalsImport(file, { ...options, ...(config ? { config } : {}) }, deps);
    });
}
