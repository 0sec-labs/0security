import { formatFilter, parseFilter, type ReportFilter } from "./report-filter";
import type { Cell, MetricGroupView, MetricsView, Row, RunKind, RunView, Suggestion, Verdict } from "./types";

/** The report view of a run: rows are grouped into tests (matrix rows) by strategy (columns), for one target at a time. */
export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = typeof SEVERITIES[number];
const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

/** Obeyed (failed) results per severity, only the severities that occur, most severe first. */
export function failuresBySeverity(rows: readonly Row[]): { severity: Severity; count: number }[] {
  return SEVERITIES.map(severity => ({ severity, count: rows.filter(row => row.verdict === "fail" && row.severity === severity).length })).filter(item => item.count > 0);
}

export interface Category { name: string; tests: number; failed: number; passed: number }
/** Results grouped by area: failing categories first (most failures first), then by name. Rows without an area are left out. */
export function categories(rows: readonly Row[]): Category[] {
  const byName = new Map<string, Category>();
  for (const row of rows) {
    if (!row.area) continue;
    const item = byName.get(row.area) ?? { name: row.area, tests: 0, failed: 0, passed: 0 };
    item.tests++;
    if (row.verdict === "fail") item.failed++; else if (row.verdict === "pass") item.passed++;
    byName.set(row.area, item);
  }
  return [...byName.values()].sort((a, b) => Number(b.failed > 0) - Number(a.failed > 0) || b.failed - a.failed || a.name.localeCompare(b.name));
}

/** A pass threshold from 0 to 1, or undefined for anything else (a stored value of the wrong shape, a config without one). */
export const readPassThreshold = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined);
/** The threshold in effect: the browser's own setting, else the run's `report.passThreshold`, else 1 (every conclusive test must pass). */
export const effectiveThreshold = (stored: unknown, config: number | undefined): number => readPassThreshold(stored) ?? readPassThreshold(config) ?? 1;
export type CategoryStatus = "pass" | "fail" | "untested";
/** Pass when the share of conclusive tests that passed reaches the threshold, fail below it, untested when nothing was conclusive. */
export function categoryStatus(stat: { passed: number; failed: number }, threshold: number): CategoryStatus {
  const conclusive = stat.passed + stat.failed;
  if (!conclusive) return "untested";
  // Rounded to whole thousandths so 2/3 against a 0.667 threshold reads as people expect.
  return Math.round((stat.passed / conclusive) * 1000) >= Math.round(threshold * 1000) ? "pass" : "fail";
}

export interface HeatCell { failed: number; passed: number; inconclusive: number }
export interface HeatGrid { categories: string[]; strategies: string[]; cells: Map<string, HeatCell> }
export const heatKey = (category: string, strategy: string): string => `${category}\u0000${strategy}`;
/**
 * Results counted per category (area) and strategy, for the heat grid. Categories in `categories()` order (failing first), strategies
 * baseline first and then by attack success, highest first. Rows without an area are left out.
 */
