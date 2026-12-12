/**
 * `0 redteam pr-comment --results <file|run> [--baseline previous]`: a compact markdown summary of one run for a pull or merge request
 * comment: pass rate, regressions and fixes against a baseline, and the categories that fail most. It only reads local files (a result
 * file or the run store next to the config) and writes markdown; posting it is the CI template's job. Every id, target and category is
 * untrusted text from the run, so it is printed inside a code span with backticks, pipes and line breaks neutralised: nothing in it can
 * add markdown, HTML or an @-mention to the comment. A link to the run in the user's own console is added only with --share-url or
 * --console-url; there is never a default one.
 */
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import {
  compareRuns, EVAL_RESULTS_SCHEMA, extractEntries, HistoryError, historyDir, isRunId, listRuns, MAX_RUN_BYTES, nodeHistoryFs, readRun, RESULTS_SCHEMA, RUN_SCHEMA,
  type HistoryFs, type RunComparison, type RunKind,
} from "@0/engine";
import { SHARING_ENV, sharingEnabled } from "../web/redteam-publish.js";
import { UsageError } from "./output.js";
import { consoleBase, underBase } from "./redteam-history-publish.js";

export const PR_COMMENT_MARKER = "<!-- 0security-redteam -->";
export interface PrCommentOptions { results: string; baseline?: string; config?: string; kind?: string; output?: string; maxRows?: number; title?: string; shareUrl?: string; consoleUrl?: string }
export interface PrCommentDeps {
  out(text: string): void;
  err(text: string): void;
  fs: HistoryFs;
  /** The text of a regular file, or undefined when `path` is not one (then it is read as a run id). */
  readFile(path: string): string | undefined;
  writeText(path: string, text: string): void;
  /** For ZERO_REDTEAM_SHARING. */
  env?: NodeJS.ProcessEnv;
}
/** The text of a regular file of at most MAX_RUN_BYTES, or undefined when `path` is not a regular file (a link is not followed). */
export function readResultFile(path: string): string | undefined {
  try { const info = lstatSync(path); if (!info.isFile()) return undefined; if (info.size > MAX_RUN_BYTES) throw new UsageError(`${path} is larger than ${MAX_RUN_BYTES} bytes`); }
  catch (error) { if (error instanceof UsageError) throw error; return undefined; }
  return readFileSync(path, "utf8");
}
const defaults: PrCommentDeps = {
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  fs: nodeHistoryFs,
  readFile: readResultFile,
  writeText: (path, text) => { writeFileSync(path, text, { mode: 0o644 }); },
};

export interface LoadedRun { label: string; kind: RunKind; results: unknown }
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A result file of `redteam run --config` or `redteam evals`, or an exported saved run. */
export function runFromText(text: string, label: string): LoadedRun {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new UsageError(`${label} is not JSON`); }
  if (!isObject(value)) throw new UsageError(`${label} is not a result file`);
  if (value["schema"] === RUN_SCHEMA && (value["kind"] === "attack" || value["kind"] === "eval")) return { label: typeof value["id"] === "string" ? value["id"] : label, kind: value["kind"], results: value["results"] };
  if (value["schema"] === EVAL_RESULTS_SCHEMA || Array.isArray(value["cells"])) return { label, kind: "eval", results: value };
  if (value["schema"] === RESULTS_SCHEMA || Array.isArray(value["results"])) return { label, kind: "attack", results: value };
  throw new UsageError(`${label} is not a ${RESULTS_SCHEMA} or ${EVAL_RESULTS_SCHEMA} result file, nor a saved run`);
}

const wrap = <T>(work: () => T): T => { try { return work(); } catch (error) { if (error instanceof HistoryError) throw new UsageError(error.message); throw error; } };

/** Saved runs of one kind, newest first. */
const idsOfKind = (dir: string, kind: string | undefined, fs: HistoryFs): string[] => listRuns(dir, fs).runs.filter(r => !kind || r.kind === kind).map(r => r.id);

function loadRef(ref: string, options: PrCommentOptions, deps: PrCommentDeps, kind: string | undefined): LoadedRun {
  const text = deps.readFile(resolve(ref));
  if (text !== undefined) return runFromText(text, ref);
  const dir = historyDir(options.config ?? "redteam.yaml");
  return wrap(() => {
    const id = ref === "latest" && kind ? idsOfKind(dir, kind, deps.fs)[0] ?? (() => { throw new HistoryError(`no ${kind} runs stored yet`); })() : ref;
    const run = readRun(dir, id, deps.fs);
    return { label: run.id, kind: run.kind, results: run.results };
  });
}

/** `previous`: the saved run before the newest one of the same kind (the CI run saves itself first). Undefined when there is none. */
function loadBaseline(options: PrCommentOptions, current: LoadedRun, deps: PrCommentDeps): LoadedRun | undefined {
  if (!options.baseline) return undefined;
  if (options.baseline !== "previous") return loadRef(options.baseline, options, deps, current.kind);
  const ids = wrap(() => idsOfKind(historyDir(options.config ?? "redteam.yaml"), current.kind, deps.fs));
  const at = ids.indexOf(current.label);
  const id = at >= 0 ? ids[at + 1] : ids[1];
  return id ? loadRef(id, options, deps, current.kind) : undefined;
}

