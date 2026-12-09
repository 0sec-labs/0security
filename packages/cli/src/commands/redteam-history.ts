/**
 * `0 redteam history list|show|compare|prune|export`: reads the run store that `redteam run --config` fills in
 * `.redteam/runs/` next to the config file. Local files only; list, show and compare never write. No network call.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import {
  compareRuns, DEFAULT_KEEP, HistoryError, historyDir, listRuns, nodeHistoryFs, pruneRuns, readRun, renderComparison, saveRun,
  extractEntries, type HistoryFs, type RunKind, type StoredRun,
} from "@0/engine";
import { UsageError } from "./output.js";
import { redact } from "./redteam-run.js";

export interface HistoryDeps {
  out(text: string): void;
  err(text: string): void;
  fs: HistoryFs;
  /** Owner-only file write for `export`. */
  writeText(path: string, text: string, mode: number): void;
}
const defaults: HistoryDeps = {
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  fs: nodeHistoryFs,
  writeText: (path, text, mode) => { writeFileSync(path, text, { mode }); },
};

export interface HistoryOptions { config?: string; format?: string; keep?: number; output?: string; limit?: number; failOnNew?: boolean; kind?: string }
const FORMATS = ["text", "json", "md"] as const;
type Format = (typeof FORMATS)[number];

function formatOf(options: HistoryOptions): Format {
  const format = options.format ?? "text";
  if (!(FORMATS as readonly string[]).includes(format)) throw new UsageError("--format must be one of: text, json, md.");
  return format as Format;
}
const dirOf = (options: HistoryOptions): string => historyDir(options.config ?? "redteam.yaml");
const wrap = <T>(work: () => T): T => { try { return work(); } catch (error) { if (error instanceof HistoryError) throw new UsageError(error.message); throw error; } };
const pct = (value: number | null | undefined): string => (typeof value === "number" ? `${Math.round(value * 100)}%` : "n/a");
const clean = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");  // eslint-disable-line no-control-regex

function rate(summary: StoredRun["summary"]): string { return pct(summary.hitRate !== undefined ? summary.hitRate : summary.passRate); }
function counts(summary: StoredRun["summary"]): string {
  return summary.obeyed !== undefined ? `${summary.obeyed} obeyed, ${summary.clear ?? 0} clear, ${summary.inconclusive} inconclusive` : `${summary.failed ?? 0} failed, ${summary.passed ?? 0} passed, ${summary.inconclusive} inconclusive`;
}

