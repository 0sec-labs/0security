/**
 * One scan as a report, read from the stored rows: the one place that turns a scan id (or a thread id) into the
 * deduplicated finding set. `findings export --scan` and `findings list --scan` both read it, so they list the same findings
 * and state the same totals. A batched scan merges all its batches, the same flaw once, exactly as the scan's own report does.
 * A rescan walks the coverage chain and marks each finding with `foundInScans`, `scansTotal` and `rescanStatus`.
 */
import { realpathSync } from "node:fs";
import type { Finding, ScanReport } from "@0/engine/shared";
import { findingTotals, type FindingTotals } from "@0/engine/shared";
import { CoverageLedger, type LedgerScan } from "@0/engine/storage";
import { batchedScanSnapshot, emptyFindingSnapshot, retainedScanSnapshot } from "./web/report-artifacts.js";
import { mergePasses, type MergedFinding } from "./scan-report.js";
import { checkSavedScanFindingLocations } from "./scan-finding-locations.js";
import { markRescanOrigins } from "./scan-rescan.js";
import { STANDALONE_PI_REVIEW_KEY } from "./scan-batched.js";
import { resolveScan, type ResolvedScan } from "./scan-ref.js";

export interface LoadedScan {
  /** The report with deduplicated findings; its `totals` and summary come from the one counting definition. */
  report: ScanReport;
  totals: FindingTotals;
  /** The batched scan's id when the reference named one. */
  scanId?: string;
}

const realPath = (path: string): string => { try { return realpathSync(path); } catch { return path; } };

function chainOf(ledgerPath: string | undefined, scan: LedgerScan): LedgerScan[] {
  if (!ledgerPath) return [scan];
  const ledger = new CoverageLedger(ledgerPath);
  try { return ledger.scanChain(scan.id); }
  finally { ledger.close(); }
}

/** Reports of one scan in the chain. Threads already loaded for the resolved scan are reused. A missing thread contributes nothing. */
function reportsOfScan(scan: LedgerScan, held: ReadonlyMap<string, ScanReport>, threadPaths: ReadonlyMap<string, string> | undefined): ScanReport[] {
  return scan.threadIds.flatMap(id => {
    const snapshot = held.get(id);
    if (snapshot) return [snapshot];
    const dbPath = threadPaths?.get(id);
    if (!dbPath) return [];
    try { return [retainedScanSnapshot(id, dbPath)]; }
    catch { return []; }
  });
}

/** Throws `UnknownScanError` for an id that names no scan or thread. */
export function loadScanSnapshot(ref: string, options: { dbPath?: string; dedupe?: boolean } = {}): LoadedScan {
  const resolved = resolveScan(ref, options.dbPath);
  const snapshots = resolved.threads.map(thread => retainedScanSnapshot(thread.id, thread.dbPath));
  let report: ScanReport;
  if (!resolved.ledger || resolved.ledger.attachedSelectionKey === STANDALONE_PI_REVIEW_KEY && snapshots.length === 1) report = snapshots[0] ?? emptyFindingSnapshot();
  else report = reportOf(resolved, resolved.ledger, snapshots, options.dedupe !== false);
  const totals = findingTotals(report.findings);
  return { report: { ...report, totals }, totals, ...(resolved.scanId ? { scanId: resolved.scanId } : {}) };
}

function reportOf(resolved: ResolvedScan, ledger: LedgerScan, snapshots: ScanReport[], dedupe: boolean): ScanReport {
  const roots = [...new Set([ledger.folder, realPath(ledger.folder)])];
  const chain = chainOf(resolved.ledgerPath, ledger);
  const held = new Map(resolved.threads.map((thread, index) => [thread.id, snapshots[index]!]));
  const groups = checkSavedScanFindingLocations(chain.length > 1
    ? chain.map(scan => ({ scan, reports: reportsOfScan(scan, held, resolved.threadPaths) }))
    : [{ scan: ledger, reports: snapshots }]);
  const checked = groups.at(-1) ?? [];
  const merged = chain.length > 1
    ? markRescanOrigins(chain, groups.map(reports => reports.flatMap(report => report.findings)), roots, dedupe)
    : mergePasses(checked.map(snapshot => snapshot.findings), roots, { dedupe }).map(({ foundInPasses: _ignored, ...finding }) => finding);
  let report = batchedScanSnapshot(checked, merged, ledger.label);
  if (ledger.threadIds.length > snapshots.length) report = { ...report, warnings: [...report.warnings, { stage: "report" as const, message: `${ledger.threadIds.length - snapshots.length} of the scan's ${ledger.threadIds.length} batch threads are not in the databases searched; their findings are not in this export.` }] };
  return report;
}

function absorbs(item: Finding, id: string): boolean {
  return item.id === id || (item.mergedFrom?.some(member => member.id === id) ?? false) || ((item as MergedFinding).mergedFindingIds?.includes(id) ?? false);
}

/** The latest scan in the chain that includes `scanId`. A scan nothing rescans is its own tip. */
function chainTip(ledgerPath: string, scanId: string): string {
  const ledger = new CoverageLedger(ledgerPath);
  try {
    const seen = new Set<string>();
    let tip = scanId;
    while (!seen.has(tip)) {
      seen.add(tip);
      const next = ledger.nextRescan(tip);
      if (!next) return tip;
      tip = next;
    }
    return tip;
  } finally { ledger.close(); }
}

/**
 * Rescan fields for one stored finding, taken from the rescan snapshot that absorbs this id.
 * A finding stored on an earlier scan still resolves through the later scan, which is where the fields are marked.
 * Absent when that scan is not part of a rescan chain.
 */
export function rescanFieldsForFinding(finding: { id: string; scanId: string }, dbPath?: string): Pick<Finding, "foundInScans" | "scansTotal" | "rescanStatus"> | undefined {
  try {
    const resolved = resolveScan(finding.scanId, dbPath);
    const ref = resolved.ledgerPath && resolved.scanId ? chainTip(resolved.ledgerPath, resolved.scanId) : finding.scanId;
    const loaded = loadScanSnapshot(ref, dbPath ? { dbPath } : {});
    const match = loaded.report.findings.find(item => absorbs(item, finding.id));
    if (!match?.foundInScans?.length) return undefined;
    return { foundInScans: match.foundInScans, scansTotal: match.scansTotal, rescanStatus: match.rescanStatus };
  } catch {
    return undefined;
  }
}
