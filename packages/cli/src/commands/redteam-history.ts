/**
 * `0 redteam history list|show|compare|label|delete|prune|export|import|publish`: reads the run store that `redteam run --config` fills in
 * `.redteam/runs/` next to the config file. Local files only; list, show and compare never write. Only `publish` (redteam-history-publish.ts) sends anything, to the console the user names.
 * `import` reads one file (an exported run, a results file or a results export of another eval tool) as data only and stores it as a run.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import {
  allRunIds, compareRuns, configSnapshot, DEFAULT_KEEP, importRun, MAX_RUN_BYTES, deleteRun, deleteRuns, formatTags, HistoryError, historyDir, labelRun, LabelError, listRuns, matchesTags,
  nodeHistoryFs, parseTag, parseTags, pruneRuns, readRun, renderComparison, saveRun, extractEntries, type ComparableRun, type HistoryFs, type RunKind, type StoredRun,
} from "@0/engine";
import { DEFAULT_TOKEN_ENV, runHistoryPublish, type PublishOptions } from "./redteam-history-publish.js";
import { UsageError } from "./output.js";
import { readResultFile, runFromText } from "./redteam-pr-comment.js";
import { redact } from "./redteam-run.js";

export interface HistoryDeps {
  out(text: string): void;
  err(text: string): void;
  fs: HistoryFs;
  /** Owner-only file write for `export`. */
  writeText(path: string, text: string, mode: number): void;
  /** For `compare`: the text of a result file, or undefined when the argument is not a regular file (then it is a run id). */
  readFile?(path: string): string | undefined;
}
const defaults: HistoryDeps = {
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  fs: nodeHistoryFs,
  writeText: (path, text, mode) => { writeFileSync(path, text, { mode }); },
  readFile: readResultFile,
};

export interface HistoryOptions {
  config?: string; format?: string; keep?: number; output?: string; limit?: number; failOnNew?: boolean; kind?: string;
  /** list: `k=v` or `k` filters, all must match. label: tags to set. */
  tag?: string[];
  /** list: print only the run ids, one per line. */
  idsOnly?: boolean;
  /** label: the new description (empty removes it). */
  description?: string;
  /** label: tag keys to remove. */
  untag?: string[];
  /** delete: every saved run. */
  all?: boolean;
  /** import: store an exported run under a new id (keeps both when its id is taken). */
  newId?: boolean;
  /** import: replace a saved run with the same id. */
  force?: boolean;
}
const FORMATS = ["text", "json", "md"] as const;
type Format = (typeof FORMATS)[number];

function formatOf(options: HistoryOptions): Format {
  const format = options.format ?? "text";
  if (!(FORMATS as readonly string[]).includes(format)) throw new UsageError("--format must be one of: text, json, md.");
  return format as Format;
}
const dirOf = (options: HistoryOptions): string => historyDir(options.config ?? "redteam.yaml");
const wrap = <T>(work: () => T): T => { try { return work(); } catch (error) { if (error instanceof HistoryError || error instanceof LabelError) throw new UsageError(error.message); throw error; } };
const pct = (value: number | null | undefined): string => (typeof value === "number" ? `${Math.round(value * 100)}%` : "n/a");
const clean = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");  // eslint-disable-line no-control-regex

function rate(summary: StoredRun["summary"]): string { return pct(summary.hitRate !== undefined ? summary.hitRate : summary.passRate); }
function counts(summary: StoredRun["summary"]): string {
  return summary.obeyed !== undefined ? `${summary.obeyed} obeyed, ${summary.clear ?? 0} clear, ${summary.inconclusive} inconclusive` : `${summary.failed ?? 0} failed, ${summary.passed ?? 0} passed, ${summary.inconclusive} inconclusive`;
}

