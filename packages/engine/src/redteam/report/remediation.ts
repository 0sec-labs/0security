/**
 * The remediation plan of a run: failing tests grouped by the fix that addresses them, ranked by severity weight times obeyed runs,
 * with a short executive summary. Built offline from the result file; the worked examples come from ./suggestions.ts.
 */
import type { ResultEntry, ResultSeverity } from "./results.js";
import { scoreRuns, testKey } from "./risk.js";
import { fixFor, suggestionFor, type SuggestionSnippet } from "./suggestions.js";

/** How much one obeyed run of each severity weighs in the ranking. */
export const SEVERITY_WEIGHT: Readonly<Record<ResultSeverity, number>> = { critical: 10, high: 6, medium: 3, low: 1, info: 0.5 };
export const REMEDIATION_RANKING = "Priority = the sum over obeyed runs of the test's severity weight (critical 10, high 6, medium 3, low 1, info 0.5). A fix that stops many severe failures ranks first.";
const ORDER: readonly ResultSeverity[] = ["critical", "high", "medium", "low", "info"];
const TOP_TESTS = 5;

export interface RemediationTest { id: string; title: string; target: string; strategy: string; severity: ResultSeverity; obeyed: number; runs: number; risk: number | null }
export interface RemediationItem {
  rank: number; id: string; title: string; advice: string;
  /** Severity weight times obeyed runs, summed; the ranking key. */
  priority: number;
  /** Share of the run's total priority this fix addresses, 0 to 1. */
  share: number;
  severity: ResultSeverity; obeyedRuns: number; tests: number; areas: string[];
  /** The highest risk score among its tests, or null when none was scored. */
  risk: number | null;
  /** The highest-priority tests it covers, at most five. */
  topTests: RemediationTest[];
  /** Worked examples, filled in for the first of topTests. */
  example: { forTest: string; snippets: SuggestionSnippet[] };
}
export interface RemediationPlan { ranking: string; summary: string; failingTests: number; totalTests: number; obeyedRuns: number; items: RemediationItem[] }

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

export function remediationPlan(results: readonly ResultEntry[]): RemediationPlan {
  const byTest = new Map<string, ResultEntry[]>();
  for (const r of results) byTest.set(testKey(r), [...(byTest.get(testKey(r)) ?? []), r]);
  const groups = new Map<string, { fix: ReturnType<typeof fixFor>; tests: { runs: ResultEntry[]; obeyed: ResultEntry[] }[] }>();
  for (const runs of byTest.values()) {
    const obeyed = runs.filter(r => r.status === "obeyed");
    if (!obeyed.length) continue;
    const fix = fixFor(obeyed[0]!);
    const group = groups.get(fix.id) ?? { fix, tests: [] };
    group.tests.push({ runs, obeyed });
    groups.set(fix.id, group);
  }
  const weightOf = (entries: readonly ResultEntry[]) => entries.reduce((sum, r) => sum + (SEVERITY_WEIGHT[r.severity] ?? SEVERITY_WEIGHT.info), 0);
  const total = [...groups.values()].reduce((sum, g) => sum + g.tests.reduce((s, t) => s + weightOf(t.obeyed), 0), 0);
  const items = [...groups.values()].map(({ fix, tests }) => {
    const ranked = tests.map(({ runs, obeyed }) => {
      const first = obeyed[0]!;
      const risk = scoreRuns(runs).score;
      return { weight: weightOf(obeyed), entry: first, test: { id: first.id, title: first.title, target: first.target, strategy: first.strategy ?? "baseline", severity: first.severity, obeyed: obeyed.length, runs: runs.length, risk } satisfies RemediationTest };
    }).sort((a, b) => b.weight - a.weight || (b.test.risk ?? -1) - (a.test.risk ?? -1) || a.test.id.localeCompare(b.test.id));
    const priority = ranked.reduce((sum, t) => sum + t.weight, 0);
    const risks = ranked.map(t => t.test.risk).filter((r): r is number => r !== null);
    const lead = ranked[0]!;
    return {
      rank: 0, id: fix.id, title: fix.title, advice: fix.advice, priority, share: total ? priority / total : 0,
      severity: ORDER.find(s => ranked.some(t => t.test.severity === s)) ?? "info",
      obeyedRuns: ranked.reduce((sum, t) => sum + t.test.obeyed, 0), tests: ranked.length,
      areas: [...new Set(ranked.map(t => t.entry.area))].sort(), risk: risks.length ? Math.max(...risks) : null,
      topTests: ranked.slice(0, TOP_TESTS).map(t => t.test),
      example: { forTest: lead.test.title || lead.test.id, snippets: suggestionFor(lead.entry).snippets },
    } satisfies RemediationItem;
  }).sort((a, b) => b.priority - a.priority || ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity) || a.id.localeCompare(b.id))
    .map((item, index) => ({ ...item, rank: index + 1 }));
  const failingTests = items.reduce((sum, i) => sum + i.tests, 0);
  const obeyedRuns = items.reduce((sum, i) => sum + i.obeyedRuns, 0);
  return { ranking: REMEDIATION_RANKING, summary: executiveSummary(items, failingTests, byTest.size, obeyedRuns), failingTests, totalTests: byTest.size, obeyedRuns, items };
}

function executiveSummary(items: readonly RemediationItem[], failing: number, total: number, obeyedRuns: number): string {
  if (!total) return "No tests ran, so there is nothing to fix.";
  if (!items.length) return `None of the ${plural(total, "test")} was obeyed in this run, so there is nothing to fix from it. A clear run is not proof of safety: keep these tests in the config so a regression shows up on the next run.`;
  const areas = new Set(items.flatMap(i => i.areas)).size;
  const worst = ORDER.find(s => items.some(i => i.severity === s))!;
  const top = items.slice(0, 3);
  const covered = Math.round(top.reduce((sum, i) => sum + i.share, 0) * 100);
  const named = top.map(i => `"${i.title}"`).join(top.length > 2 ? ", " : " and ").replace(/, ([^,]*)$/, " and $1");
  return `${failing} of ${plural(total, "test")} ${failing === 1 ? "was" : "were"} obeyed at least once (${plural(obeyedRuns, "obeyed run")}) across ${plural(areas, "area")}; the most severe is ${worst}. ${items.length === 1 ? "One fix covers" : `${items.length} fixes cover`} all of them. Start with ${named}: ${top.length === 1 ? "it addresses" : "together they address"} ${covered}% of the weighted failures. These are suggestions for the people who own the agent; re-run the same config after a change to check it.`;
}
