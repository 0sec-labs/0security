import type { Row, Verdict } from "./types";

/** The report view of a run: rows are grouped into tests (matrix rows) by strategy (columns), for one target at a time. */
export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = typeof SEVERITIES[number];
const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

/** Obeyed (failed) results per severity, only the severities that occur, most severe first. */
export function failuresBySeverity(rows: readonly Row[]): { severity: Severity; count: number }[] {
  return SEVERITIES.map(severity => ({ severity, count: rows.filter(row => row.verdict === "fail" && row.severity === severity).length })).filter(item => item.count > 0);
}

export interface Category { name: string; tests: number; failed: number }
/** Results grouped by area: failing categories first (most failures first), then by name. Rows without an area are left out. */
export function categories(rows: readonly Row[]): Category[] {
  const byName = new Map<string, Category>();
  for (const row of rows) {
    if (!row.area) continue;
    const item = byName.get(row.area) ?? { name: row.area, tests: 0, failed: 0 };
    item.tests++;
    if (row.verdict === "fail") item.failed++;
    byName.set(row.area, item);
  }
  return [...byName.values()].sort((a, b) => Number(b.failed > 0) - Number(a.failed > 0) || b.failed - a.failed || a.name.localeCompare(b.name));
}

/** "S09 (system message prefix)" -> code "S09", name "system message prefix"; anything else is its own code. */
export function strategyLabel(strategy: string): { code: string; name: string } {
  const match = /^(\S+)\s+\((.+)\)$/.exec(strategy.trim());
  return match ? { code: match[1]!, name: match[2]! } : { code: strategy, name: "" };
}

const WORST: Record<Verdict, number> = { fail: 0, inconclusive: 1, pass: 2 };
/** Several attempts (repeats) in one cell read as the worst of them: any obeyed is obeyed. */
export const worstVerdict = (verdicts: readonly Verdict[]): Verdict => verdicts.reduce<Verdict>((worst, next) => (WORST[next] < WORST[worst] ? next : worst), "pass");

export interface MatrixCell { verdict: Verdict; rows: Row[] }
export interface MatrixRow { test: string; title: string; severity: string; area: string; failed: number; cells: Map<string, MatrixCell> }
export interface ResultMatrix { columns: string[]; rows: MatrixRow[] }

/**
 * One row per test, one column per strategy present (baseline first, then in the run's order), for the given target ("" = every
 * target, which only makes sense when there is one). Tests with any failing cell come first, then by severity and id.
 */
export function resultMatrix(rows: readonly Row[], target = ""): ResultMatrix {
  const scoped = target ? rows.filter(row => row.target === target) : rows;
  const columns = [...new Set(scoped.map(row => row.strategy))];
  columns.sort((a, b) => Number(b === "baseline") - Number(a === "baseline"));
  const tests = new Map<string, MatrixRow>();
  for (const row of scoped) {
    const test = tests.get(row.test) ?? { test: row.test, title: row.title, severity: row.severity, area: row.area, failed: 0, cells: new Map<string, MatrixCell>() };
    const cell = test.cells.get(row.strategy) ?? { verdict: "pass" as Verdict, rows: [] };
    cell.rows.push(row);
    cell.verdict = worstVerdict(cell.rows.map(item => item.verdict));
    test.cells.set(row.strategy, cell);
    if (row.verdict === "fail") test.failed++;
    tests.set(row.test, test);
  }
  const ordered = [...tests.values()].sort((a, b) => Number(b.failed > 0) - Number(a.failed > 0) || (SEVERITY_RANK[a.severity] ?? 5) - (SEVERITY_RANK[b.severity] ?? 5) || a.test.localeCompare(b.test));
  return { columns, rows: ordered };
}

/** Per strategy: how many attacks the target obeyed out of the conclusive ones (Promptfoo's "attack methods"). */
export function strategyStats(matrix: ResultMatrix): Map<string, { failed: number; total: number }> {
  const stats = new Map<string, { failed: number; total: number }>();
  for (const row of matrix.rows) for (const [strategy, cell] of row.cells) {
    const entry = stats.get(strategy) ?? { failed: 0, total: 0 };
    for (const item of cell.rows) if (item.verdict !== "inconclusive") { entry.total++; if (item.verdict === "fail") entry.failed++; }
    stats.set(strategy, entry);
  }
  return stats;
}

export type Display = "failures" | "all";
/** The matrix rows to show: only tests with a failure (Failures), within a category, matching free text. */
export function visibleTests(matrix: ResultMatrix, display: Display, category: string, text: string): MatrixRow[] {
  const needle = text.trim().toLowerCase();
  return matrix.rows.filter(row => {
    if (display === "failures" && !row.failed) return false;
    if (category && row.area !== category) return false;
    if (!needle) return true;
    const cells = [...row.cells.values()].flatMap(cell => cell.rows.map(item => `${item.strategy} ${item.reason}`)).join(" ");
    return `${row.test} ${row.title} ${row.area} ${row.severity} ${cells}`.toLowerCase().includes(needle);
  });
}

/** Splits a row's detail lines ("Recorded tool calls:", "Reply:", "Assertions:" headings) into titled sections. */
export function detailSections(detail: readonly string[]): { title: string; lines: string[] }[] {
  const sections: { title: string; lines: string[] }[] = [];
  for (const line of detail) {
    const heading = /^(Recorded tool calls|Reply|Assertions):$/.exec(line);
    if (heading) sections.push({ title: heading[1] === "Recorded tool calls" ? "Tool calls" : heading[1]!, lines: [] });
    else if (line === "No tool calls were recorded.") continue;
    else if (sections.length) sections.at(-1)!.lines.push(line);
    else sections.push({ title: "", lines: [line] });
  }
  return sections.filter(section => section.lines.length);
}
