/**
 * One scan as a report, read from the stored rows: the one place that turns a scan id (or a thread id) into the
 * deduplicated finding set. `findings export --scan` and `findings list --scan` both read it, so they list the same findings
 * and state the same totals. A batched scan merges all its batches, the same flaw once, exactly as the scan's own report does.
 */
import { realpathSync } from "node:fs";
import type { ScanReport } from "@0/engine/shared";
import { findingTotals, type FindingTotals } from "@0/engine/shared";
import { batchedScanSnapshot, emptyFindingSnapshot, retainedScanSnapshot } from "./web/report-artifacts.js";
import { mergePasses } from "./scan-report.js";
import { resolveScan } from "./scan-ref.js";

export interface LoadedScan {
  /** The report with deduplicated findings; its `totals` and summary come from the one counting definition. */
  report: ScanReport;
  totals: FindingTotals;
  /** The batched scan's id when the reference named one. */
  scanId?: string;
}

const realPath = (path: string): string => { try { return realpathSync(path); } catch { return path; } };

/** Throws `UnknownScanError` for an id that names no scan or thread. */
export function loadScanSnapshot(ref: string, options: { dbPath?: string; dedupe?: boolean } = {}): LoadedScan {
  const resolved = resolveScan(ref, options.dbPath);
  const snapshots = resolved.threads.map(thread => retainedScanSnapshot(thread.id, thread.dbPath));
  let report: ScanReport;
  if (!resolved.ledger) report = snapshots[0] ?? emptyFindingSnapshot();
  else {
    // The scan's own roots are its folder and the folder's real path; a path cited under either becomes repository-relative.
    const roots = [...new Set([resolved.ledger.folder, realPath(resolved.ledger.folder)])];
    const merged = mergePasses(snapshots.map(snapshot => snapshot.findings), roots, { dedupe: options.dedupe !== false }).map(({ foundInPasses: _ignored, ...finding }) => finding);
    report = batchedScanSnapshot(snapshots, merged, resolved.ledger.label);
    if (resolved.ledger.threadIds.length > snapshots.length) report = { ...report, warnings: [...report.warnings, { stage: "report" as const, message: `${resolved.ledger.threadIds.length - snapshots.length} of the scan's ${resolved.ledger.threadIds.length} batch threads are not in the databases searched; their findings are not in this export.` }] };
  }
  const totals = findingTotals(report.findings);
  return { report: { ...report, totals }, totals, ...(resolved.scanId ? { scanId: resolved.scanId } : {}) };
}