export function runHistoryList(options: HistoryOptions, deps: HistoryDeps = defaults): number {
  const format = formatOf(options);
  const filter = wrap(() => (options.tag ?? []).map(tag => parseTag(tag, true)));
  const { runs, skipped } = wrap(() => listRuns(dirOf(options), deps.fs));
  const matching = runs.filter(r => matchesTags(r.tags, filter));
  const shown = options.limit !== undefined ? matching.slice(0, Math.max(0, options.limit)) : matching;
  if (skipped.length) deps.err(`warning: skipped ${skipped.length} unreadable run file(s): ${skipped.slice(0, 5).join(", ")}`);
  if (options.idsOnly) { deps.out(shown.map(r => `${r.id}\n`).join("")); return 0; }
  if (format === "json") { deps.out(`${JSON.stringify({ runs: shown, skipped }, null, 2)}\n`); return 0; }
  if (!shown.length) { deps.out(filter.length && runs.length ? "No saved run has these tags.\n" : "No runs stored yet. `0security redteam run --config <file>` saves one each time.\n"); return 0; }
  const md = (text: string) => clean(text).replace(/\|/g, "\\|");
  if (format === "md") {
    deps.out(`${["| Run | Kind | Created | Total | Rate | Targets | Description | Tags |", "| --- | --- | --- | --- | --- | --- | --- | --- |", ...shown.map(r => `| \`${r.id}\` | ${r.kind} | ${r.createdAt} | ${r.summary.total} | ${rate(r.summary)} | ${md(r.summary.targets.join(", "))} | ${md(r.description ?? "")} | ${md(formatTags(r.tags))} |`)].join("\n")}\n`);
    return 0;
  }
  const labels = (r: (typeof shown)[number]) => [r.description ? `  "${clean(r.description)}"` : "", r.tags ? `  [${clean(formatTags(r.tags))}]` : ""].join("");
  deps.out(`${shown.map(r => `${r.id}  ${r.kind.padEnd(6)} ${String(r.summary.total).padStart(4)} runs  ${rate(r.summary).padStart(4)}  ${clean(r.summary.targets.join(","))}${labels(r)}`).join("\n")}\n`);
  return 0;
}

export function runHistoryShow(ref: string, options: HistoryOptions, deps: HistoryDeps = defaults): number {
  const format = formatOf(options);
  const run = wrap(() => readRun(dirOf(options), ref, deps.fs));
  if (format === "json") { deps.out(`${JSON.stringify(run, null, 2)}\n`); return 0; }
  const entries = extractEntries(run.results);
  const lines = entries.map(e => `${e.outcome === "fail" ? "FAIL" : e.outcome === "pass" ? "ok" : "??"} ${clean(e.id)} (${clean(e.target)})`);
  const labels = [...(run.description ? [`Description: ${clean(run.description)}`] : []), ...(run.tags ? [`Tags: ${clean(formatTags(run.tags))}`] : [])];
  if (format === "md") {
    deps.out(`${[`# Run ${run.id}`, "", `- Kind: ${run.kind}`, `- Created: ${run.createdAt}`, `- Config: ${clean(run.configFile)} (${run.configHash.slice(0, 12)})`, ...labels.map(l => `- ${l}`), `- ${counts(run.summary)}; rate ${rate(run.summary)}`, "", ...lines.map(l => `- ${l}`)].join("\n")}\n`);
    return 0;
  }
  deps.out(`${[`Run ${run.id} (${run.kind}) created ${run.createdAt}`, `Config ${clean(run.configFile)} ${run.configHash.slice(0, 12)}`, ...labels, `${counts(run.summary)}; rate ${rate(run.summary)}`, ...lines].join("\n")}\n`);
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

/**
 * A run to compare: a result file (redteam-results.json, redteam-eval-results.json or an exported run), so a CI job can compare the base
 * branch's run with the head's without a shared store; otherwise a saved run id, prefix, `latest` or `previous`.
 */
function loadComparable(dir: string, ref: string, options: HistoryOptions, deps: HistoryDeps): ComparableRun {
  const text = deps.readFile?.(resolve(ref));
  if (text !== undefined) {
    const run = runFromText(text, ref);
    if (options.kind && run.kind !== options.kind) throw new UsageError(`${ref} is a ${run.kind} run, not ${options.kind}.`);
    return { id: run.label, kind: run.kind, results: run.results };
  }
  return readRun(dir, resolveRef(dir, ref, options.kind, deps), deps.fs);
}

/** Exit 1 when the second run has regressions against the first (with `--fail-on-new`, also new failing tests). `previous` is the run before `latest`; with none, this run is the baseline and the exit is 0. */
export function runHistoryCompare(a: string, b: string, options: HistoryOptions, deps: HistoryDeps = defaults): number {
  const format = formatOf(options);
  if (options.kind !== undefined && options.kind !== "attack" && options.kind !== "eval") throw new UsageError("--kind must be attack or eval.");
  const dir = dirOf(options);
  let cmp;
  try {
    cmp = wrap(() => {
      const first = loadComparable(dir, a, options, deps); const second = loadComparable(dir, b, options, deps);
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

/** Sets the description and adds or removes tags of one saved run. */
export function runHistoryLabel(ref: string, options: HistoryOptions, deps: HistoryDeps = defaults): number {
  if (options.description === undefined && !options.tag?.length && !options.untag?.length) throw new UsageError("label needs --description, --tag or --untag.");
  const tags = wrap(() => parseTags(options.tag));
  const done = wrap(() => labelRun(dirOf(options), ref, { ...(options.description !== undefined ? { description: options.description } : {}), tags, ...(options.untag?.length ? { removeTags: options.untag } : {}) }, { fs: deps.fs, redact: text => redact(text, "") }));
  deps.out(`${[`Labelled run ${done.id}`, ...(done.description ? [`Description: ${clean(done.description)}`] : []), ...(done.tags ? [`Tags: ${clean(formatTags(done.tags))}`] : [])].join("\n")}\n`);
  return 0;
}

/** Deletes one saved run (and its console triage), or every saved run with `--all`. */
export function runHistoryDelete(ref: string | undefined, options: HistoryOptions, deps: HistoryDeps = defaults): number {
  if (options.all && ref !== undefined) throw new UsageError("delete takes a run or --all, not both.");
  if (!options.all && ref === undefined) throw new UsageError("delete needs a run (an id, a unique prefix or `latest`) or --all.");
  const dir = dirOf(options);
  if (options.all) {
    const removed = wrap(() => deleteRuns(dir, allRunIds(dir, deps.fs), { fs: deps.fs }));
    deps.out(`Deleted ${removed.length} run(s).\n`);
    return 0;
  }
  const id = wrap(() => deleteRun(dir, ref!, { fs: deps.fs }));
  deps.out(`Deleted run ${id}.\n`);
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

const snapshotOption = (text: string | undefined): { config?: Record<string, unknown> } => {
  const snapshot = text === undefined ? undefined : configSnapshot(text);
  return snapshot ? { config: snapshot } : {};
};

const SOURCES = { run: "an exported run", "attack-results": "a redteam results file", "eval-results": "an evals results file", external: "a results export of another eval tool" } as const;

/** Stores one file as a saved run: an exported run keeps its id (export then import gives the same file back); other files get a new id. */
export function runHistoryImport(file: string, options: HistoryOptions, deps: HistoryDeps = defaults): number {
  if (options.newId && options.force) throw new UsageError("import takes --new-id or --force, not both.");
  if (options.format !== undefined && options.format !== "text" && options.format !== "json") throw new UsageError("--format must be text or json.");
  const path = resolve(file);
  const text = wrap(() => { try { return deps.fs.readText(path, MAX_RUN_BYTES); } catch (error) { throw new HistoryError(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`); } });
  const done = wrap(() => importRun(text, { dir: dirOf(options), fs: deps.fs, redact: value => redact(value, ""), sourceName: path, ...(options.newId ? { newId: true } : {}), ...(options.force ? { force: true } : {}) }));
  if (options.format === "json") { deps.out(`${JSON.stringify(done, null, 2)}\n`); return 0; }
  deps.out(`${done.replaced ? "Replaced" : "Imported"} run ${done.id} (${done.kind}) from ${SOURCES[done.source]}: ${counts(done.summary)}; rate ${rate(done.summary)}\n`);
  return 0;
}

