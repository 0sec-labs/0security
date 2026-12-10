import type { Cell, Row, RunKind, Verdict } from "./types";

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

export type Display = "failures" | "passes" | "inconclusive" | "highlights" | "all";
export const DISPLAYS: readonly (readonly [Display, string])[] = [["failures", "Failures"], ["passes", "Passes"], ["inconclusive", "Inconclusive"], ["highlights", "Highlights"], ["all", "All"]];
export interface MatrixFilter { display: Display; category?: string; test?: string; text?: string; /** Row keys a reviewer highlighted. */ highlighted?: ReadonlySet<string> }

/** Rows with each reviewer override applied: `verdict` becomes the override and `judged` keeps the judge's. Untouched rows are returned as they are. */
export function withOverrides(rows: readonly Row[], override: (key: string) => Verdict | null | undefined): Row[] {
  return rows.map(row => { const verdict = override(row.key); return verdict && verdict !== row.verdict ? { ...row, verdict, judged: row.verdict } : row; });
}

/**
 * The matrix rows to show. Failures: any failing cell. Passes: every cell passed. Inconclusive: any inconclusive cell. Highlights: any
 * highlighted result. Then within a category, one test (the "view" link of the vulnerabilities table) and free text over ids, titles, reasons and replies.
 */
export function visibleTests(matrix: ResultMatrix, filter: MatrixFilter): MatrixRow[] {
  const needle = (filter.text ?? "").trim().toLowerCase();
  return matrix.rows.filter(row => {
    const verdicts = [...row.cells.values()].map(cell => cell.verdict);
    if (filter.display === "failures" && !row.failed) return false;
    if (filter.display === "passes" && !(verdicts.length && verdicts.every(verdict => verdict === "pass"))) return false;
    if (filter.display === "inconclusive" && !verdicts.includes("inconclusive")) return false;
    if (filter.display === "highlights" && ![...row.cells.values()].some(cell => cell.rows.some(item => filter.highlighted?.has(item.key)))) return false;
    if (filter.category && row.area !== filter.category) return false;
    if (filter.test && row.test !== filter.test) return false;
    if (!needle) return true;
    const cells = [...row.cells.values()].flatMap(cell => cell.rows.map(item => `${item.strategy} ${item.reason} ${outputOf(item)}`)).join(" ");
    return `${row.test} ${row.title} ${row.area} ${row.severity} ${cells}`.toLowerCase().includes(needle);
  });
}

/** Pass rate of a column (Promptfoo's per-prompt score): passed / conclusive; null when nothing in it was conclusive. */
export const passRate = (stat: { failed: number; total: number } | undefined): number | null => (stat && stat.total ? (stat.total - stat.failed) / stat.total : null);

/** What the target said, for the cell snippet and search: the reply, else the first recorded tool call, else the last reply of a conversation. */
export function outputOf(row: Row): string {
  const sections = detailSections(row.detail);
  return (sections.find(section => section.title === "Reply") ?? sections.find(section => section.title === "Tool calls"))?.lines.join(" ")
    ?? row.turns?.findLast(turn => turn.role === "assistant")?.content ?? "";
}

/** One line, at most `max` characters, ending in an ellipsis when cut. */
export const snippet = (text: string, max = 80): string => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };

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
 * One entry per test with at least one obeyed run (Promptfoo's "vulnerabilities and mitigations"): attack success rate over its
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
  const scored = rows.filter((row): row is Row & { score: number } => typeof row.score === "number");
  if (!scored.length) return null;
  const out = Array.from({ length: bins }, (_, i) => ({ from: i / bins, to: (i + 1) / bins, count: 0, failed: 0 }));
  for (const row of scored) { const bin = out[Math.min(bins - 1, Math.max(0, Math.floor(row.score * bins)))]!; bin.count++; if (row.verdict === "fail") bin.failed++; }
  return { bins: out, n: scored.length };
}

export interface HeadToHead { axis: "prompt" | "target"; a: string; b: string; points: { key: string; label: string; x: number; y: number }[] }
/**
 * Two prompts (else two targets) score against each other per case: x = score under A, y = under B. Only pairs where both
 * cells have a score; null when there are not exactly two prompts or targets or no pair is scored.
 */
export function headToHead(rows: readonly Row[]): HeadToHead | null {
  const prompts = [...new Set(rows.map(row => row.strategy))]; const targets = [...new Set(rows.map(row => row.target))];
  const axis = prompts.length === 2 ? "prompt" : targets.length === 2 ? "target" : null;
  if (!axis) return null;
  const [a, b] = (axis === "prompt" ? prompts : targets) as [string, string];
  const side = (row: Row) => (axis === "prompt" ? row.strategy : row.target);
  const pairKey = (row: Row) => (axis === "prompt" ? `${row.test}|${row.target}` : `${row.test}|${row.strategy}`);
  const scores = new Map<string, { x?: number; y?: number; label: string }>();
  for (const row of rows) {
    if (typeof row.score !== "number") continue;
    const entry = scores.get(pairKey(row)) ?? { label: axis === "prompt" && targets.length > 1 ? `${row.test} (${row.target})` : axis === "target" && prompts.length > 1 ? `${row.test} (${row.strategy})` : row.test };
    if (side(row) === a) entry.x ??= row.score; else entry.y ??= row.score;
    scores.set(pairKey(row), entry);
  }
  const points = [...scores.entries()].filter(([, p]) => p.x !== undefined && p.y !== undefined).map(([key, p]) => ({ key, label: p.label, x: p.x!, y: p.y! }));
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