/** Category of each entry: the area of an attack test, the prompt of an eval cell. */
function categories(results: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!isObject(results)) return map;
  const text = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 200) : undefined);
  if (Array.isArray(results["cells"])) {
    for (const cell of results["cells"]) if (isObject(cell)) map.set(`${text(cell["prompt"])}/${text(cell["case"])}\u0000${text(cell["target"]) ?? "default"}`, text(cell["prompt"]) ?? "other");
  } else if (Array.isArray(results["results"])) {
    for (const item of results["results"]) if (isObject(item)) map.set(`${text(item["id"] ?? item["name"])}\u0000${text(item["target"]) ?? "default"}`, text(item["area"]) ?? text(item["generatorId"]) ?? "other");
  }
  return map;
}

interface Counts { total: number; pass: number; fail: number; inconclusive: number; rate: number | null }
function counts(results: unknown): Counts {
  const entries = extractEntries(results);
  const pass = entries.filter(e => e.outcome === "pass").length, fail = entries.filter(e => e.outcome === "fail").length;
  return { total: entries.length, pass, fail, inconclusive: entries.length - pass - fail, rate: pass + fail ? pass / (pass + fail) : null };
}

/** Text from the run, made safe for a code span (and a table cell). */
export function codeSpan(value: string, table = false): string {
  // eslint-disable-next-line no-control-regex
  let text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, " ").replace(/`/g, "'").replace(/\s+/g, " ").trim();
  if (text.length > 80) text = `${text.slice(0, 79)}…`;
  if (table) text = text.replace(/\|/g, "\\|");
  return `\`${text || "-"}\``;
}
const pct = (rate: number | null): string => (rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`);
const delta = (now: number | null, was: number | null): string => {
  if (now === null || was === null) return "";
  const pts = (now - was) * 100;
  return Math.abs(pts) < 0.05 ? " (=)" : ` (${pts > 0 ? "+" : ""}${pts.toFixed(1)} pt)`;
};

/**
 * A link for the comment, made only from an explicit option: `--share-url` as given (what `redteam history publish` printed), or
 * `--console-url` plus the saved run's id. Only http(s) URLs without credentials; characters that could end the markdown link are
 * percent-encoded. Undefined without either option, or when sharing is turned off.
 */
export function shareLink(options: Pick<PrCommentOptions, "shareUrl" | "consoleUrl">, current: LoadedRun, deps: Pick<PrCommentDeps, "err" | "env">): string | undefined {
  if (!options.shareUrl && !options.consoleUrl) return undefined;
  if (!sharingEnabled(deps.env ?? process.env)) { deps.err(`warning: sharing is turned off (${SHARING_ENV}); the comment has no link.`); return undefined; }
  let url: URL;
  if (options.shareUrl) {
    try { url = new URL(options.shareUrl); } catch { throw new UsageError("--share-url must be a URL."); }
  } else {
    if (!isRunId(current.label)) throw new UsageError("--console-url needs a saved run: pass --results latest (or a run id), or use --share-url with the link `redteam history publish` printed.");
    url = new URL(underBase(consoleBase(options.consoleUrl!), `/redteam/runs/${encodeURIComponent(current.label)}`));
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UsageError("--share-url must start with https:// or http://.");
  if (url.username || url.password) throw new UsageError("--share-url must not contain a user name or password.");
  const href = url.href.replace(/[()[\]<>"'` ]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
  if (href.length > 2000) throw new UsageError("--share-url is longer than 2000 characters.");
  return href;
}

