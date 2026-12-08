import { realpathSync } from "node:fs";
import type { ScanReport } from "@0/engine/shared";
import { LedgerCoordinator, osecDB, type CoverageLedger, type PinnedSourceReceipt } from "@0/engine/storage";

/** Commit the report before the coverage ledger charges its receipt. Reconciliation is idempotent. */
export function settlePinnedBatchReport(
  ledger: CoverageLedger, dbPath: string | undefined, report: ScanReport, receipt: PinnedSourceReceipt, folder: string,
): "pending" | "complete" | "settled" {
  let canonicalFolder = folder;
  try { canonicalFolder = realpathSync(folder); } catch { /* A remote worker may own this folder. */ }
  const db = new osecDB(dbPath);
  try {
    db.transaction(() => {
      if (db.getScan(receipt.runId)) return;
      db.createScan({ target: report.target, depth: "default", format: "json", runtime: "api" }, receipt.runId);
      for (const finding of report.findings) db.saveFinding(receipt.runId, finding);
      db.completeScan(receipt.runId, { source: "pi-committed-batch", folder: canonicalFolder, receipt, customFindingIds: report.findings.filter(finding => finding.ruleSource === "custom").map(finding => finding.id), originalReport: { ...report, findings: [] } });
    });
  } finally { db.close(); }
  return new LedgerCoordinator(ledger).reconcilePinnedSource(receipt.leaseId);
}
