/**
 * Which stored records are findings. A scan thread can record that it looked and found nothing ("No confirmed
 * security issue in ..."), and the store keeps it as a false-positive record. Such a record is not a finding: it is
 * never counted, never exported to SARIF, never turned into a review annotation. Every report goes through this one
 * check, so the answer is the same in every format.
 */
import type { Finding } from "./finding.js";

/** What the check reads of a record: loose, so an imported document can be checked before it is a Finding. */
export interface FindingLike { status?: string | undefined; title: string; reviewAnnotation?: unknown }

const NO_ISSUE_TITLE = /^\s*no\s+(?:(?:confirmed|exploitable|security|significant|further|new|reportable)\s+)*(?:issues?|vulnerabilit(?:y|ies)|findings?)\b/i;

export function isReportableFinding(finding: FindingLike): boolean {
  // A record titled as a null result is never a finding, wherever it points.
  if (NO_ISSUE_TITLE.test(finding.title)) return false;
  // A false-positive verdict with no place says "I looked and it is fine" about a scope. With a place it is a dismissed finding,
  // which a triage export (DefectDojo, SARIF suppressions) keeps as one.
  if (finding.status === "false-positive" && !finding.reviewAnnotation) return false;
  return true;
}

/** The records that are findings; the one place reports filter. */
export function reportableFindings<T extends FindingLike>(findings: readonly T[]): T[] {
  return findings.filter(isReportableFinding);
}

/**
 * The report without the records that are not findings, its counts reduced by exactly those records (counts that the
 * caller already limited to a scope stay limited). The same object when nothing was removed.
 */
export function withoutNonFindings<R extends { findings: readonly Finding[]; summary: { totalFindings: number; critical: number; high: number; medium: number; low: number; info: number } }>(report: R): R {
  const removed = report.findings.filter(finding => !isReportableFinding(finding));
  if (!removed.length) return report;
  const summary = { ...report.summary };
  for (const finding of removed) {
    summary.totalFindings = Math.max(0, summary.totalFindings - 1);
    summary[finding.severity] = Math.max(0, summary[finding.severity] - 1);
  }
  return { ...report, findings: reportableFindings(report.findings), summary };
}
