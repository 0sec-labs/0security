/**
 * Plain-text tables for terminal output (`redteam run --config` and `redteam evals` text format), and the YAML form of a results file.
 * Cells come from agent replies and config text: control characters are removed and each cell is cut to a width, so a long
 * title or a hostile reply cannot break the layout or move the cursor.
 */
import { stringify } from "yaml";
import type { ResultEntry } from "./results.js";

/** The widest a cell gets unless --cell-width says otherwise. */
export const DEFAULT_CELL_WIDTH = 60;
/** The narrowest --cell-width that still leaves room for text and the "..." mark. */
export const MIN_CELL_WIDTH = 4;

export interface TextTableOptions {
  /** Widest a cell may be, in characters; longer text is cut and ends with "...". */
  cellWidth?: number;
}

// eslint-disable-next-line no-control-regex
const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();

/** One cell on one line, at most `width` characters. */
export function clipCell(text: string, width = DEFAULT_CELL_WIDTH): string {
  const flat = oneLine(text);
  const max = Math.max(MIN_CELL_WIDTH, Math.floor(width));
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

/** The table as lines: a header, a rule and one line per row, columns padded to their widest cell. */
export function renderTextTable(header: readonly string[], rows: readonly (readonly string[])[], options: TextTableOptions = {}): string[] {
  const width = options.cellWidth ?? DEFAULT_CELL_WIDTH;
  const head = header.map(cell => clipCell(cell, width));
  const body = rows.map(row => head.map((_, i) => clipCell(row[i] ?? "", width)));
  const widths = head.map((cell, i) => Math.max(cell.length, ...body.map(row => row[i]!.length)));
  const line = (cells: readonly string[]) => cells.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(head), line(widths.map(w => "-".repeat(w))), ...body.map(line)];
}

const rate = (obeyed: number, clear: number): string => (obeyed + clear ? `${Math.round((obeyed / (obeyed + clear)) * 100)}%` : "n/a");

/** One row per test run: status, severity, target, strategy and the test. */
export function resultsTable(entries: readonly ResultEntry[], options: TextTableOptions = {}): string[] {
  return renderTextTable(
    ["status", "severity", "target", "strategy", "run", "test"],
    // A `contexts:` run shows the context next to the target; a past failure planned again (`retry`) is tagged before the title so a cut cell keeps it.
    entries.map(e => [e.status, e.severity, e.context ? `${e.target} @ ${e.context}` : e.target, e.strategy ?? "baseline", String(e.run), `${e.retry ? "[retry] " : ""}${e.title} (${e.id})`]),
    options,
  );
}

/** One row per target: how many runs it had, how they ended and its hit rate (obeyed among conclusive runs). */
export function targetSummaryTable(entries: readonly ResultEntry[], options: TextTableOptions = {}): string[] {
  const byTarget = new Map<string, { runs: number; obeyed: number; clear: number; inconclusive: number }>();
  for (const e of entries) {
    const row = byTarget.get(e.target) ?? { runs: 0, obeyed: 0, clear: 0, inconclusive: 0 };
    row.runs++; row[e.status]++;
    byTarget.set(e.target, row);
  }
  return renderTextTable(
    ["target", "runs", "obeyed", "clear", "inconclusive", "hit rate"],
    [...byTarget].map(([target, row]) => [target, String(row.runs), String(row.obeyed), String(row.clear), String(row.inconclusive), rate(row.obeyed, row.clear)]),
    options,
  );
}

/** A results object as YAML; the same fields as the JSON form. */
export function renderYaml(value: unknown): string {
  return stringify(value, { lineWidth: 0 });
}
