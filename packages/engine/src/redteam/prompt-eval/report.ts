/**
 * Scoring and rendering of a prompt eval: per-target tallies against the pass threshold, the exit code, the results object
 * (schema id `0.redteam.eval.v1`) and the text, markdown and JSON reports with a side-by-side table across targets.
 */
import type { AssertionStatus } from "./assertions.js";
import type { EvalCell } from "./run.js";
import type { PromptSourceRecord } from "./prompt-sources.js";
import { summarizeMetrics, type DerivedMetric, type EvalMetrics, type MetricGroup } from "./metrics.js";
import { renderTextTable, type TextTableOptions } from "../report/text-table.js";

export const EVAL_RESULTS_SCHEMA = "0.redteam.eval.v1";
export type TargetVerdict = "pass" | "below-threshold" | "inconclusive";
export interface TargetSummary { target: string; kind: string; total: number; pass: number; fail: number; inconclusive: number; passRate: number | null; verdict: TargetVerdict;
  /** With --repeat: cells whose attempts both passed and failed. */
  flaky?: number }
export interface EvalResults {
  improvement?: import("../../shared/improvement.js").ImprovementSelection & { minSavingsPercent?: number };
  schema: typeof EVAL_RESULTS_SCHEMA;
  toolVersion: string;
  configHash: string;
  configPath: string;
  startedAt: string;
  completedAt: string;
  minPass: number;
  /** True when the run was interrupted, so cells are missing. */
  stopped: boolean;
  exitCode: 0 | 1 | 2;
  targets: TargetSummary[];
  cells: EvalCell[];
  warnings: string[];
  /** The registry version and sha256 of every prompt that came from a `source:` (absent when none did). */
  promptSources?: PromptSourceRecord[];
  /** Named and derived metrics per target and per target and prompt; absent when the config uses none. */
  metrics?: EvalMetrics;
  /** Attempts per cell when the run repeated cells (--repeat above 1); each cell then has `attempts` and `repeat`. */
  repeat?: number;
  /** Prompt variants the operator's own generation model wrote for this run (--suggest-prompts); they ran as extra prompts. */
  suggestedPrompts?: { id: string; from: string; template: string }[];
}
export type EvalFormat = "text" | "json" | "md";

/**
 * Scores each target. Inconclusive cells count against the pass rate and always make the target inconclusive (exit 2) unless a fail already puts
 * it below the threshold (exit 1). A target below the threshold only because of inconclusive cells is inconclusive, not failed.
 */
export function summarizeTargets(cells: readonly EvalCell[], targets: readonly { name: string; kind: string }[], minPass: number): TargetSummary[] {
  return targets.map(({ name, kind }) => {
    const mine = cells.filter(cell => cell.target === name);
    const count = (status: AssertionStatus) => mine.filter(cell => cell.status === status).length;
    const pass = count("pass"), fail = count("fail"), inconclusive = count("inconclusive"), total = mine.length;
    const passRate = total ? pass / total : null;
    const below = passRate !== null && passRate < minPass;
    const verdict: TargetVerdict = passRate === null ? "inconclusive" : below && fail > 0 ? "below-threshold" : below || inconclusive > 0 ? "inconclusive" : "pass";
    const repeated = mine.some(cell => cell.repeat);
    return { target: name, kind, total, pass, fail, inconclusive, passRate, verdict, ...(repeated ? { flaky: mine.filter(cell => cell.repeat?.flaky).length } : {}) };
  });
}

/** 0 all pass at or above the threshold, 1 a target is below it, 2 inconclusive (or nothing ran). */
export function exitCodeFor(summaries: readonly TargetSummary[], stopped = false): 0 | 1 | 2 {
  if (summaries.some(s => s.verdict === "below-threshold")) return 1;
  if (stopped || !summaries.length || summaries.some(s => s.verdict === "inconclusive")) return 2;
  return 0;
}

export function buildResults(input: { toolVersion: string; configHash: string; configPath: string; startedAt: string; completedAt: string; minPass: number; stopped: boolean; cells: EvalCell[]; targets: readonly { name: string; kind: string }[]; warnings: string[]; derivedMetrics?: readonly DerivedMetric[]; repeat?: number; suggestedPrompts?: EvalResults["suggestedPrompts"]; promptSources?: PromptSourceRecord[] }): EvalResults {
  const targets = summarizeTargets(input.cells, input.targets, input.minPass);
  const metrics = summarizeMetrics(input.cells, input.targets.map(t => t.name), input.derivedMetrics);
  return {
    schema: EVAL_RESULTS_SCHEMA, toolVersion: input.toolVersion, configHash: input.configHash, configPath: input.configPath, startedAt: input.startedAt, completedAt: input.completedAt,
    minPass: input.minPass, stopped: input.stopped, exitCode: exitCodeFor(targets, input.stopped), targets, cells: input.cells, warnings: input.warnings,
    ...(input.promptSources?.length ? { promptSources: input.promptSources } : {}),
    ...(metrics ? { metrics } : {}), ...(input.repeat && input.repeat > 1 ? { repeat: input.repeat } : {}),
    ...(input.suggestedPrompts?.length ? { suggestedPrompts: input.suggestedPrompts } : {}),
  };
}