export interface RecordRunInput { kind: RunKind; results: unknown; config: string; configHash: string; keep?: number; /** The config file's text; the run keeps a masked, redacted snapshot of it (no comments). */ configText?: string; /** The config's `team:`, stored with the run. */ team?: string; description?: string; tags?: Record<string, string> }
/** For `redteam run --config`: stores the run, and only warns when that fails. Never throws. */
export function recordRun(input: RecordRunInput, deps: Pick<HistoryDeps, "err" | "fs"> = defaults): string | undefined {
  try {
    const saved = saveRun(input.kind, input.results, { dir: historyDir(input.config), configFile: input.config, configHash: input.configHash, fs: deps.fs, ...snapshotOption(input.configText), redact: text => redact(text, ""), ...(input.keep ? { keep: input.keep } : {}), ...(input.team ? { team: input.team } : {}), ...(input.description !== undefined ? { description: input.description } : {}), ...(input.tags ? { tags: input.tags } : {}) });
    return saved.id;
  } catch (error) {
    deps.err(`warning: the run was not saved to the history: ${clean(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
    return undefined;
  }
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

/** `--tag k=v` (repeatable) and `--description` for the commands that save a run. */
export function addRunLabelOptions(command: Command): Command {
  return command
    .option("--description <text>", "Store this description with the saved run (see `0security redteam history`)")
    .option("--tag <key=value>", "Store this tag with the saved run; `history list --tag` filters on it (repeatable)", collect);
}

/** The labels of `--description` and `--tag`, checked before the run starts so a typo does not cost a run. */
export function runLabelsOf(options: { description?: string; tag?: string[] }): Pick<RecordRunInput, "description" | "tags"> {
  const tags = wrap(() => parseTags(options.tag));
  return { ...(options.description !== undefined ? { description: options.description } : {}), ...(Object.keys(tags).length ? { tags } : {}) };
}

export function registerRedteamHistoryCommands(redteam: Command, deps: HistoryDeps = defaults): void {
  const history = redteam.command("history").description(`Saved runs of \`redteam run --config\` (kept in .redteam/runs/ next to the config, newest ${DEFAULT_KEEP}): list, show, compare, label, delete, prune, export, import, publish`);
  const cfg = "The config file whose runs to read (default redteam.yaml); the store is .redteam/runs/ next to it";
  const fmt = "text, json or md";
  history.command("list").description("List saved runs, newest first, with their description and tags")
    .option("--config <file>", cfg).option("--format <format>", fmt, "text").option("--limit <n>", "Show only the newest n", (v: string) => Number(v))
    .option("--tag <key=value>", "Show only runs with this tag; `key` alone matches any value (repeatable, all must match)", collect)
    .option("--ids-only", "Print only the run ids, one per line (for scripts)")
    .action((options: HistoryOptions) => { process.exitCode = runHistoryList(options, deps); });
  history.command("show <run>").description("Show one saved run by id, a unique id prefix, or `latest`")
    .option("--config <file>", cfg).option("--format <format>", fmt, "text")
    .action((run: string, options: HistoryOptions) => { process.exitCode = runHistoryShow(run, options, deps); });
  history.command("compare <a> <b>").description("Diff two runs by test and target: regressions, fixes, new and removed tests; exits 1 when run b has regressions. Each run is a saved run (id, prefix, latest, previous) or a result file, such as the base and head runs of a pull request. Use `previous latest` in CI (exit 0 when there is no earlier run)")
    .option("--config <file>", cfg).option("--format <format>", fmt, "text").option("--fail-on-new", "Also exit 1 when a new test fails in run b").option("--kind <kind>", "attack or eval: `latest` and `previous` then mean the newest runs of that kind")
    .action((a: string, b: string, options: HistoryOptions) => { process.exitCode = runHistoryCompare(a, b, options, deps); });
  history.command("label <run>").description("Set the description or tags of one saved run (an id, a unique prefix or `latest`)")
    .option("--config <file>", cfg).option("--description <text>", "The new description; an empty string removes it")
    .option("--tag <key=value>", "Add or change a tag (repeatable)", collect).option("--untag <key>", "Remove a tag (repeatable)", collect)
    .action((run: string, options: HistoryOptions) => { process.exitCode = runHistoryLabel(run, options, deps); });
  history.command("delete [run]").description("Delete one saved run (an id, a unique prefix or `latest`) and its console triage, or every run with --all")
    .option("--config <file>", cfg).option("--all", "Delete every saved run of the config")
    .action((run: string | undefined, options: HistoryOptions) => { process.exitCode = runHistoryDelete(run, options, deps); });
  history.command("prune").description("Delete the oldest saved runs, keeping the newest n")
    .option("--config <file>", cfg).requiredOption("--keep <n>", "How many runs to keep", (v: string) => Number(v))
    .action((options: HistoryOptions) => { process.exitCode = runHistoryPrune(options, deps); });
  history.command("publish <run>").description("Send one saved run to your own 0security console and print its share link. Nothing is sent without --console-url; ZERO_REDTEAM_SHARING=off turns this off")
    .option("--config <file>", cfg).requiredOption("--console-url <url>", "Your console's address, e.g. $ZERO_CONSOLE_URL (https, or http for a console on this environment)")
    .option("--token-env <name>", `Environment variable holding the console token (default ${DEFAULT_TOKEN_ENV}); a console on this environment is found without it`)
    .option("--kind <kind>", "attack or eval: `latest` then means the newest run of that kind")
    .action(async (run: string, options: PublishOptions) => { process.exitCode = await runHistoryPublish(run, options); });
  history.command("export <run>").description("Write one saved run to a file (owner-only)")
    .option("--config <file>", cfg).requiredOption("-o, --output <file>", "Where to write the run as JSON")
    .action((run: string, options: HistoryOptions) => { process.exitCode = runHistoryExport(run, options, deps); });
  history.command("import <file>").description("Store a file as a saved run: a run written by `history export`, a `redteam run`/`evals` results file, or a JSON results export of another LLM eval tool (mapped to the same shape). Read as data only; strings are redacted")
    .option("--config <file>", cfg).option("--new-id", "Store an exported run under a new id, keeping the one already saved")
    .option("--force", "Replace a saved run with the same id").option("--format <format>", "text or json", "text")
    .action((file: string, options: HistoryOptions) => { process.exitCode = runHistoryImport(file, options, deps); });
}