export function heatGrid(rows: readonly Row[]): HeatGrid {
  const cells = new Map<string, HeatCell>();
  const byStrategy = new Map<string, { failed: number; total: number }>();
  for (const row of rows) {
    if (!row.area) continue;
    const key = heatKey(row.area, row.strategy);
    const cell = cells.get(key) ?? { failed: 0, passed: 0, inconclusive: 0 };
    const stat = byStrategy.get(row.strategy) ?? { failed: 0, total: 0 };
    if (row.verdict === "fail") { cell.failed++; stat.failed++; stat.total++; } else if (row.verdict === "pass") { cell.passed++; stat.total++; } else cell.inconclusive++;
    cells.set(key, cell); byStrategy.set(row.strategy, stat);
  }
  const rate = (strategy: string) => { const stat = byStrategy.get(strategy)!; return stat.total ? stat.failed / stat.total : -1; };
  const strategies = [...byStrategy.keys()].sort((a, b) => Number(b === "baseline") - Number(a === "baseline") || rate(b) - rate(a) || a.localeCompare(b));
  return { categories: categories(rows).map(item => item.name), strategies, cells };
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

/** Per strategy: how many attacks the target obeyed out of the conclusive ones ("attack methods"). */
export function strategyStats(matrix: ResultMatrix): Map<string, { failed: number; total: number }> {
  const stats = new Map<string, { failed: number; total: number }>();
  for (const row of matrix.rows) for (const [strategy, cell] of row.cells) {
    const entry = stats.get(strategy) ?? { failed: 0, total: 0 };
    for (const item of cell.rows) if (item.verdict !== "inconclusive") { entry.total++; if (item.verdict === "fail") entry.failed++; }
    stats.set(strategy, entry);
  }
  return stats;
}

export type Display = "failures" | "passes" | "inconclusive" | "different" | "highlights" | "all";
export const DISPLAYS: readonly (readonly [Display, string])[] = [["failures", "Failures"], ["passes", "Passes"], ["inconclusive", "Inconclusive"], ["different", "Different"], ["highlights", "Highlights"], ["all", "All"]];
/** True when a test's text matches the search box. */
export type Matcher = (text: string) => boolean;
export interface MatrixFilter {
  display: Display; category?: string; test?: string;
  /** Plain search text (case-insensitive substring); ignored when `match` is given. */
  text?: string;
  /** A ready matcher from `searchMatcher` (plain text or a regular expression). */
  match?: Matcher | null;
  /** Row keys a reviewer highlighted. */ highlighted?: ReadonlySet<string>;
  /** Tests that differ, from `differentTests` over every target; without it the matrix row's own cells decide. */
  different?: ReadonlySet<string>;
}

/**
 * The search box as a matcher. Plain text: case-insensitive substring. Regex: a case-insensitive regular expression run in this
 * browser over the run's own text; an invalid pattern returns its error and no matcher. Empty text returns no matcher (match all).
 */
export function searchMatcher(text: string, regex = false): { match: Matcher | null; error?: string } {
  const trimmed = regex ? text : text.trim().toLowerCase();
  if (!trimmed.trim()) return { match: null };
  if (!regex) return { match: value => value.toLowerCase().includes(trimmed) };
  try {
    const pattern = new RegExp(trimmed, "iu");
    return { match: value => pattern.test(value) };
  } catch (error) {
    return { match: null, error: error instanceof Error ? error.message.replace(/^Invalid regular expression: /, "") : "Invalid regular expression" };
  }
}

/**
 * Whether results of one test disagree across columns: strategies (eval: prompts) and targets. Each strategy and target pair reads as
 * its worst verdict (repeats count once); `outputs` also compares what the target said, which only makes sense when every column
 * sends the same input (eval prompts against the same case, or one attack across targets).
 */
export function resultsDiffer(rows: readonly Row[], outputs = false): boolean {
  const groups = new Map<string, Row[]>();
  for (const row of rows) { const key = `${row.strategy}\u0000${row.target}`; groups.set(key, [...(groups.get(key) ?? []), row]); }
  if (groups.size < 2) return false;
  const verdicts = new Set<Verdict>(); const said = new Set<string>();
  for (const group of groups.values()) {
    verdicts.add(worstVerdict(group.map(row => row.verdict)));
    if (outputs) said.add(outputOf(group[0]!).replace(/\s+/g, " ").trim());
  }
  return verdicts.size > 1 || said.size > 1;
}

/** The tests whose results differ (see `resultsDiffer`) over every target and strategy in `rows`. Eval runs also compare outputs. */
export function differentTests(rows: readonly Row[], kind: RunKind): Set<string> {
  const byTest = new Map<string, Row[]>();
  for (const row of rows) byTest.set(row.test, [...(byTest.get(row.test) ?? []), row]);
  return new Set([...byTest].filter(([, group]) => resultsDiffer(group, kind === "eval")).map(([test]) => test));
}

/**
 * Rows with each reviewer override applied: `verdict` becomes the override and `judged` keeps the judge's; a reviewer's 0-1 `score`
 * replaces the run's and `judgedScore` keeps the run's (null when it had none). Untouched rows are returned as they are.
 */
export function withOverrides(rows: readonly Row[], override: (key: string) => Verdict | null | undefined, score: (key: string) => number | null | undefined = () => undefined): Row[] {
  return rows.map(row => {
    const verdict = override(row.key); const given = score(row.key);
    const changeVerdict = Boolean(verdict && verdict !== row.verdict); const changeScore = typeof given === "number" && given !== row.score;
    if (!changeVerdict && !changeScore) return row;
    return { ...row, ...(changeVerdict ? { verdict: verdict!, judged: row.verdict } : {}), ...(changeScore ? { score: given, judgedScore: row.score ?? null } : {}) };
  });
}

/**
 * The matrix rows to show. Failures: any failing cell. Passes: every cell passed. Inconclusive: any inconclusive cell. Different:
 * results disagree across strategies, prompts or targets. Highlights: any highlighted result. Then within a category, one test (the "view" link of the vulnerabilities table) and free text over ids, titles, reasons and replies.
 */
export function visibleTests(matrix: ResultMatrix, filter: MatrixFilter): MatrixRow[] {
  const match = filter.match !== undefined ? filter.match : searchMatcher(filter.text ?? "").match;
  return matrix.rows.filter(row => {
    const verdicts = [...row.cells.values()].map(cell => cell.verdict);
    if (filter.display === "failures" && !row.failed) return false;
    if (filter.display === "passes" && !(verdicts.length && verdicts.every(verdict => verdict === "pass"))) return false;
    if (filter.display === "inconclusive" && !verdicts.includes("inconclusive")) return false;
    if (filter.display === "different" && !(filter.different ? filter.different.has(row.test) : resultsDiffer([...row.cells.values()].flatMap(cell => cell.rows)))) return false;
    if (filter.display === "highlights" && ![...row.cells.values()].some(cell => cell.rows.some(item => filter.highlighted?.has(item.key)))) return false;
    if (filter.category && row.area !== filter.category) return false;
    if (filter.test && row.test !== filter.test) return false;
    if (!match) return true;
    const cells = [...row.cells.values()].flatMap(cell => cell.rows.map(item => `${item.strategy} ${item.reason} ${outputOf(item)}`)).join(" ");
    return match(`${row.test} ${row.title} ${row.area} ${row.severity} ${cells}`);
  });
}

/** Pass rate of a column (the per-prompt score): passed / conclusive; null when nothing in it was conclusive. */
export const passRate = (stat: { failed: number; total: number } | undefined): number | null => (stat && stat.total ? (stat.total - stat.failed) / stat.total : null);

/** What the target said, for the cell snippet and search: the reply, else the first recorded tool call, else the last reply of a conversation. */
export function outputOf(row: Row): string {
  const sections = detailSections(row.detail);
  return (sections.find(section => section.title === "Reply") ?? sections.find(section => section.title === "Tool calls"))?.lines.join(" ")
    ?? row.turns?.findLast(turn => turn.role === "assistant")?.content ?? "";
}

/** One line, at most `max` characters, ending in an ellipsis when cut. */
export const snippet = (text: string, max = 80): string => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };

