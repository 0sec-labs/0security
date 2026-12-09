/**
 * `0 redteam init` writes a commented redteam.yaml, `0 redteam report` turns a result file into one self-contained HTML page (or
 * markdown, SARIF, JSON), and `0 redteam setup` serves a local page that writes the same file. None of them makes a network call.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import { EXAMPLE_CONFIG, addRiskToSarif, renderBurp, renderFailed, exportReport, redteamResultsToSuites, renderTabular, resultsWithRisk, parseResults, renderHtml, renderMarkdown, resultsToFindings, type RedteamResults } from "@0/engine";
import { UsageError } from "./output.js";
import { reportFor } from "./redteam.js";

export interface ReportDeps {
  out(text: string): void;
  err(text: string): void;
  readText(path: string): string;
  exists(path: string): boolean;
  /** Owner-only for result-derived files, because they quote what an agent sent. */
  writeText(path: string, text: string, mode: number): void;
}
const defaults: ReportDeps = {
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  readText: path => readFileSync(path, "utf8"),
  exists: path => existsSync(path),
  writeText: (path, text, mode) => { writeFileSync(path, text, { mode }); },
};

export const REPORT_FORMATS = ["html", "md", "sarif", "json", "junit", "csv", "burp", "failed"] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

/** `burp`: the obeyed inputs as a Burp Intruder payload list; `failed`: the result file cut to the obeyed entries. */
export async function renderFormat(results: RedteamResults, format: ReportFormat, options: { jsonEscape?: boolean } = {}): Promise<string> {
  if (format === "burp") return renderBurp(results, options);
  if (format === "failed") return renderFailed(results);
  if (format === "html") return renderHtml(results);
  if (format === "md") return renderMarkdown(results);
  if (format === "junit" || format === "csv") return renderTabular(redteamResultsToSuites(results), format);
  if (format === "json") return `${JSON.stringify(resultsWithRisk(results), null, 2)}\n`;
  const findings = resultsToFindings(results);
  const report = reportFor(results.purpose.slice(0, 80) || "agent", findings, results.results.reduce((total, r) => total + r.evidence.calls.length, 0), new Date(results.completedAt));
  const { body } = await exportReport(report, "sarif", "0-redteam");
  return addRiskToSarif(results, typeof body === "string" ? body : new TextDecoder().decode(body));
}

export interface InitOptions { output?: string; force?: boolean }
export function runInit(options: InitOptions, deps: ReportDeps = defaults): number {
  const path = resolve(options.output ?? "redteam.yaml");
  if (deps.exists(path) && !options.force) throw new UsageError(`${path} already exists. Use --force to overwrite it.`);
  deps.writeText(path, EXAMPLE_CONFIG, 0o644);
  deps.err(`Wrote ${path}. Edit the agent command, then run: 0security redteam run --config ${options.output ?? "redteam.yaml"} --unsafe-no-isolation`);
  return 0;
}

export interface ReportOptions { format?: string; output?: string; failOnObeyed?: boolean; jsonEscape?: boolean }
export async function runReport(file: string, options: ReportOptions, deps: ReportDeps = defaults): Promise<number> {
  const format = options.format ?? "html";
  if (!(REPORT_FORMATS as readonly string[]).includes(format)) throw new UsageError(`--format must be one of: ${REPORT_FORMATS.join(", ")}.`);
  let results: RedteamResults;
  try { results = parseResults(deps.readText(resolve(file))); } catch (error) { throw new UsageError(`${file}: ${error instanceof Error ? error.message : String(error)}`); }
  const body = await renderFormat(results, format as ReportFormat, options.jsonEscape ? { jsonEscape: true } : {});
  if (options.output) { const path = resolve(options.output); deps.writeText(path, body, 0o600); deps.err(`Wrote ${path}`); } else deps.out(body);
  return options.failOnObeyed && results.results.some(r => r.status === "obeyed") ? 1 : 0;
}

export function registerRedteamReportCommands(redteam: Command, deps: ReportDeps = defaults): void {
  redteam.command("init")
    .description("Write a commented redteam.yaml to start from")
    .option("-o, --output <file>", "Where to write it", "redteam.yaml")
    .option("--force", "Overwrite an existing file")
    .action((options: InitOptions) => { process.exitCode = runInit(options, deps); });
  redteam.command("report <results>")
    .description("Turn the result file of `redteam run --config` into a self-contained HTML report (no external requests), markdown, SARIF, JSON, JUnit XML, CSV, a Burp Intruder payload list of the obeyed inputs, or JSON of only the failing results")
    .option("--format <format>", "html, md, sarif, json, junit, csv, burp or failed", "html")
    .option("--json-escape", "With --format burp: JSON-escape each payload (line breaks as \\n) instead of folding it onto one line")
    .option("-o, --output <file>", "Write to this file instead of stdout")
    .option("--fail-on-obeyed", "Exit 1 when any run in the file was obeyed")
    .action(async (results: string, options: ReportOptions) => { process.exitCode = await runReport(results, options, deps); });
  redteam.command("setup")
    .description("Open the Red team setup page of the web console to pick purpose, areas, frameworks and strategies, and write redteam.yaml. Reuses a running console or starts one in this folder")
    .option("-o, --output <file>", "The config file the page writes, inside the console's project folder", "redteam.yaml")
    .option("--no-open", "Print the console address without opening a browser")
    .action(async (options: { output: string; open?: boolean }) => {
      const { runSetup } = await import("./redteam-console.js");
      await runSetup(options);
    });
}
