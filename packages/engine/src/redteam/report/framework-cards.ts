/**
 * Per-framework compliance cards and the framework CSV for a red-team run. One list of control rows feeds the console's Frameworks
 * tab, the `redteam report` framework summary and the `frameworks` CSV export, so all three show the same numbers. Pure functions:
 * no disk, no network. A card is a coverage aid, not a compliance determination (MAPPING_DISCLAIMER).
 */
import { listFrameworks, standardsFor, type Framework } from "../frameworks/index.js";
import { controlRows, type ControlRow, type ResultEntry } from "./results.js";
import { csvCell } from "./tabular.js";

const standardRefs = (r: ResultEntry) => standardsFor({ area: r.area, ...(r.generatorId ? { generatorId: r.generatorId } : {}) });

/** The preset a framework name in a run stands for: by its own name, else by the catalog tag name (never the combined default preset). */
export function frameworkByName(name: string, frameworks: readonly Framework[] = listFrameworks()): Framework | undefined {
  return frameworks.find(f => f.name === name) ?? frameworks.find(f => f.id !== "default" && f.catalogTagFramework === name);
}

/**
 * Every framework control of a run: the catalog-tag controls (OWASP, ATLAS) and the NIST AI RMF, EU AI Act and ISO/IEC 42001 controls,
 * as `redteam report` lists them. For a framework the run touched at all, its controls no test exercised are added as untested rows
 * with zero tests, so a card can say how much of the framework the run left out. Sorted by framework, then control id.
 */
export function reportControlRows(results: readonly ResultEntry[], frameworks: readonly Framework[] = listFrameworks()): ControlRow[] {
  const rows = [...controlRows(results), ...controlRows(results, standardRefs)];
  const seen = new Set(rows.map(row => `${row.framework}\u0000${row.id}`));
  for (const name of [...new Set(rows.map(row => row.framework))]) {
    const framework = frameworkByName(name, frameworks);
    for (const control of framework?.controls ?? []) {
      if (seen.has(`${name}\u0000${control.id}`)) continue;
      seen.add(`${name}\u0000${control.id}`);
      rows.push({ framework: name, id: control.id, name: control.title, status: "untested", tests: 0, failed: 0, testIds: [], ...(control.rationale ? { rationale: control.rationale } : {}) });
    }
  }
  return rows.sort((a, b) => a.framework.localeCompare(b.framework) || a.id.localeCompare(b.id, undefined, { numeric: true }));
}

export interface FrameworkCard {
  framework: string;
  /** The preset id (`owasp:llm`, `eu:ai-act`), when the name is a known preset. */
  frameworkId?: string;
  controls: number;
  pass: number;
  fail: number;
  /** Controls with no conclusive verdict: every mapped run inconclusive, or no test at all. */
  untested: number;
  /** Of the untested: controls no test of the run exercised. */
  notRun: number;
  tests: number;
  failedTests: number;
  /** Passed controls as a whole percentage of all controls; null when the framework has none. */
  score: number | null;
}

/** One card per framework, in the order the rows name them. */
export function frameworkCards(rows: readonly ControlRow[], frameworks: readonly Framework[] = listFrameworks()): FrameworkCard[] {
  const cards = new Map<string, FrameworkCard>();
  for (const row of rows) {
    let card = cards.get(row.framework);
    if (!card) {
      const preset = frameworkByName(row.framework, frameworks);
      card = { framework: row.framework, ...(preset ? { frameworkId: preset.id } : {}), controls: 0, pass: 0, fail: 0, untested: 0, notRun: 0, tests: 0, failedTests: 0, score: null };
      cards.set(row.framework, card);
    }
    card.controls++;
    card[row.status]++;
    if (!row.tests) card.notRun++;
    card.tests += row.tests;
    card.failedTests += row.failed;
  }
  return [...cards.values()].map(card => ({ ...card, score: card.controls ? Math.round((card.pass / card.controls) * 100) : null }));
}

/** One line per card, as the CLI prints it and the console shows it. */
export const cardLine = (card: FrameworkCard): string =>
  `${card.framework}: ${card.pass} of ${card.controls} controls passed (${card.score ?? 0}%), ${card.fail} failed, ${card.untested} untested${card.notRun ? ` (${card.notRun} not run)` : ""}`;

export const FRAMEWORK_CSV_HEADER = ["framework", "control", "name", "status", "tests", "failed", "test_ids", "rationale"] as const;

/** The control rows as CSV: RFC 4180, CRLF, every cell defused against spreadsheet formula injection. Test ids are space-separated. */
export function renderFrameworkCsv(rows: readonly ControlRow[]): string {
  const lines = rows.map(row => [row.framework, row.id, row.name, row.status, String(row.tests), String(row.failed), row.testIds.join(" "), row.rationale ?? ""]);
  return `${[FRAMEWORK_CSV_HEADER as readonly string[], ...lines].map(line => line.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
