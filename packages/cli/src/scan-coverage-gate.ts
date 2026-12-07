/**
 * The scan coverage gate: what the file inventory left out, worked out before any model call. Pure, from the
 * inventory alone. `--min-coverage` turns the measurement into a refusal; without it the facts are only printed.
 */
import { buildInventory, UNIT_KINDS, type Inventory } from "@0/engine";
import { inventoryOptions, type MatcherFlags } from "./inventory-options.js";

export interface CoverageFacts {
  sourceFiles: number;
  /** Source files that sit in some unit and can be read: sourceFiles minus the skipped ones below. */
  coveredFiles: number;
  /** coveredFiles / sourceFiles as a percentage with one decimal; 100 when there are no source files. */
  coveragePercent: number;
  skipped: {
    /** Files over the size limit: they sit in groups of other files but are never read. */
    tooLarge: number;
    /** Files after the entry-point (unit) limit: they fall into groups of other files. */
    unitLimit: number;
    /** Files after the read-bytes limit, and files that could not be read. */
    unreadable: number;
    /** True when the folder has more files than the inventory walks; the files after the limit are not counted at all. */
    walkLimit: boolean;
  };
  /** Changed files a diff-scoped scan could not review (a symlink it did not follow, an unsupported type), one line each. Omitted when none. */
  changedNotReviewed?: string[];
  /** Entry-point kinds that matched nothing, so no unit reviews that kind of code. */
  emptyKinds: string[];
}

/** The coverage facts of an inventory. Pure. */
export function coverageFacts(inventory: Inventory): CoverageFacts {
  const { summary } = inventory;
  const skipped = summary.skipped;
  const tooLarge = skipped.tooLargeCount ?? skipped.tooLarge.length;
  const unitLimit = skipped.unitLimitFiles ?? 0;
  const unreadable = skipped.unreadable + (skipped.byteLimitFiles ?? 0);
  const coveredFiles = Math.max(0, summary.sourceFiles - tooLarge - unitLimit - unreadable);
  const coveragePercent = summary.sourceFiles ? Math.round((coveredFiles / summary.sourceFiles) * 1000) / 10 : 100;
  const emptyKinds = UNIT_KINDS.filter(kind => kind !== "other" && !summary.byKind[kind]);
  return { sourceFiles: summary.sourceFiles, coveredFiles, coveragePercent, skipped: { tooLarge, unitLimit, unreadable, walkLimit: skipped.walkLimit }, emptyKinds, ...(skipped.changedNotReviewed?.length ? { changedNotReviewed: skipped.changedNotReviewed } : {}) };
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** One line for the scan header. */
export function coverageLine(facts: CoverageFacts): string {
  const left: string[] = [];
  if (facts.skipped.tooLarge) left.push(`${facts.skipped.tooLarge} too large`);
  if (facts.skipped.unitLimit) left.push(`${facts.skipped.unitLimit} past the unit limit`);
  if (facts.skipped.unreadable) left.push(`${facts.skipped.unreadable} unreadable or past the read limit`);
  if (facts.skipped.walkLimit) left.push("walk limit reached: more files exist that were not counted");
  if (facts.changedNotReviewed?.length) left.push(`${facts.changedNotReviewed.length} changed file${facts.changedNotReviewed.length === 1 ? "" : "s"} not reviewed`);
  return `Coverage: ${facts.coveragePercent}% of ${plural(facts.sourceFiles, "source file")} covered by units${left.length ? ` (${left.join(", ")})` : ""}${facts.emptyKinds.length ? `; no units for: ${facts.emptyKinds.join(", ")}` : ""}`;
}

/** The lines of the plan: the same facts, one per line. */
export function coverageLines(facts: CoverageFacts): string[] {
  return [
    ...(facts.changedNotReviewed ?? []).map(line => `  Changed, not reviewed: ${line}`),
    `Coverage: ${facts.coveragePercent}% (${facts.coveredFiles} of ${plural(facts.sourceFiles, "source file")} covered by units)`,
    `  Skipped: ${facts.skipped.tooLarge} too large, ${facts.skipped.unitLimit} past the unit limit, ${facts.skipped.unreadable} unreadable or past the read limit, walk limit ${facts.skipped.walkLimit ? "reached" : "not reached"}`,
    `  Entry-point kinds with no units: ${facts.emptyKinds.length ? facts.emptyKinds.join(", ") : "none"}`,
  ];
}

/** Parse `--min-coverage`: a number from 0 to 100. Returns undefined when the flag is off. Throws a message for anything else. */
export function parseMinCoverage(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  const number = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN;
  if (!Number.isFinite(number) || number < 0 || number > 100) throw new Error("--min-coverage must be a number from 0 to 100.");
  return number;
}

/** The refusal message when coverage is below the minimum, or undefined when the gate passes. */
export function coverageGateFailure(facts: CoverageFacts, min: number | undefined): string | undefined {
  if (min === undefined || facts.coveragePercent >= min) return undefined;
  return `Coverage ${facts.coveragePercent}% is below --min-coverage ${min}%, so nothing was scanned and nothing was spent. ${coverageLine(facts)}. Narrow the scan with --scope <path>, or raise the limits that skipped files (file, unit and size limits), then run it again; or lower --min-coverage.`;
}

/** The gate's verdict as one line for `--plan`. */
export function coverageVerdict(facts: CoverageFacts, min: number | undefined): string | undefined {
  if (min === undefined) return undefined;
  return coverageGateFailure(facts, min) ? `Gate: a scan would be refused (coverage ${facts.coveragePercent}% < --min-coverage ${min}%)` : `Gate: a scan would pass (coverage ${facts.coveragePercent}% >= --min-coverage ${min}%)`;
}

/** The gate itself: with --min-coverage, measure the folder, print the facts and say whether the scan may start. Returns true when it refused. */
export function refuseBelowMinCoverage(folder: string, scope: readonly string[] | undefined, minCoverage: string | undefined, err: (text: string) => void, matchers?: MatcherFlags): boolean {
  const min = parseMinCoverage(minCoverage);
  if (min === undefined) return false;
  const facts = coverageFacts(buildInventory(folder, inventoryOptions(scope, matchers)));
  err(coverageLine(facts));
  const refusal = coverageGateFailure(facts, min);
  if (refusal) err(refusal);
  return refusal !== undefined;
}