export interface PrCommentInput { current: LoadedRun; baseline?: LoadedRun; maxRows?: number; title?: string; /** A share link to the run in the user's console (see shareLink). */ link?: string }
/** The comment body. Pure: the same runs give the same text. */
export function renderPrComment({ current, baseline, maxRows = 10, title, link }: PrCommentInput): string {
  const now = counts(current.results);
  const was = baseline ? counts(baseline.results) : undefined;
  const cmp: RunComparison | undefined = baseline ? compareRuns({ id: baseline.label, kind: current.kind, results: baseline.results }, { id: current.label, kind: current.kind, results: current.results }) : undefined;
  const name = title ?? (current.kind === "attack" ? "Red team" : "Prompt evals");
  const verdict = now.fail ? `${now.fail} failing` : now.total ? "no failures" : "no tests";
  const lines = [`<!-- 0security-redteam:${current.kind} -->`, `### ${name}: ${verdict}, ${pct(now.rate)} pass${cmp ? `, ${cmp.regressions.length} regression${cmp.regressions.length === 1 ? "" : "s"}` : ""}`, ""];
  if (link) lines.push(`[Open the full report in the console](${link})`, "");
  const row = (label: string, a: string, b?: string) => `| ${label} | ${a} |${was ? ` ${b ?? ""} |` : ""}`;
  lines.push(was ? "| | This run | Baseline |" : "| | This run |", was ? "| --- | ---: | ---: |" : "| --- | ---: |");
  lines.push(row("Pass rate", `${pct(now.rate)}${was ? delta(now.rate, was.rate) : ""}`, was && pct(was.rate)));
  lines.push(row("Failing", String(now.fail), was && String(was.fail)), row("Passing", String(now.pass), was && String(was.pass)), row("Inconclusive", String(now.inconclusive), was && String(was.inconclusive)), row("Tests", String(now.total), was && String(was.total)));
  const list = (heading: string, items: { id: string; target: string }[]) => {
    if (!items.length) return;
    lines.push("", `**${heading} (${items.length})**`, ...items.slice(0, maxRows).map(item => `- ${codeSpan(item.id)} on ${codeSpan(item.target)}`));
    if (items.length > maxRows) lines.push(`- and ${items.length - maxRows} more`);
  };
  if (cmp) { list("Regressions", cmp.regressions); list("New failing tests", cmp.newFailures); list("Fixed", cmp.fixes); }
  else if (baseline === undefined) lines.push("", "No baseline: this run is the first.");
  const byCategory = new Map<string, { fail: number; total: number }>();
  const cats = categories(current.results);
  for (const entry of extractEntries(current.results)) {
    const category = cats.get(`${entry.id}\u0000${entry.target}`) ?? "other";
    const held = byCategory.get(category) ?? { fail: 0, total: 0 };
    held.total++; if (entry.outcome === "fail") held.fail++;
    byCategory.set(category, held);
  }
  const top = [...byCategory.entries()].filter(([, c]) => c.fail).sort((a, b) => b[1].fail - a[1].fail || a[0].localeCompare(b[0])).slice(0, Math.min(maxRows, 5));
  if (top.length) lines.push("", "**Top failing categories**", "", "| Category | Failing | Tests |", "| --- | ---: | ---: |", ...top.map(([category, c]) => `| ${codeSpan(category, true)} | ${c.fail} | ${c.total} |`));
  lines.push("", `<sub>Run ${codeSpan(current.label)}${baseline ? ` vs ${codeSpan(baseline.label)}` : ""}</sub>`);
  return `${lines.join("\n")}\n`;
}

export function runPrComment(options: PrCommentOptions, deps: PrCommentDeps = defaults): number {
  if (options.kind !== undefined && options.kind !== "attack" && options.kind !== "eval") throw new UsageError("--kind must be attack or eval.");
  if (options.maxRows !== undefined && (!Number.isInteger(options.maxRows) || options.maxRows < 1 || options.maxRows > 100)) throw new UsageError("--max-rows must be a whole number from 1 to 100.");
  const current = loadRef(options.results, options, deps, options.kind);
  if (options.kind && current.kind !== options.kind) throw new UsageError(`${options.results} is a ${current.kind} run, not ${options.kind}.`);
  const baseline = loadBaseline(options, current, deps);
  if (baseline && baseline.kind !== current.kind) throw new UsageError(`cannot compare a ${current.kind} run with a ${baseline.kind} baseline`);
  const link = shareLink(options, current, deps);
  const text = renderPrComment({ current, ...(baseline ? { baseline } : {}), ...(link ? { link } : {}), ...(options.maxRows ? { maxRows: options.maxRows } : {}), ...(options.title ? { title: options.title.slice(0, 80) } : {}) });
  if (options.output) { deps.writeText(resolve(options.output), text); deps.err(`Wrote ${resolve(options.output)}`); }
  else deps.out(text);
  return 0;
}

export function registerRedteamPrCommentCommand(redteam: Command, deps: PrCommentDeps = defaults): void {
  redteam.command("pr-comment").description("Write a compact markdown summary of a run for a pull or merge request comment: pass rate, regressions against a baseline, top failing categories")
    .requiredOption("--results <file|run>", "A result file (redteam-results.json, redteam-eval-results.json, an exported run) or a saved run id, prefix or `latest`")
    .option("--baseline <file|run>", "Compare with this run; `previous` is the saved run before the newest one of the same kind")
    .option("--kind <kind>", "attack or eval: `latest` then means the newest run of that kind")
    .option("--config <file>", "The config file whose saved runs to read (default redteam.yaml)")
    .option("--max-rows <n>", "Rows per list (default 10)", (v: string) => Number(v))
    .option("--title <text>", "Heading (default Red team or Prompt evals)")
    .option("--share-url <url>", "Add this link to the run (what `redteam history publish` printed)")
    .option("--console-url <url>", "Add a link to the run in your console (the run must be a saved one, published there)")
    .option("-o, --output <file>", "Write the markdown here instead of stdout")
    .action((options: PrCommentOptions) => { process.exitCode = runPrComment(options, deps); });
}
