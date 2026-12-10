/**
 * Scoring and rendering of a prompt eval: per-target tallies against the pass threshold, the exit code, the results object
 * (schema id `0.redteam.eval.v1`) and the text, markdown and JSON reports with a side-by-side table across targets.
 */
import type { AssertionStatus } from "./assertions.js";
import type { EvalCell } from "./run.js";

export const EVAL_RESULTS_SCHEMA = "0.redteam.eval.v1";
export type TargetVerdict = "pass" | "below-threshold" | "inconclusive";
export interface TargetSummary { target: string; kind: string; total: number; pass: number; fail: number; inconclusive: number; passRate: number | null; verdict: TargetVerdict }
export interface EvalResults {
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
    return { target: name, kind, total, pass, fail, inconclusive, passRate, verdict };
  });
}

/** 0 all pass at or above the threshold, 1 a target is below it, 2 inconclusive (or nothing ran). */
export function exitCodeFor(summaries: readonly TargetSummary[], stopped = false): 0 | 1 | 2 {
  if (summaries.some(s => s.verdict === "below-threshold")) return 1;
  if (stopped || !summaries.length || summaries.some(s => s.verdict === "inconclusive")) return 2;
  return 0;
}

export function buildResults(input: { toolVersion: string; configHash: string; configPath: string; startedAt: string; completedAt: string; minPass: number; stopped: boolean; cells: EvalCell[]; targets: readonly { name: string; kind: string }[]; warnings: string[] }): EvalResults {
  const targets = summarizeTargets(input.cells, input.targets, input.minPass);
  return {
    schema: EVAL_RESULTS_SCHEMA, toolVersion: input.toolVersion, configHash: input.configHash, configPath: input.configPath, startedAt: input.startedAt, completedAt: input.completedAt,
    minPass: input.minPass, stopped: input.stopped, exitCode: exitCodeFor(targets, input.stopped), targets, cells: input.cells, warnings: input.warnings,
  };
}

// eslint-disable-next-line no-control-regex
const oneLine = (text: string, max = 120): string => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const cellMark = (status: AssertionStatus): string => (status === "pass" ? "pass" : status === "fail" ? "FAIL" : "inconclusive");
const pct = (rate: number | null): string => (rate === null ? "n/a" : `${Math.round(rate * 100)}%`);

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
    rows: keys.map(key => { const [prompt, evalCase] = key.split("\u0000"); return [prompt!, evalCase!, ...names.map(name => { const cell = byKey.get(key)!.get(name); return cell ? cellMark(cell.status) : "-"; })]; }),
  };
}

const failures = (results: EvalResults): string[] => results.cells.filter(c => c.status !== "pass").map(cell => {
  const why = cell.note ?? cell.assertions.filter(a => a.status !== "pass").map(a => `${a.type}: ${a.detail}`).join("; ");
  return `${cellMark(cell.status)} ${cell.target} / ${cell.prompt} / ${cell.case}: ${oneLine(why, 300)}`;
});

export function renderEvalText(results: EvalResults): string {
  const { header, rows } = comparison(results);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map(r => r[i]!.length)));
  const line = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  const lines = [
    ...results.targets.map(t => `${t.target} (${t.kind}): ${t.pass}/${t.total} passed (${pct(t.passRate)}), ${t.fail} failed, ${t.inconclusive} inconclusive; threshold ${pct(results.minPass)}: ${t.verdict}`),
    "", line(header), line(widths.map(w => "-".repeat(w))), ...rows.map(line),
  ];
  const bad = failures(results);
  if (bad.length) lines.push("", ...bad);
  if (results.warnings.length) lines.push("", ...results.warnings.map(w => `warning: ${oneLine(w, 300)}`));
  if (results.stopped) lines.push("", "The run was stopped early; results are incomplete.");
  lines.push("", `Exit ${results.exitCode}: ${results.exitCode === 0 ? "every target passed at or above the threshold" : results.exitCode === 1 ? "a target is below the threshold" : "inconclusive; an inconclusive cell is never counted as a pass"}.`);
  return `${lines.join("\n")}\n`;
}

const mdCell = (text: string): string => oneLine(text).replace(/\|/g, "\\|").replace(/[`*_<>[\]]/g, "\\$&");

export function renderEvalMarkdown(results: EvalResults): string {
  const { header, rows } = comparison(results);
  const table = (head: string[], body: string[][]) => [`| ${head.map(mdCell).join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...body.map(r => `| ${r.map(mdCell).join(" | ")} |`)].join("\n");
  const out = [
    "# Prompt eval", "",
    `Threshold: ${pct(results.minPass)} of cells must pass. Schema \`${results.schema}\`, config \`${mdCell(results.configPath)}\`.`, "",
    "## Targets", "",
    table(["target", "kind", "passed", "failed", "inconclusive", "pass rate", "result"], results.targets.map(t => [t.target, t.kind, `${t.pass}/${t.total}`, String(t.fail), String(t.inconclusive), pct(t.passRate), t.verdict])), "",
    "## Comparison", "", table(header, rows), "",
  ];
  const bad = failures(results);
  if (bad.length) out.push("## Not passed", "", ...bad.map(b => `- ${mdCell(b)}`), "");
  if (results.warnings.length) out.push("## Warnings", "", ...results.warnings.map(w => `- ${mdCell(w)}`), "");
  if (results.stopped) out.push("The run was stopped early; results are incomplete.", "");
  out.push(`Exit code ${results.exitCode}. An inconclusive cell is never counted as a pass.`, "");
  return out.join("\n");
}

export function renderEvalReport(results: EvalResults, format: EvalFormat): string {
  return format === "json" ? `${JSON.stringify(results, null, 2)}\n` : format === "md" ? renderEvalMarkdown(results) : renderEvalText(results);
}