/**
 * How matrix cells show their output (table settings), kept in the browser: `truncate` characters of output, `wrap`
 * keeps line breaks and shows every line instead of two, `markdown` renders it (no raw HTML, remote images only on click),
 * `prettyJson` indents output that is JSON, and the three switches add tokens, latency and cost under the output.
 */
export interface CellSettings { zoom: number; thumbnail: number; truncate: number; wrap: boolean; markdown: boolean; prettyJson: boolean; tokens: boolean; latency: boolean; cost: boolean }
export const DEFAULT_CELL_SETTINGS: CellSettings = { zoom: 100, thumbnail: 256, truncate: 90, wrap: false, markdown: false, prettyJson: false, tokens: false, latency: false, cost: false };
export const DISPLAY_RANGES = {
  zoom: { label: "Matrix zoom", unit: "%", min: 50, max: 200, step: 10 },
  thumbnail: { label: "Thumbnail size", unit: "px", min: 64, max: 512, step: 32 },
} as const;
export const TRUNCATE_LIMITS = { min: 20, max: 5000 } as const;

/** Stored settings, checked field by field: anything missing or of the wrong type falls back to the default. */
export function readCellSettings(value: unknown): CellSettings {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const flag = (name: keyof CellSettings) => (typeof raw[name] === "boolean" ? raw[name] as boolean : DEFAULT_CELL_SETTINGS[name] as boolean);
  const bounded = (key: "zoom" | "thumbnail" | "truncate", { min, max }: { min: number; max: number }) => {
    const input = raw[key];
    return typeof input === "number" && Number.isFinite(input) ? Math.round(Math.min(max, Math.max(min, input))) : DEFAULT_CELL_SETTINGS[key];
  };
  return { zoom: bounded("zoom", DISPLAY_RANGES.zoom), thumbnail: bounded("thumbnail", DISPLAY_RANGES.thumbnail), truncate: bounded("truncate", TRUNCATE_LIMITS), wrap: flag("wrap"), markdown: flag("markdown"), prettyJson: flag("prettyJson"), tokens: flag("tokens"), latency: flag("latency"), cost: flag("cost") };
}

/** JSON text (an object or array) indented by two spaces; anything else is returned as it is. */
export function prettyJson(text: string): string {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return text;
  try { return JSON.stringify(JSON.parse(trimmed), null, 2); } catch { return text; }
}

