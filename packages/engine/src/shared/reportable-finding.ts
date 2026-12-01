/**
 * Which stored records count as findings. A scan thread can record that it looked and found nothing ("No confirmed
 * security issue in ..."): the record is stored with the status `false-positive`. A reviewer can also dismiss a finding
 * (false positive, accepted risk, suppressed). Such a record stays in the JSON report with its status, and SARIF carries
 * it with a suppression, but it is not counted, does not fail the exit code and is not annotated on a pull request.
 *
 * The decision reads the stored status and triage fields only, never the wording of a title: a finding called
 * "No vulnerability disclosure policy" is a finding.
 */
import type { Finding } from "./finding.js";
import { effectiveTriageStatus } from "./triage-expiry.js";

/** What the check reads of a record: loose, so an imported document can be checked before it is a Finding. */
export interface FindingLike { status?: string | undefined; triageStatus?: string | undefined; triageExpiresAt?: string | undefined }

/** True for a finding that counts: not marked false-positive, accepted (and not lapsed) or suppressed. */
export function isReportableFinding(finding: FindingLike): boolean {
  if (finding.status === "false-positive") return false;
  return effectiveTriageStatus(finding as Parameters<typeof effectiveTriageStatus>[0]) === "new";
}

/** The records that count; the one place reports filter. */
export function reportableFindings<T extends FindingLike>(findings: readonly T[]): T[] {
  return findings.filter(isReportableFinding);
}

/** What every output of one scan states about its findings, in these fields. */
export interface FindingTotals {
  /** Counted findings: after dedupe, not dismissed, not a record of "looked and found nothing", not labelled out of scope. */
  total: number;
  bySeverity: { critical: number; high: number; medium: number; low: number; info: number };
  /** Records kept in the list with their status but not counted: false positive, accepted risk, suppressed. */
  dismissed: number;
  /** Findings the dedupe folded into another one; each is named on the survivor (`alsoReportedAs`) and is not counted. */
  merged: number;
  /** Counted findings that cite no file and line. */
  unlocated: number;
}

/** What the counts, the exit code and every report treat as a finding: reportable, and inside the declared scope. */
export function countedFindings<T extends FindingLike & { scope?: string | undefined }>(findings: readonly T[]): T[] {
  return findings.filter(finding => isReportableFinding(finding) && finding.scope !== "out-of-scope");
}

type TotalsInput = FindingLike & { severity: string; scope?: string | undefined; reviewAnnotation?: { path?: string | undefined } | undefined; mergedFrom?: readonly unknown[] | undefined };
/**
 * The one counting definition. `findings` is the list after dedupe, dismissed records included. Every output
 * (scan JSON, summary line, export in each format, SARIF, markdown, Code Insights, the exit code) takes its numbers
 * from this function, so they cannot disagree about the same scan.
 */
export function findingTotals(findings: readonly TotalsInput[]): FindingTotals {
  const counted = countedFindings(findings);
  const of = (severity: string): number => counted.filter(finding => finding.severity === severity).length;
  return {
    total: counted.length,
    bySeverity: { critical: of("critical"), high: of("high"), medium: of("medium"), low: of("low"), info: of("info") },
    dismissed: findings.filter(finding => !isReportableFinding(finding)).length,
    merged: findings.reduce((sum, finding) => sum + (finding.mergedFrom?.length ?? 0), 0),
    unlocated: counted.filter(finding => !finding.reviewAnnotation?.path).length,
  };
}

/** The totals as one sentence, the same wherever it is printed. */
export function totalsLine(totals: FindingTotals): string {
  const severities = (["critical", "high", "medium", "low", "info"] as const).filter(name => totals.bySeverity[name] > 0).map(name => `${totals.bySeverity[name]} ${name}`);
  const notes = [totals.dismissed ? `${totals.dismissed} dismissed` : "", totals.merged ? `${totals.merged} merged` : "", totals.unlocated ? `${totals.unlocated} without a location` : ""].filter(Boolean);
  return `${totals.total} finding${totals.total === 1 ? "" : "s"}${severities.length ? ` (${severities.join(", ")})` : ""}${notes.length ? `; ${notes.join(", ")}` : ""}`;
}

/**
 * The report with its summary and `totals` taken from the one counting definition. The findings stay in the list with
 * their status.
 */
export function withCountsOfReportable<R extends { findings: readonly Finding[]; summary: { totalFindings: number; critical: number; high: number; medium: number; low: number; info: number }; totals?: FindingTotals }>(report: R): R {
  const totals = findingTotals(report.findings);
  const { critical, high, medium, low, info } = totals.bySeverity;
  return { ...report, summary: { ...report.summary, totalFindings: totals.total, critical, high, medium, low, info }, totals };
}
