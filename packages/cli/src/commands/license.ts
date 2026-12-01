// `0security license usage`: the active-developer count for the yearly true-up, from local git history.
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Command } from "commander";
import { collectUsage, DEFAULT_WINDOW_DAYS, exportReport, MAX_WINDOW_DAYS, type GitRunner, type UsageReport } from "./license-usage.js";
import { writeOutputFile } from "../folder-files.js";
import { finishWithError, UsageError } from "./output.js";
import { renderTable } from "./console-support.js";
import { registerLicenseStatusCommand } from "./license-status.js";

export interface LicenseUsageOptions { reposFile?: string; days?: string; exclude?: string[]; showEmails?: boolean; json?: boolean; format?: string; output?: string }
export interface LicenseUsageDeps { out?: (text: string) => void; err?: (text: string) => void; now?: () => Date; runGit?: GitRunner }

/** One path per line; blank lines and `#` comments are ignored; relative paths are relative to the file. */
export function readReposFile(file: string): string[] {
  if (!existsSync(file)) throw new UsageError(`--repos-file: ${file} does not exist.`);
  const base = dirname(resolve(file));
  return readFileSync(file, "utf8").split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"))
    .map(line => isAbsolute(line) ? line : resolve(base, line));
}

function parseDays(value: string | undefined): number {
  if (value === undefined) return DEFAULT_WINDOW_DAYS;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > MAX_WINDOW_DAYS) throw new UsageError(`--days must be a whole number from 1 to ${MAX_WINDOW_DAYS}.`);
  return days;
}

export function formatUsage(report: UsageReport, showEmails: boolean): string {
  const rows = report.repositories.map(repo => [repo.name, String(repo.developers), String(repo.commits), String(repo.botsExcluded), repo.empty ? "empty" : repo.shallow ? "shallow" : "full"]);
  const count = report.repositories.length;
  const lines = [`Active developers: commit authors in the last ${report.windowDays} days (${report.since.slice(0, 10)} to ${report.until.slice(0, 10)}).`, "", renderTable(["REPOSITORY", "DEVELOPERS", "COMMITS", "BOTS LEFT OUT", "HISTORY"], rows), "", `Total, de-duplicated across ${count} ${count === 1 ? "repository" : "repositories"}: ${report.totalDevelopers}`];
  if (showEmails) lines.push("", ...report.totalEmails);
  if (report.warnings.length) lines.push("", ...report.warnings.map(text => `warning: ${text}`));
  return lines.join("\n");
}

export async function runLicenseUsage(paths: string[], options: LicenseUsageOptions, deps: LicenseUsageDeps = {}): Promise<void> {
  const out = deps.out ?? ((text: string) => { process.stdout.write(`${text}\n`); });
  const err = deps.err ?? ((text: string) => { process.stderr.write(`${text}\n`); });
  const json = options.json === true || options.format === "json";
  try {
    if (options.format !== undefined && options.format !== "json" && options.format !== "text") throw new UsageError("--format must be text or json.");
    const days = parseDays(options.days);
    const all = [...paths, ...(options.reposFile ? readReposFile(options.reposFile) : [])];
    if (!all.length) throw new UsageError("Name at least one repository: 0security license usage <repo...> or --repos-file <file>.");
    const report = await collectUsage(all, { days, ...(options.exclude?.length ? { exclude: options.exclude } : {}), ...(deps.now ? { now: deps.now() } : {}), ...(deps.runGit ? { runGit: deps.runGit } : {}) });
    const showEmails = options.showEmails === true;
    const text = json ? JSON.stringify(exportReport(report, showEmails), null, 2) : formatUsage(report, showEmails);
    if (options.output) writeOutputFile(options.output, `${text}\n`);
    else out(text);
    // The JSON already carries the warnings; stderr keeps them visible when stdout is piped.
    if (json || options.output) for (const warning of report.warnings) err(`warning: ${warning}`);
  } catch (error) { finishWithError(error, { err }, json); }
}

export function registerLicenseCommand(program: Command, deps: LicenseUsageDeps = {}): void {
  const license = program.command("license").description("License meter: count the active developers for the yearly true-up");
  license.command("usage [repos...]")
    .description("Count distinct commit authors in the last 90 days across repositories, de-duplicated, from local git history")
    .option("--repos-file <file>", "Text file with one repository path per line (# starts a comment; relative paths are relative to the file)")
    .option("--days <n>", `Window in days (default: ${DEFAULT_WINDOW_DAYS})`)
    .option("--exclude <glob>", "Also leave out authors whose name or email matches (* wildcard); repeat for several", (value: string, previous: string[] = []) => [...previous, value])
    .option("--show-emails", "Include author emails in the output. By default the export carries salted sha256 ids only")
    .option("--json", "Print JSON")
    .option("--format <format>", "text or json")
    .option("-o, --output <file>", "Write the report to a file (mode 600) instead of stdout")
    .addHelpText("after", "\nRuns offline on local git history: no network call, no license key needed. Counts commit authors by normalized email (.mailmap honored), without merge commits and without bots (dependabot, renovate, github-actions, anything ending in [bot]).\nExit codes: 0 done, 1 failed, 2 usage error.")
    .action(async (repos: string[], options: LicenseUsageOptions) => { await runLicenseUsage(repos, options, deps); });
  registerLicenseStatusCommand(license);
}