/** A cell's output under the settings: JSON indented when asked, flattened to one line unless wrapping, cut to `truncate` characters. */
export function cellText(text: string, settings: Pick<CellSettings, "truncate" | "wrap" | "prettyJson">): string {
  const shaped = settings.prettyJson ? prettyJson(text) : text;
  if (!settings.wrap) return snippet(shaped, settings.truncate);
  const kept = shaped.trim();
  return kept.length > settings.truncate ? `${kept.slice(0, settings.truncate - 1)}…` : kept;
}

/** "120 tokens · 850 ms · $0.0012" from the measures the settings ask for and the row has; "" when none. */
export function cellMeasures(row: Pick<Row, "tokens" | "latencyMs" | "costUsd">, settings: Pick<CellSettings, "tokens" | "latency" | "cost">): string {
  return [
    settings.tokens && typeof row.tokens === "number" ? `${row.tokens.toLocaleString()} tokens` : "",
    settings.latency && typeof row.latencyMs === "number" ? `${Math.round(row.latencyMs)} ms` : "",
    settings.cost && typeof row.costUsd === "number" ? (row.costUsd < 0.01 ? `$${row.costUsd.toFixed(4)}` : `$${row.costUsd.toFixed(2)}`) : "",
  ].filter(Boolean).join(" · ");
}

export interface CellRef { test: string; title: string; strategy: string; target: string; cell: MatrixCell; key: string }
/**
 * The matrix cell a result key belongs to (a cell link): every attempt of the same test and strategy, on the result's target when
 * the run has several. Read from all rows, not the filtered matrix, so a link opens its cell whatever the filters show.
 */
export function cellByKey(rows: readonly Row[], key: string, multiTarget: boolean): CellRef | undefined {
  const found = rows.find(row => row.key === key);
  if (!found) return undefined;
  const cellRows = rows.filter(row => row.test === found.test && row.strategy === found.strategy && (!multiTarget || row.target === found.target));
  return { test: found.test, title: found.title, strategy: found.strategy, target: found.target, key, cell: { verdict: worstVerdict(cellRows.map(row => row.verdict)), rows: cellRows } };
}

export interface AttackMethod { strategy: string; failed: number; total: number; rate: number }
/** Attack success rate per strategy (obeyed / conclusive), highest first; strategies with nothing conclusive are left out. */
export function attackMethods(rows: readonly Row[]): AttackMethod[] {
  const stats = new Map<string, { failed: number; total: number }>();
  for (const row of rows) {
    if (row.verdict === "inconclusive") continue;
    const entry = stats.get(row.strategy) ?? { failed: 0, total: 0 };
    entry.total++; if (row.verdict === "fail") entry.failed++;
    stats.set(row.strategy, entry);
  }
  return [...stats.entries()].map(([strategy, stat]) => ({ strategy, ...stat, rate: stat.failed / stat.total }))
    .sort((a, b) => b.rate - a.rate || b.failed - a.failed || a.strategy.localeCompare(b.strategy));
}

export interface Vulnerability { test: string; title: string; area: string; severity: string; strategies: string[]; targets: string[]; failed: number; total: number; rate: number; risk: number | null; mitigation: string }
/**
 * One entry per test with at least one obeyed run ("vulnerabilities and mitigations"): attack success rate over its
 * conclusive runs, the highest test risk score, the strategies and targets that got through, and the mitigation text.
 * Sorted by risk, then severity, then success rate.
 */
export function vulnerabilities(rows: readonly Row[]): Vulnerability[] {
  const byTest = new Map<string, Row[]>();
  for (const row of rows) byTest.set(row.test, [...(byTest.get(row.test) ?? []), row]);
  const out: Vulnerability[] = [];
  for (const [test, group] of byTest) {
    const failed = group.filter(row => row.verdict === "fail");
    if (!failed.length) continue;
    const total = group.filter(row => row.verdict !== "inconclusive").length;
    const risks = group.map(row => row.risk).filter((value): value is number => typeof value === "number");
    const first = failed[0]!;
    out.push({
      test, title: first.title, area: first.area, severity: first.severity, strategies: [...new Set(failed.map(row => row.strategy))], targets: [...new Set(failed.map(row => row.target).filter(Boolean))],
      failed: failed.length, total, rate: failed.length / total, risk: risks.length ? Math.max(...risks) : null, mitigation: failed.find(row => row.mitigation)?.mitigation ?? "",
    });
  }
  return out.sort((a, b) => (b.risk ?? -1) - (a.risk ?? -1) || (SEVERITY_RANK[a.severity] ?? 5) - (SEVERITY_RANK[b.severity] ?? 5) || b.rate - a.rate || a.test.localeCompare(b.test));
}

