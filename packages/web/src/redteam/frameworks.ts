/**
 * The Frameworks tab's model: framework cards, the framework picker and the control-to-tests drill-down. The server sends the cards
 * (the engine's numbers, the same `redteam report` prints); views from older servers get them computed here from the control rows.
 */
import type { ControlRow, FrameworkCard, Row } from "./types";

/** The URL value of a control focus: framework name and control id. */
export const controlKey = (row: Pick<ControlRow, "framework" | "id">): string => `${row.framework}|${row.id}`;

/** The control a focus value names, or undefined when the run has none such. */
export function controlFor(coverage: readonly ControlRow[], key: string | undefined): ControlRow | undefined {
  return key ? coverage.find(row => controlKey(row) === key) : undefined;
}

/** The rows a control drills down to: every result of the tests counted for it. */
export function rowsForControl<T extends Pick<Row, "test">>(rows: readonly T[], control: Pick<ControlRow, "testIds">): T[] {
  const ids = new Set(control.testIds ?? []);
  return rows.filter(row => ids.has(row.test));
}

/** Same rules as the engine's frameworkCards; used only when the server did not send cards. */
export function cardsFromRows(rows: readonly ControlRow[]): FrameworkCard[] {
  const cards = new Map<string, FrameworkCard>();
  for (const row of rows) {
    const card = cards.get(row.framework) ?? { framework: row.framework, controls: 0, pass: 0, fail: 0, untested: 0, notRun: 0, tests: 0, failedTests: 0, score: null };
    card.controls++; card[row.status]++; if (!row.tests) card.notRun++;
    card.tests += row.tests; card.failedTests += row.failed;
    cards.set(row.framework, card);
  }
  return [...cards.values()].map(card => ({ ...card, score: card.controls ? Math.round((card.pass / card.controls) * 100) : null }));
}

export const runCards = (run: { coverage: readonly ControlRow[]; frameworks?: readonly FrameworkCard[] }): FrameworkCard[] => (run.frameworks ? [...run.frameworks] : cardsFromRows(run.coverage));

export type ControlStatusFilter = "all" | ControlRow["status"];

/** The table rows under the picker: one framework (or all) and one status (or all). */
export function visibleControls(coverage: readonly ControlRow[], framework: string, status: ControlStatusFilter): ControlRow[] {
  return coverage.filter(row => (!framework || row.framework === framework) && (status === "all" || row.status === status));
}
