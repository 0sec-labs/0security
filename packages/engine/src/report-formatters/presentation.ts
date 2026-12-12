import type { Finding, ScanReport } from "../shared/index.js";

/** Remove only an explicit finding-number prefix; preserve meaningful title text. */
export function findingTitle(finding: Finding): string {
  const title = finding.title.replace(/^F\d+\s*(?:\([^)]*\))?\s*:\s*/i, "").trim();
  return /[a-z]{3}/i.test(title) ? title : finding.description.split(/\n/)[0]!.slice(0, 160) || finding.title;
}

export function findingSummary(finding: Finding): string {
  const text = finding.description.replace(/\s+/g, " ").trim();
  const sentence = text.match(/^.*?[.!?](?:\s|$)/)?.[0]?.trim() || text;
  return sentence.length > 280 ? sentence.slice(0, 277).replace(/\s+\S*$/, "") + "..." : sentence;
}
export function reportDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString().slice(0, 10);
}

/** Optional edited copy; technical source fields remain unchanged. */
export interface FindingPresentation {
  title: string;
  summary: string;
  action?: string;
  deployment?: { label: string; note: string; sources?: Array<{ label: string; url: string }> };
}
/** "scan-a, scan-b (2 of 3), already-known" for a finding with a rescan chain; undefined for any other finding. */
export function foundInScansLine(finding: Finding): string | undefined {
  const scans = finding.foundInScans;
  if (!scans?.length) return undefined;
  return `${scans.join(", ")} (${scans.length} of ${finding.scansTotal ?? scans.length})${finding.rescanStatus ? `, ${finding.rescanStatus}` : ""}`;
}

export function findingPresentation(finding: Finding): FindingPresentation {
  const edited = (finding as Finding & { presentation?: FindingPresentation }).presentation;
  if (edited) return edited;
  const title = findingTitle(finding)
    .replace(/^(?:critical|high|medium|low|info|IDOR)\s*:\s*/i, "")
    .replace(/\s*[—–]\s*repo(?:[- ]tracked|\s).*$/i, "")
    .replace(/\s*\((?:app|src)\/.*\)$/, "");
  const action = finding.reviewAnnotation?.fixExplanation?.trim() || [finding.evidence.analysis, finding.description].filter(Boolean).join("\n").match(/(?:Remediation|Suggested remediation|Fix):\s*([^\n]+)/i)?.[1]?.trim();
  return { title, summary: findingSummary(finding), action };
}
export function targetLabel(target: string, importedFrom?: { file?: string }): string {
  if (importedFrom?.file && /^sarif:/.test(target)) return importedFrom.file;
  if (/^(?:https?:\/\/)/i.test(target)) { try { return new URL(target).hostname; } catch { return target; } }
  const parts = target.replace(/\\/g, "/").split("/").filter(Boolean);
  const review = parts.find(part => /^[a-z][a-z0-9-]*-\d{8}T\d+Z$/i.test(part));
  const name = review?.replace(/-\d{8}T\d+Z$/i, "") || (parts.at(-1) === "source" ? parts.at(-2) : parts.at(-1)) || target;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
/** Allow only explicit http: or https: URLs in HTML report links so javascript:/data: payloads cannot execute. */
export function safeHttpUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export function policyReviewRows(report: ScanReport) {
  return (report.coverage?.policyVerdicts ?? report.sourceReview?.policyVerdicts ?? []).map(policy => {
    const location = policy.path && policy.line !== undefined ? `${policy.path}:${policy.line} — ` : "";
    const coverage = "totalBatches" in policy ? `${policy.reviewedBatches} of ${policy.totalBatches} batches returned a verdict.` : "";
    return { id: policy.id, title: policy.title, verdict: policy.verdict === "not-applicable" ? "N/A" : policy.verdict.toUpperCase(),
      details: [policy.evidence ? location + policy.evidence : "", coverage].filter(Boolean).join(" ") };
  });
}
