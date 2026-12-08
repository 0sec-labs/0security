/** `scan --plan` with operator matchers (`--matchers`, `--repo-matchers`): which of them found what. Absent without those flags. */
import type { ExtraMatcherHits, Inventory } from "@0/engine";
import { planText, type ScanPlan } from "./scan-plan.js";

export type PlanWithMatchers = ScanPlan & { customMatchers?: ExtraMatcherHits[] };

/** Terse lines, one per matcher: label, units, files and sample paths. A matcher that found nothing says so. */
export function matcherLines(matches: readonly ExtraMatcherHits[]): string[] {
  const rows = matches.map(m => `  ${m.label}: ${m.units} unit${m.units === 1 ? "" : "s"} in ${m.files} file${m.files === 1 ? "" : "s"}${m.samples.length ? ` (${m.samples.join(", ")}${m.files > m.samples.length ? ", ..." : ""})` : " (no match: check its patterns)"}`);
  return ["", "Custom matchers:", ...rows];
}

/** The plan as text or JSON; the custom matcher section only when the inventory ran operator matchers. */
export function planOutput(plan: ScanPlan, inventory: Inventory, json: boolean): string {
  const matches = inventory.summary.extraMatches;
  if (json) return `${JSON.stringify(matches ? { ...plan, customMatchers: matches } : plan, null, 2)}\n`;
  return `${planText(plan)}${matches ? `\n${matcherLines(matches).join("\n")}` : ""}\n`;
}