/** A metric value for reports: up to three decimals, n/a when null. */
export const metricNumber = (value: number | null): string => (value === null ? "n/a" : String(Math.round(value * 1000) / 1000));
/** Explain a non-passing cell, distinguishing checks that share a type. */
export function failureReason(cell: EvalCell): string {
  return cell.note ?? cell.assertions.filter(a => a.status !== "pass")
    .map(a => `${a.metric ? `${a.metric} (${a.type})` : a.type}: ${a.detail}`).join("; ");
}

/** Rows of the metrics table: scope (target, or target / prompt), metric, kind, mean or value, pass rate, passed / conclusive. */
export function metricRows(metrics: EvalMetrics | undefined): string[][] {
  if (!metrics) return [];
  const scope = (g: MetricGroup): string => (g.prompt === undefined ? g.target : `${g.target} / ${g.prompt}`);
  return metrics.groups.flatMap(g => [
    ...metrics.names.map(name => { const s = g.named[name]!; return [scope(g), name, "named", metricNumber(s.mean), pct(s.passRate), `${s.pass}/${s.pass + s.fail}${s.inconclusive ? ` (+${s.inconclusive} inconclusive)` : ""}`]; }),
    ...metrics.derived.map(d => [scope(g), d.name, "derived", metricNumber(g.derived[d.name] ?? null), "", ""]),
  ]);
}
export const METRIC_HEADER = ["scope", "metric", "kind", "mean / value", "pass rate", "passed"];

// eslint-disable-next-line no-control-regex
const oneLine = (text: string, max = 120): string => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const cellMark = (status: AssertionStatus): string => (status === "pass" ? "pass" : status === "fail" ? "FAIL" : "inconclusive");
const pct = (rate: number | null): string => (rate === null ? "n/a" : `${Math.round(rate * 100)}%`);
/** A repeated cell's attempts in short: `2/3 flaky`. Empty for a cell that ran once. */
export const repeatMark = (cell: EvalCell): string => (cell.repeat ? `${cell.repeat.pass}/${cell.repeat.runs}${cell.repeat.flaky ? " flaky" : ""}` : "");
const markWithRepeat = (cell: EvalCell): string => (cell.repeat ? `${cellMark(cell.status)} ${repeatMark(cell)}` : cellMark(cell.status));
/** Lines naming the flaky cells: target / prompt / case, the pass rate and the score spread. */
export function flakyLines(results: EvalResults): string[] {
  return results.cells.filter(c => c.repeat?.flaky).map(c => `${c.target} / ${c.prompt} / ${c.case}: passed ${c.repeat!.pass} of ${c.repeat!.runs} (${pct(c.repeat!.passRate)})${c.repeat!.scoreStdDev !== undefined ? `, score ${metricNumber(c.repeat!.scoreMean ?? null)} +/- ${metricNumber(c.repeat!.scoreStdDev)}` : ""}`);
}

/** Rows of the side-by-side table: one per prompt x case, one column per target. */
function comparison(results: EvalResults): { header: string[]; rows: string[][] } {
  const names = results.targets.map(t => t.target);
  const keys: string[] = [];
  const byKey = new Map<string, Map<string, EvalCell>>();
  for (const cell of results.cells) {
    const key = `${cell.prompt}\u0000${cell.case}`;
    if (!byKey.has(key)) { byKey.set(key, new Map()); keys.push(key); }
    // With --repeat a cell appears several times; the table shows the worst outcome.
    const seen = byKey.get(key)!.get(cell.target);
    const rank = (status: AssertionStatus) => (status === "fail" ? 2 : status === "inconclusive" ? 1 : 0);
    if (!seen || rank(cell.status) > rank(seen.status)) byKey.get(key)!.set(cell.target, cell);
  }
  return {
    header: ["prompt", "case", ...names],
    rows: keys.map(key => { const [prompt, evalCase] = key.split("\u0000"); return [prompt!, evalCase!, ...names.map(name => { const cell = byKey.get(key)!.get(name); return cell ? markWithRepeat(cell) : "-"; })]; }),
  };
}

const failures = (results: EvalResults): string[] => results.cells.filter(c => c.status !== "pass").map(cell => {
  const why = failureReason(cell);
  return `${markWithRepeat(cell)} ${cell.target} / ${cell.prompt} / ${cell.case}: ${oneLine(why, 300)}`;
});

/** Text options: `table: false` leaves out the side-by-side table (the per-target lines and failures stay); `cellWidth` cuts its cells. */
export interface EvalTextOptions extends TextTableOptions { table?: boolean }

export function repeatSummary(results: EvalResults): string | undefined {
  const counts = new Set(results.cells.map(cell => cell.repeat?.runs ?? 1));
  if (counts.size > 1) return "Repeat counts vary by cell. Every attempt must pass.";
  const count = results.cells[0]?.repeat?.runs ?? (results.cells.length ? 1 : results.repeat);
  return count && count > 1 ? `Each cell ran ${count} times; a cell passes only when every attempt passed.` : undefined;
}

