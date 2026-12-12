import { findingTotals, type Finding, type ScanReport } from "@0/engine/shared";
import { loadFindingFocus } from "../finding-focus.js";
import { ciReportProvenance } from "../ci-report-provenance.js";
import { openReadDatabase } from "../read-database.js";
class ReportArtifactError extends Error { constructor(message: string, readonly statusCode: number) { super(message); } }

function summary(findings: Finding[], totalAttacks = 0): ScanReport["summary"] {
  // The one counting definition: dismissed and out-of-scope records are listed, not counted.
  const totals = findingTotals(findings);
  return { totalAttacks, totalFindings: totals.total, ...totals.bySeverity };
}
/** An export with no findings in it: an empty list is a result, not an error. */
export function emptyFindingSnapshot(): ScanReport {
  return { target: "No findings", scanDepth: "default", startedAt: "", completedAt: "", durationMs: 0, findings: [], summary: summary([]), warnings: [] };
}
const LEGACY_NOTE = "Export reconstructed from retained scan rows. The original report warnings and review checks were not retained in this legacy record.";
/** Legacy scan rows retain findings but may not retain the complete original report. */
export function retainedScanSnapshot(scanId: string, dbPath?: string, original?: ScanReport): ScanReport {
  const db = openReadDatabase(dbPath);
  try {
    const scan = db.getScan(scanId);
    if (!scan) throw new ReportArtifactError("Scan not found.", 404);
    // One malformed row (a model can send a truncated PoC) must not make the whole report unreadable.
    const findings: Finding[] = [];
    const unreadable: string[] = [];
    for (const row of db.getFindings(scanId)) {
      try { findings.push(loadFindingFocus(row.id, { dbPath }).finding); } catch { unreadable.push(row.id); }
    }
    const finish = (report: ScanReport): ScanReport => unreadable.length
      ? { ...report, warnings: [...report.warnings, { stage: "report", message: `${unreadable.length} stored finding${unreadable.length === 1 ? "" : "s"} could not be read and ${unreadable.length === 1 ? "is" : "are"} not in this report: ${unreadable.join(", ")}.` }] }
      : report;
    if (original) return finish({ ...structuredClone(original), findings, summary: { ...original.summary, ...summary(findings, original.summary.totalAttacks) } });
    let retained: Record<string, unknown> = {};
    try { const value = JSON.parse(scan.summary ?? "{}"); if (value && typeof value === "object" && !Array.isArray(value)) retained = value; } catch { /* older summaries are not report documents */ }
    if ((retained.source === "pi-committed-review" || retained.source === "pi-committed-batch") && retained.originalReport && typeof retained.originalReport === "object") {
      const source = retained.originalReport as ScanReport;
      const customIds = new Set(Array.isArray(retained.customFindingIds) ? retained.customFindingIds : []);
      let retainedFindings = findings.map(finding => customIds.has(finding.id) ? { ...finding, ruleSource: "custom" as const } : finding);
      if (source.known && Array.isArray(retained.knownFindings)) {
        const rows = retained.knownFindings as Array<Pick<Finding, "id" | "knownStatus" | "knownBy" | "confirmedIndependently">>;
        const visible = new Map(rows.filter(row => row && typeof row.id === "string").map(row => [row.id, row]));
        retainedFindings = retainedFindings.flatMap(finding => {
          const label = visible.get(finding.id);
          return label ? [{ ...finding, knownStatus: label.knownStatus, knownBy: label.knownBy,
            confirmedIndependently: label.confirmedIndependently }] : [];
        });
      }
      return finish({ ...source, findings: retainedFindings, summary: summary(retainedFindings, 0) });
    }
    if (ciReportProvenance(scan.summary) && retained.originalReport && typeof retained.originalReport === "object") {
      const source = retained.originalReport as ScanReport;
      return finish({
        target: scan.target, ...(source.importedFrom ? { importedFrom: source.importedFrom } : {}), scanDepth: scan.depth as ScanReport["scanDepth"],
        startedAt: scan.startedAt, completedAt: scan.completedAt ?? "", durationMs: scan.durationMs ?? 0,
        findings, summary: summary(findings, typeof source.summary?.totalAttacks === "number" ? source.summary.totalAttacks : 0),
        warnings: [...(Array.isArray(source.warnings) ? source.warnings : []), { stage: "report", message: "Imported CI evidence. Source execution and verification claims have not been independently verified by this engine. Findings are retained as discovered; executable verification instructions were not imported." }],
        executionSuccessful: false, exitReason: "partial",
      });
    }
    return finish({
      target: scan.target, scanDepth: ["quick", "default", "deep"].includes(scan.depth) ? scan.depth as ScanReport["scanDepth"] : "default",
      startedAt: scan.startedAt, completedAt: scan.completedAt ?? "", durationMs: scan.durationMs ?? 0,
      findings, summary: summary(findings, typeof retained.totalAttacks === "number" ? retained.totalAttacks : 0),
      warnings: [{ stage: "report", message: LEGACY_NOTE }],
      ...(typeof retained.error === "string" ? { error: retained.error } : {}),
      executionSuccessful: false, exitReason: scan.status === "cancelled" ? "cancelled" as const : "partial" as const,
    });
  } finally { db.close(); }
}
/** The report of a batched scan: the reports of its batch threads as one, with the findings the caller has already merged. */
export function batchedScanSnapshot(snapshots: ScanReport[], findings: Finding[], target: string): ScanReport {
  const first = snapshots[0] ?? emptyFindingSnapshot();
  const partial = snapshots.some(snapshot => snapshot.executionSuccessful === false);
  const startedAt = snapshots.map(snapshot => snapshot.startedAt).filter(Boolean).sort()[0] ?? "";
  const completedAt = snapshots.map(snapshot => snapshot.completedAt).sort().at(-1) ?? "";
  // Wall time from the first batch's start to the last batch's end. The batches run side by side, so adding their durations (hours more than the clock showed) is not the scan's duration.
  const wall = Date.parse(completedAt) - Date.parse(startedAt);
  return {
    ...first, target,
    startedAt, completedAt,
    durationMs: Number.isFinite(wall) && wall > 0 ? wall : 0,
    findings, summary: summary(findings, snapshots.reduce((sum, snapshot) => sum + snapshot.summary.totalAttacks, 0)),
    // A scan the ledger knows is not a legacy record: the note belongs to a thread read on its own.
    warnings: snapshots.length ? first.warnings.filter(warning => warning.message !== LEGACY_NOTE) : [],
    ...(partial ? { executionSuccessful: false, exitReason: "partial" as const } : {}),
  };
}
/** One evidence collection from findings that live in different run databases. */
export function mergeFindingSnapshots(snapshots: ScanReport[]): ScanReport {
  const findings = snapshots.flatMap(snapshot => snapshot.findings);
  return {
    target: "Selected findings from multiple runs", scanDepth: "default",
    startedAt: snapshots.map(snapshot => snapshot.startedAt).filter(Boolean).sort()[0] ?? "", completedAt: snapshots.map(snapshot => snapshot.completedAt).sort().at(-1) ?? "",
    durationMs: 0, findings, summary: summary(findings),
    warnings: [{ stage: "report", message: "Selected findings export. This is an evidence collection, not a complete assessment report." }],
    ...(snapshots.some(snapshot => snapshot.executionSuccessful === false) ? { executionSuccessful: false, exitReason: "partial" as const } : {}),
  };
}

