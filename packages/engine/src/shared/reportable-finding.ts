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

/**
 * The report with its severity counts taken from the findings that count (and, as in a scan report, from those not
 * labelled out of scope). The findings stay in the list with their status. The same object when nothing was dismissed.
 */
export function withCountsOfReportable<R extends { findings: readonly Finding[]; summary: { totalFindings: number; critical: number; high: number; medium: number; low: number; info: number } }>(report: R): R {
  if (report.findings.every(isReportableFinding)) return report;
  const counted = report.findings.filter(finding => isReportableFinding(finding) && finding.scope !== "out-of-scope");
  const of = (severity: Finding["severity"]) => counted.filter(finding => finding.severity === severity).length;
  return { ...report, summary: { ...report.summary, totalFindings: counted.length, critical: of("critical"), high: of("high"), medium: of("medium"), low: of("low"), info: of("info") } };
}