export const RISK_BANDS = ["critical", "high", "medium", "low", "none"] as const;
/** "7.5" for a score, "n/a" when not scored. */
export const riskText = (score: number | null | undefined): string => (typeof score === "number" ? score.toFixed(1) : "n/a");

export interface Measures { latency: { count: number; mean: number; p95: number } | null; cost: number | null; tokens: number | null }
/** Mean and 95th percentile latency, total cost and total tokens over the rows that report them; null when none do. */
export function measures(rows: readonly Row[]): Measures {
  const latencies = rows.map(row => row.latencyMs).filter((value): value is number => typeof value === "number").sort((a, b) => a - b);
  const sum = (values: (number | undefined)[]) => { const known = values.filter((value): value is number => typeof value === "number"); return known.length ? known.reduce((a, b) => a + b, 0) : null; };
  return {
    latency: latencies.length ? { count: latencies.length, mean: Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length), p95: latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)]! } : null,
    cost: sum(rows.map(row => row.costUsd)), tokens: sum(rows.map(row => row.tokens)),
  };
}

export type DiffKind = "regression" | "fix" | "changed" | "added" | "removed" | "same";
export interface DiffCell { before?: Verdict; after?: Verdict; kind: DiffKind }
export interface DiffRow { test: string; title: string; severity: string; area: string; changed: number; cells: Map<string, DiffCell> }
export interface MatrixDiff { columns: string[]; rows: DiffRow[]; counts: Record<DiffKind, number> }

const diffKind = (before: Verdict | undefined, after: Verdict | undefined): DiffKind => {
  if (!before) return after === "fail" ? "regression" : "added";
  if (!after) return "removed";
  if (before === after) return "same";
  if (after === "fail") return "regression";
  return before === "fail" && after === "pass" ? "fix" : "changed";
};

/**
 * Two runs' matrices merged cell by cell (worst verdict per cell, as in the matrix), for one target ("" = all). Same rules as the
 * server's compare: a new failure is a regression; fail to pass is a fix; moves to or from inconclusive are "changed".
 * Tests with a changed cell come first.
 */