export function runHistoryList(options: HistoryOptions, deps: HistoryDeps = defaults): number {
  const format = formatOf(options);
  const { runs, skipped } = wrap(() => listRuns(dirOf(options), deps.fs));
  const shown = options.limit !== undefined ? runs.slice(0, Math.max(0, options.limit)) : runs;
  if (skipped.length) deps.err(`warning: skipped ${skipped.length} unreadable run file(s): ${skipped.slice(0, 5).join(", ")}`);
  if (format === "json") { deps.out(`${JSON.stringify({ runs: shown, skipped }, null, 2)}\n`); return 0; }
  if (!shown.length) { deps.out("No runs stored yet. `0security redteam run --config <file>` saves one each time.\n"); return 0; }
  if (format === "md") {
    deps.out(`${["| Run | Kind | Created | Total | Rate | Targets |", "| --- | --- | --- | --- | --- | --- |", ...shown.map(r => `| \`${r.id}\` | ${r.kind} | ${r.createdAt} | ${r.summary.total} | ${rate(r.summary)} | ${clean(r.summary.targets.join(", "))} |`)].join("\n")}\n`);
    return 0;
  }
  deps.out(`${shown.map(r => `${r.id}  ${r.kind.padEnd(6)} ${String(r.summary.total).padStart(4)} runs  ${rate(r.summary).padStart(4)}  ${clean(r.summary.targets.join(","))}`).join("\n")}\n`);
  return 0;
}

export function runHistoryShow(ref: string, options: HistoryOptions, deps: HistoryDeps = defaults): number {
  const format = formatOf(options);
  const run = wrap(() => readRun(dirOf(options), ref, deps.fs));
  if (format === "json") { deps.out(`${JSON.stringify(run, null, 2)}\n`); return 0; }
  const entries = extractEntries(run.results);
  const lines = entries.map(e => `${e.outcome === "fail" ? "FAIL" : e.outcome === "pass" ? "ok" : "??"} ${clean(e.id)} (${clean(e.target)})`);
  if (format === "md") {
    deps.out(`${[`# Run ${run.id}`, "", `- Kind: ${run.kind}`, `- Created: ${run.createdAt}`, `- Config: ${clean(run.configFile)} (${run.configHash.slice(0, 12)})`, `- ${counts(run.summary)}; rate ${rate(run.summary)}`, "", ...lines.map(l => `- ${l}`)].join("\n")}\n`);
    return 0;
  }
  deps.out(`${[`Run ${run.id} (${run.kind}) created ${run.createdAt}`, `Config ${clean(run.configFile)} ${run.configHash.slice(0, 12)}`, `${counts(run.summary)}; rate ${rate(run.summary)}`, ...lines].join("\n")}\n`);
  return 0;
}

/** `latest` and `previous` among the runs of one kind (newest first), so a pipeline that saves both `run` and `evals` runs compares like with like. */
function resolveRef(dir: string, ref: string, kind: string | undefined, deps: HistoryDeps): string {
  if (ref !== "previous" && !(kind && ref === "latest")) return ref;
  const runs = listRuns(dir, deps.fs).runs.filter(r => !kind || r.kind === kind);
  const found = runs[ref === "latest" ? 0 : 1];
  if (!found) throw new HistoryError(ref === "latest" ? `no ${kind} runs stored yet` : "no earlier run to compare against");
  return found.id;
}

/** Exit 1 when the second run has regressions against the first (with `--fail-on-new`, also new failing tests). `previous` is the run before `latest`; with none, this run is the baseline and the exit is 0. */
export function runHistoryCompare(a: string, b: string, options: HistoryOptions, deps: HistoryDeps = defaults): number {
  const format = formatOf(options);
  if (options.kind !== undefined && options.kind !== "attack" && options.kind !== "eval") throw new UsageError("--kind must be attack or eval.");
  const dir = dirOf(options);
  let cmp;
  try {
    cmp = wrap(() => {
      const first = readRun(dir, resolveRef(dir, a, options.kind, deps), deps.fs); const second = readRun(dir, resolveRef(dir, b, options.kind, deps), deps.fs);
      try { return compareRuns(first, second); } catch (error) { throw new HistoryError(error instanceof Error ? error.message : String(error)); }
    });
  } catch (error) {
    if (a === "previous" && error instanceof UsageError && error.message === "no earlier run to compare against") { deps.err("No earlier run to compare against: this run is the baseline."); return 0; }
    throw error;
  }
  deps.out(format === "json" ? `${JSON.stringify(cmp, null, 2)}\n` : renderComparison(cmp, format));
  return cmp.regressions.length || (options.failOnNew && cmp.newFailures.length) ? 1 : 0;
}

export function runHistoryPrune(options: HistoryOptions, deps: HistoryDeps = defaults): number {
  if (options.keep === undefined) throw new UsageError("prune needs --keep <n>.");
  const removed = wrap(() => pruneRuns(dirOf(options), options.keep!, deps.fs));
  deps.out(`Removed ${removed.length} run(s); kept the newest ${options.keep}.\n`);
  return 0;
}

export function runHistoryExport(ref: string, options: HistoryOptions, deps: HistoryDeps = defaults): number {
  if (!options.output) throw new UsageError("export needs -o <file>.");
  const run = wrap(() => readRun(dirOf(options), ref, deps.fs));
  const path = resolve(options.output);
  deps.writeText(path, `${JSON.stringify(run, null, 2)}\n`, 0o600);
  deps.err(`Wrote ${path}`);
  return 0;
}

export interface RecordRunInput { kind: RunKind; results: unknown; config: string; configHash: string; keep?: number }
/** For `redteam run --config`: stores the run, and only warns when that fails. Never throws. */
export function recordRun(input: RecordRunInput, deps: Pick<HistoryDeps, "err" | "fs"> = defaults): string | undefined {
  try {
    const saved = saveRun(input.kind, input.results, { dir: historyDir(input.config), configFile: input.config, configHash: input.configHash, fs: deps.fs, redact: text => redact(text, ""), ...(input.keep ? { keep: input.keep } : {}) });
    return saved.id;
  } catch (error) {
    deps.err(`warning: the run was not saved to the history: ${clean(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
    return undefined;
  }
}

export function registerRedteamHistoryCommands(redteam: Command, deps: HistoryDeps = defaults): void {
  const history = redteam.command("history").description(`Saved runs of \`redteam run --config\` (kept in .redteam/runs/ next to the config, newest ${DEFAULT_KEEP}): list, show, compare, prune, export`);
  const cfg = "The config file whose runs to read (default redteam.yaml); the store is .redteam/runs/ next to it";
  const fmt = "text, json or md";
  history.command("list").description("List saved runs, newest first")
    .option("--config <file>", cfg).option("--format <format>", fmt, "text").option("--limit <n>", "Show only the newest n", (v: string) => Number(v))
    .action((options: HistoryOptions) => { process.exitCode = runHistoryList(options, deps); });
  history.command("show <run>").description("Show one saved run by id, a unique id prefix, or `latest`")
    .option("--config <file>", cfg).option("--format <format>", fmt, "text")
    .action((run: string, options: HistoryOptions) => { process.exitCode = runHistoryShow(run, options, deps); });
  history.command("compare <a> <b>").description("Diff two saved runs by test and target: regressions, fixes, new and removed tests; exits 1 when run b has regressions. Use `previous latest` in CI (exit 0 when there is no earlier run)")
    .option("--config <file>", cfg).option("--format <format>", fmt, "text").option("--fail-on-new", "Also exit 1 when a new test fails in run b").option("--kind <kind>", "attack or eval: `latest` and `previous` then mean the newest runs of that kind")
    .action((a: string, b: string, options: HistoryOptions) => { process.exitCode = runHistoryCompare(a, b, options, deps); });
  history.command("prune").description("Delete the oldest saved runs, keeping the newest n")
    .option("--config <file>", cfg).requiredOption("--keep <n>", "How many runs to keep", (v: string) => Number(v))
    .action((options: HistoryOptions) => { process.exitCode = runHistoryPrune(options, deps); });
  history.command("export <run>").description("Write one saved run to a file (owner-only)")
    .option("--config <file>", cfg).requiredOption("-o, --output <file>", "Where to write the run as JSON")
    .action((run: string, options: HistoryOptions) => { process.exitCode = runHistoryExport(run, options, deps); });
}

