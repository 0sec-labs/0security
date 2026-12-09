import { extractCitedCodeSymbols, verifyFindingLocationInSource } from "@0/engine";
import type { LedgerScan } from "@0/engine/storage";
import type { Finding, ScanReport } from "@0/engine/shared";

function mismatch(finding: Finding, annotation: NonNullable<Finding["reviewAnnotation"]>, warning?: string): Finding {
  const triageNote = [finding.triageNote, warning].filter(Boolean).join("\n");
  return { ...finding, publishability: "needs_verify", ...(triageNote ? { triageNote } : {}),
    reviewAnnotation: { ...annotation, locationMismatch: true } };
}

function checkCrossFileLocations(findings: readonly Finding[]): Finding[] {
  const candidates = findings.map(finding => ({
    finding, annotation: finding.reviewAnnotation,
    symbols: finding.reviewAnnotation?.locationAnchor
      ? extractCitedCodeSymbols(`${finding.title}\n${finding.description}`) : [],
  }));
  const groundedPaths = new Map<string, Set<string>>();
  for (const { finding, annotation, symbols } of candidates) {
    if (annotation?.locationAnchor !== "grounded" || annotation.locationMismatch) continue;
    for (const symbol of symbols) {
      const key = `${finding.category}\0${symbol}`;
      const paths = groundedPaths.get(key) ?? new Set<string>();
      // Two distinct paths suffice to find a path other than the current citation.
      if (paths.size < 2) paths.add(annotation.path);
      groundedPaths.set(key, paths);
    }
  }
  return candidates.map(({ finding, annotation, symbols }) => {
    if (annotation?.locationAnchor !== "ungrounded" || annotation.locationMismatch) return finding;
    const shared = symbols.find(symbol => [...(groundedPaths.get(`${finding.category}\0${symbol}`) ?? [])]
      .some(path => path !== annotation.path));
    return shared ? mismatch(finding, annotation, `The cited symbol ${shared} is grounded in a different reviewed file.`) : finding;
  });
}

export function checkFindingLocations(findings: Finding[], files: ReadonlyMap<string, readonly string[]>): Finding[] {
  return checkCrossFileLocations(findings.map(finding => {
    const annotation = finding.reviewAnnotation;
    const lines = annotation && files.get(annotation.path);
    if (!annotation || !lines || annotation.locationMismatch) return finding;
    const anchor = verifyFindingLocationInSource({
      sourcePath: annotation.path, sourceStartLine: annotation.startLine, sourceEndLine: annotation.endLine,
      title: finding.title, description: finding.description,
    }, lines);
    if (!anchor.citedSymbols.length) return finding;
    const reviewed = { ...annotation, locationAnchor: anchor.grounded ? "grounded" as const : "ungrounded" as const };
    return !anchor.grounded && anchor.actualMatches.length
      ? mismatch(finding, reviewed, anchor.warning)
      : { ...finding, reviewAnnotation: reviewed };
  }));
}

export function checkSavedBatchFindingLocations(reports: ScanReport[], scan: Pick<LedgerScan, "executionMode" | "gitHead" | "gitBase">): ScanReport[] {
  if (scan.executionMode !== "pinned-source" || !scan.gitHead) return reports;
  const groups = new Map<string, ScanReport[]>();
  for (const report of reports) {
    const source = report.sourceReview;
    if (source?.runner !== "pi" || source.head !== scan.gitHead || source.base !== scan.gitBase) continue;
    const key = JSON.stringify([source.head, source.base, source.worktreeDigest]);
    const group = groups.get(key) ?? [];
    group.push(report);
    groups.set(key, group);
  }
  const replacements = new Map<ScanReport, ScanReport>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const findings = checkCrossFileLocations(group.flatMap(report => report.findings));
    let start = 0;
    for (const report of group) {
      const end = start + report.findings.length;
      replacements.set(report, { ...report, findings: findings.slice(start, end) });
      start = end;
    }
  }
  return reports.map(report => replacements.get(report) ?? report);
}