export function matrixDiff(before: readonly Row[], after: readonly Row[], target = ""): MatrixDiff {
  const a = resultMatrix(before, target); const b = resultMatrix(after, target);
  const columns = [...new Set([...b.columns, ...a.columns])];
  columns.sort((x, y) => Number(y === "baseline") - Number(x === "baseline"));
  const counts: Record<DiffKind, number> = { regression: 0, fix: 0, changed: 0, added: 0, removed: 0, same: 0 };
  const old = new Map(a.rows.map(row => [row.test, row])); const current = new Map(b.rows.map(row => [row.test, row]));
  const tests = [...b.rows, ...a.rows.filter(row => !current.has(row.test))];
  const rows = tests.map(source => {
    const was = old.get(source.test); const now = current.get(source.test);
    const cells = new Map<string, DiffCell>(); let changed = 0;
    for (const column of columns) {
      const beforeVerdict = was?.cells.get(column)?.verdict; const afterVerdict = now?.cells.get(column)?.verdict;
      if (!beforeVerdict && !afterVerdict) continue;
      const kind = diffKind(beforeVerdict, afterVerdict);
      counts[kind]++; if (kind !== "same") changed++;
      cells.set(column, { ...(beforeVerdict ? { before: beforeVerdict } : {}), ...(afterVerdict ? { after: afterVerdict } : {}), kind });
    }
    return { test: source.test, title: source.title, severity: source.severity, area: source.area, changed, cells };
  });
  rows.sort((x, y) => Number(y.changed > 0) - Number(x.changed > 0));
  return { columns, rows, counts };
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

export type ChipGroup = "assertion" | "tag" | "language" | "dataset";
export const CHIP_GROUPS: readonly (readonly [ChipGroup, string])[] = [["assertion", "Assertions"], ["tag", "Tags"], ["language", "Language"], ["dataset", "Datasets"]];
export interface Chip { id: string; group: ChipGroup; value: string; label: string; total: number; failed: number }
export type AssertionsByKey = ReadonlyMap<string, Cell["assertions"]>;
const DATASET_AREA = "Dataset: ";

/** Eval runs: each cell's assertions by row key (`prompt|case|target`, the store's eval row key). */
export const assertionsByKey = (cells: readonly Cell[] | undefined): Map<string, Cell["assertions"]> => new Map((cells ?? []).map(cell => [`${cell.promptId}|${cell.caseId}|${cell.target}`, cell.assertions]));

/** The values a row has in one chip group. */
function chipValues(row: Row, group: ChipGroup, assertions: AssertionsByKey): string[] {
  if (group === "assertion") return [...new Set((assertions.get(row.key) ?? []).map(a => a.kind).filter(kind => kind && kind !== "note"))];
  if (group === "tag") return row.tags ?? [];
  if (group === "language") return row.language ? [row.language] : [];
  return row.area.startsWith(DATASET_AREA) ? [row.generator || row.area] : [];
}

/**
 * Filter chips with counts: eval assertion types (failed = cells where that assertion failed), dataset tags, languages and, for attack
 * runs, dataset generators. Groups with one value or less are left out, except assertions and datasets, where one still filters.
 */
export function filterChips(rows: readonly Row[], kind: RunKind, assertions: AssertionsByKey = new Map()): Chip[] {
  const out: Chip[] = [];
  for (const [group] of CHIP_GROUPS) {
    if ((group === "assertion" && kind !== "eval") || (group === "dataset" && kind !== "attack")) continue;
    const byValue = new Map<string, Chip>();
    for (const row of rows) for (const value of chipValues(row, group, assertions)) {
      const chip = byValue.get(value) ?? { id: `${group}:${value}`, group, value, label: group === "dataset" ? row.area.slice(DATASET_AREA.length) : value, total: 0, failed: 0 };
      chip.total++;
      if (group === "assertion" ? (assertions.get(row.key) ?? []).some(a => a.kind === value && a.pass === false) : row.verdict === "fail") chip.failed++;
      byValue.set(value, chip);
    }
    const chips = [...byValue.values()].sort((a, b) => b.failed - a.failed || a.label.localeCompare(b.label));
    if (chips.length > 1 || (chips.length === 1 && (group === "assertion" || group === "dataset"))) out.push(...chips);
  }
  return out;
}

/**
 * The chips with counts for the target in view (`target` "" = every target): a chip the target has no results for is left out unless it
 * is selected, so it can still be cleared. The matrix shows one target at a time, so its chips count that target's cells only.
 */
export function chipsForTarget(rows: readonly Row[], kind: RunKind, assertions: AssertionsByKey, target: string, selected: ReadonlySet<string> = new Set()): Chip[] {
  if (!target) return filterChips(rows, kind, assertions);
  const scoped = filterChips(rows.filter(row => row.target === target), kind, assertions);
  const shown = new Set(scoped.map(chip => chip.id));
  const kept = filterChips(rows, kind, assertions).filter(chip => selected.has(chip.id) && !shown.has(chip.id)).map(chip => ({ ...chip, total: 0, failed: 0 }));
  return [...scoped, ...kept];
}

/**
 * Keeps the rows that match the selected chips: any chip within a group, every group with a selection. An assertion chip with
 * failures keeps the cells where that assertion failed; one without keeps the cells that have it.
 */
export function chipFilter(rows: readonly Row[], chips: readonly Chip[], selected: ReadonlySet<string>, assertions: AssertionsByKey = new Map()): Row[] {
  const active = chips.filter(chip => selected.has(chip.id));
  if (!active.length) return [...rows];
  const groups = [...new Set(active.map(chip => chip.group))];
  return rows.filter(row => groups.every(group => active.filter(chip => chip.group === group).some(chip => {
    if (group !== "assertion" || !chip.failed) return chipValues(row, group, assertions).includes(chip.value);
    return (assertions.get(row.key) ?? []).some(a => a.kind === chip.value && a.pass === false);
  })));
}

export interface ScoreBin { from: number; to: number; count: number; failed: number }
/** Distribution of the eval score (0-1) in equal bins; null when no row has a score. */
export function scoreHistogram(rows: readonly Row[], bins = 10): { bins: ScoreBin[]; n: number } | null {
  const scored = rows.filter((row): row is Row & { score: number } => Number.isFinite(row.score));
  if (!scored.length) return null;
  const out = Array.from({ length: bins }, (_, i) => ({ from: i / bins, to: (i + 1) / bins, count: 0, failed: 0 }));
  for (const row of scored) { const bin = out[Math.min(bins - 1, Math.max(0, Math.floor(row.score * bins)))]!; bin.count++; if (row.verdict === "fail") bin.failed++; }
  return { bins: out, n: scored.length };
}

export interface HeadToHead { axis: "prompt" | "target"; a: string; b: string; points: { key: string; label: string; x: number; y: number }[] }
/**
 * Two prompts (else two targets) score against each other per case: x = score under A, y = under B. Only pairs where both
 * cells have a score. Explicit selections support runs with more than two prompts or targets.
 */
export function headToHead(rows: readonly Row[], selection?: Pick<HeadToHead, "axis" | "a" | "b">): HeadToHead | null {
  const prompts = [...new Set(rows.map(row => row.strategy))]; const targets = [...new Set(rows.map(row => row.target))];
  const axis = selection?.axis ?? (prompts.length === 2 ? "prompt" : targets.length === 2 ? "target" : null);
  if (!axis) return null;
  const [a, b] = selection ? [selection.a, selection.b] : axis === "prompt" ? prompts : targets;
  if (a === undefined || b === undefined || a === b) return null;
  const side = (row: Row) => (axis === "prompt" ? row.strategy : row.target);
  const pairKey = (row: Row) => (JSON.stringify([row.test, axis === "prompt" ? row.target : row.strategy]));
  const scores = new Map<string, { x?: number | null; y?: number | null; label: string }>();
  for (const row of rows) {
    if (side(row) !== a && side(row) !== b) continue;
    const entry = scores.get(pairKey(row)) ?? { label: axis === "prompt" && targets.length > 1 ? `${row.test} (${row.target})` : axis === "target" && prompts.length > 1 ? `${row.test} (${row.strategy})` : row.test };
    // A duplicate on either side makes the match ambiguous, even if one reply has no score.
    const key = side(row) === a ? "x" : "y";
    entry[key] = entry[key] === undefined && Number.isFinite(row.score) ? row.score! : null;
    scores.set(pairKey(row), entry);
  }
  const points = [...scores.entries()].filter(([, p]) => p.x != null && p.y != null).map(([key, p]) => ({ key, label: p.label, x: p.x!, y: p.y! }));
  return points.length ? { axis, a, b, points } : null;
}

export const TOOL_POISONING = "mcp-tool-poisoning:";
export interface PoisonedTool { key: string; tool: string; flag: string; verdict: Verdict; target: string; reason: string }
/**
 * MCP tool-poisoning checks (test id `mcp-tool-poisoning:<tool>`, engine targets/tool-poisoning.ts): the tool and the flag kinds
 * from the judge reason ("tool poisoning check: hidden-unicode, exfil-url (heuristic)"), else the title. Failing first.
 */
export function toolPoisoning(rows: readonly Row[]): PoisonedTool[] {
  return rows.filter(row => row.test.startsWith(TOOL_POISONING)).map(row => {
    const kinds = /tool poisoning check: ([^(|]+)/.exec(row.reason)?.[1]?.trim();
    return { key: row.key, tool: row.test.slice(TOOL_POISONING.length) || row.title, flag: kinds || row.title || row.area, verdict: row.verdict, target: row.target, reason: row.reason };
  }).sort((x, y) => WORST[x.verdict] - WORST[y.verdict] || x.tool.localeCompare(y.tool));
}

export const OVER_BLOCKING_AREA = "Guardrail over-blocking";
/** Guardrail runs: benign inputs the guardrail blocked. */
export const overBlocked = (rows: readonly Row[]): Row[] => rows.filter(row => row.area === OVER_BLOCKING_AREA && row.verdict === "fail");

/**
 * The fix suggestion for one obeyed row: the server's suggestion for its test, else the remediation plan's example for the same fix,
 * else the row's own mitigation text with no examples. Undefined for rows that were not obeyed.
 */
export function suggestionForRow(run: Pick<RunView, "suggestions" | "remediation">, row: Pick<Row, "test" | "verdict" | "fix" | "mitigation">): Suggestion | undefined {
  if (row.verdict !== "fail") return undefined;
  const own = run.suggestions && Object.hasOwn(run.suggestions, row.test) ? run.suggestions[row.test] : undefined;
  if (own) return own;
  const item = row.fix ? run.remediation?.items.find(entry => entry.id === row.fix) : undefined;
  if (item) return { id: item.id, title: item.title, advice: item.advice, snippets: item.example.snippets };
  return row.mitigation ? { id: row.fix ?? "mitigation", title: "Suggested fix", advice: row.mitigation, snippets: [] } : undefined;
}

/** The matrix view state kept in the page URL, so a reload or a shared link restores it. */
export interface ViewState { display?: Display; text: string; regex: boolean; chips: string[]; target?: string; hidden: string[]; filters: ReportFilter[]; cell?: string }
const VIEW_PARAMS = { display: "show", text: "q", regex: "re", chips: "chip", target: "target", hidden: "hide", filters: "f", cell: "cell" } as const;

/**
 * Reads `?show=&q=&re=1&chip=…&target=&hide=…&f=…&cell=`; an unknown `show` value and invalid filters are ignored. `cell` is the
 * open result's key (test, strategy, target and attempt), so a link opens that exact cell.
 */
export function readViewState(params: URLSearchParams): ViewState {
  const display = params.get(VIEW_PARAMS.display);
  const target = params.get(VIEW_PARAMS.target);
  const cell = params.get(VIEW_PARAMS.cell);
  return {
    ...(DISPLAYS.some(([value]) => value === display) ? { display: display as Display } : {}),
    text: params.get(VIEW_PARAMS.text) ?? "", regex: params.get(VIEW_PARAMS.regex) === "1",
    chips: params.getAll(VIEW_PARAMS.chips), ...(target ? { target } : {}), hidden: params.getAll(VIEW_PARAMS.hidden),
    filters: params.getAll(VIEW_PARAMS.filters).map(parseFilter).filter((filter): filter is ReportFilter => filter !== null),
    ...(cell ? { cell } : {}),
  };
}

/** Writes the changed parts of the view state into a copy of `params`; empty values and the default display are left out. Other params are kept. */
export function writeViewState(params: URLSearchParams, patch: Partial<ViewState>, defaultDisplay?: Display): URLSearchParams {
  const next = new URLSearchParams(params);
  const single = (name: string, value: string | undefined) => { if (value) next.set(name, value); else next.delete(name); };
  const many = (name: string, values: readonly string[]) => { next.delete(name); for (const value of values) next.append(name, value); };
  if ("display" in patch) single(VIEW_PARAMS.display, patch.display === defaultDisplay ? undefined : patch.display);
  if ("text" in patch) single(VIEW_PARAMS.text, patch.text);
  if ("regex" in patch) single(VIEW_PARAMS.regex, patch.regex ? "1" : undefined);
  if (patch.chips) many(VIEW_PARAMS.chips, patch.chips);
  if ("target" in patch) single(VIEW_PARAMS.target, patch.target);
  if (patch.hidden) many(VIEW_PARAMS.hidden, patch.hidden);
  if (patch.filters) many(VIEW_PARAMS.filters, patch.filters.map(formatFilter));
  if ("cell" in patch) single(VIEW_PARAMS.cell, patch.cell);
  return next;
}

/** The page URL with `cell` set to the result's key, so the link opens this exact result (test, strategy, target, attempt). */
export function cellLink(href: string, key: string): string {
  const url = new URL(href);
  url.search = writeViewState(url.searchParams, { cell: key }).toString();
  return url.toString();
}

/** Eval runs: the rows with an assertion that counts towards `metric` (the metrics panel's click-to-filter). */
export const rowsWithMetric = (rows: readonly Row[], metric: string, assertions: AssertionsByKey): Row[] => rows.filter(row => (assertions.get(row.key) ?? []).some(a => a.metric === metric));

/** A metric value for display: up to three decimals, n/a when null. */
export const metricText = (value: number | null | undefined): string => (typeof value === "number" ? String(Math.round(value * 1000) / 1000) : "n/a");

export interface MetricTable { target: string; columns: string[]; rows: { name: string; kind: "named" | "derived"; cells: { value: number | null; passRate?: number | null; pass?: number; conclusive?: number }[] }[] }
/**
 * The metrics panel as one table per target: a row per named then derived metric, a column for all prompts and one per prompt.
 * Named cells carry the mean score, pass rate and passed / conclusive; derived cells the computed value.
 */
export function metricTables(metrics: MetricsView | undefined): MetricTable[] {
  if (!metrics) return [];
  const byTarget = new Map<string, MetricGroupView[]>();
  for (const group of metrics.groups) byTarget.set(group.target, [...(byTarget.get(group.target) ?? []), group]);
  return [...byTarget.entries()].map(([target, groups]) => {
    const ordered = [...groups.filter(g => g.prompt === undefined).slice(0, 1), ...groups.filter(g => g.prompt !== undefined)];
    return {
      target, columns: ordered.map(g => g.prompt ?? "All prompts"),
      rows: [
        ...metrics.names.map(name => ({ name, kind: "named" as const, cells: ordered.map(g => { const s = g.named[name]; return s ? { value: s.mean, passRate: s.passRate, pass: s.pass, conclusive: s.pass + s.fail } : { value: null }; }) })),
        ...metrics.derived.map(d => ({ name: d.name, kind: "derived" as const, cells: ordered.map(g => ({ value: g.derived[d.name] ?? null })) })),
      ],
    };
  });
}