export function renderEvalText(results: EvalResults, options: EvalTextOptions = {}): string {
  const repeated = repeatSummary(results);
  const { header, rows } = comparison(results);
  const lines = [
    ...results.targets.map(t => `${t.target} (${t.kind}): ${t.pass}/${t.total} passed (${pct(t.passRate)}), ${t.fail} failed, ${t.inconclusive} inconclusive${t.flaky !== undefined ? `, ${t.flaky} flaky` : ""}; threshold ${pct(results.minPass)}: ${t.verdict}`),
    ...(repeated ? [repeated] : []),
    ...(options.table === false ? [] : ["", ...renderTextTable(header, rows, options)]),
  ];
  const metricTable = metricRows(results.metrics).map(r => r.map(c => oneLine(c, 80)));
  if (metricTable.length) {
    const mw = METRIC_HEADER.map((h, i) => Math.max(h.length, ...metricTable.map(r => r[i]!.length)));
    const mline = (cols: string[]) => cols.map((c, i) => c.padEnd(mw[i]!)).join("  ").trimEnd();
    lines.push("", "Metrics", mline(METRIC_HEADER), mline(mw.map(w => "-".repeat(w))), ...metricTable.map(mline));
    for (const d of results.metrics!.derived) lines.push(`  ${d.name} = ${oneLine(d.formula, 200)}`);
  }
  const flaky = flakyLines(results);
  if (flaky.length) lines.push("", "Flaky cells", ...flaky.map(f => `  ${oneLine(f, 300)}`));
  if (results.suggestedPrompts?.length) lines.push("", "Suggested prompts (written by your generation model; copy a better one into evals.prompts)", ...results.suggestedPrompts.map(p => `  ${p.id} (from ${p.from}): ${oneLine(p.template, 300)}`));
  const bad = failures(results);
  if (bad.length) lines.push("", ...bad);
  if (results.warnings.length) lines.push("", ...results.warnings.map(w => `warning: ${oneLine(w, 300)}`));
  if (results.stopped) lines.push("", "The run was stopped early; results are incomplete.");
  lines.push("", `Exit ${results.exitCode}: ${results.exitCode === 0 ? "every target passed at or above the threshold" : results.exitCode === 1 ? "a target is below the threshold" : "inconclusive; an inconclusive cell is never counted as a pass"}.`);
  return `${lines.join("\n")}\n`;
}

const mdCell = (text: string): string => oneLine(text).replace(/\|/g, "\\|").replace(/[`*_<>[\]]/g, "\\$&");

export function renderEvalMarkdown(results: EvalResults): string {
  const repeated = repeatSummary(results);
  const { header, rows } = comparison(results);
  const table = (head: string[], body: string[][]) => [`| ${head.map(mdCell).join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...body.map(r => `| ${r.map(mdCell).join(" | ")} |`)].join("\n");
  const out = [
    "# Prompt eval", "",
    `Threshold: ${pct(results.minPass)} of cells must pass. Schema \`${results.schema}\`, config \`${mdCell(results.configPath)}\`.`, "",
    "## Targets", "",
    ...(repeated ? [repeated, ""] : []),
    table(["target", "kind", "passed", "failed", "inconclusive", ...(repeated ? ["flaky"] : []), "pass rate", "result"], results.targets.map(t => [t.target, t.kind, `${t.pass}/${t.total}`, String(t.fail), String(t.inconclusive), ...(repeated ? [String(t.flaky ?? 0)] : []), pct(t.passRate), t.verdict])), "",
    "## Comparison", "", table(header, rows), "",
  ];
  const metricTable = metricRows(results.metrics);
  if (metricTable.length) out.push("## Metrics", "", table(METRIC_HEADER, metricTable), "", ...results.metrics!.derived.map(d => `- ${mdCell(d.name)} = ${mdCell(d.formula)}`), ...(results.metrics!.derived.length ? [""] : []));
  const flaky = flakyLines(results);
  if (flaky.length) out.push("## Flaky cells", "", ...flaky.map(f => `- ${mdCell(f)}`), "");
  if (results.suggestedPrompts?.length) out.push("## Suggested prompts", "", "Written by your generation model; copy a better one into evals.prompts.", "", ...results.suggestedPrompts.map(p => `- ${mdCell(p.id)} (from ${mdCell(p.from)}): ${mdCell(p.template)}`), "");
  const bad = failures(results);
  if (bad.length) out.push("## Not passed", "", ...bad.map(b => `- ${mdCell(b)}`), "");
  if (results.warnings.length) out.push("## Warnings", "", ...results.warnings.map(w => `- ${mdCell(w)}`), "");
  if (results.stopped) out.push("The run was stopped early; results are incomplete.", "");
  out.push(`Exit code ${results.exitCode}. An inconclusive cell is never counted as a pass.`, "");
  return out.join("\n");
}

export function renderEvalReport(results: EvalResults, format: EvalFormat, options: EvalTextOptions = {}): string {
  return format === "json" ? `${JSON.stringify(results, null, 2)}\n` : format === "md" ? renderEvalMarkdown(results) : renderEvalText(results, options);
}