export function retainedFindingSnapshot(ids: string[], dbPath?: string): ScanReport {
  if (!ids.length || ids.length > 500) throw new ReportArtifactError("Select between one and 500 findings to export.", 400);
  const db = openReadDatabase(dbPath);
  try {
    const findings: Finding[] = [];
    const scanIds = new Set<string>();
    for (const id of new Set(ids)) {
      const row = db.getFinding(id);
      if (!row) throw new ReportArtifactError("A selected finding was not found in this engine.", 404);
      scanIds.add(row.scanId);
      findings.push(loadFindingFocus(id, { dbPath }).finding);
    }
    const scans = [...scanIds].map(id => db.getScan(id)).filter(scan => scan !== undefined);
    return {
      target: scans.length === 1 ? scans[0]!.target : "Selected findings from multiple runs", scanDepth: "default",
      startedAt: scans.map(scan => scan!.startedAt).sort()[0] ?? "", completedAt: scans.map(scan => scan!.completedAt ?? "").sort().at(-1) ?? "",
      durationMs: 0, findings, summary: summary(findings),
      warnings: [{ stage: "report", message: "Selected findings export. This is an evidence collection, not a complete assessment report." }],
      ...(scans.some(scan => scan!.status !== "completed") ? { executionSuccessful: false, exitReason: "partial" as const } : {}),
    };
  } finally { db.close(); }
}
