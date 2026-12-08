import type { ScanReport } from "@0/engine/shared";
import { LedgerCoordinator, osecDB, type CoverageLedger, type PinnedSourceReceipt } from "@0/engine/storage";

/** Commit the report before the coverage ledger charges its receipt. Reconciliation is idempotent. */
export function settlePinnedBatchReport(
  ledger: CoverageLedger, dbPath: string | undefined, report: ScanReport, receipt: PinnedSourceReceipt,
): "pending" | "complete" | "settled" {
  const db = new osecDB(dbPath);
  try {
    db.transaction(() => {
      if (db.getScan(receipt.runId)) return;
      db.createScan({ target: report.target, depth: "default", format: "json", runtime: "api" }, receipt.runId);
      for (const finding of report.findings) db.saveFinding(receipt.runId, finding);
      db.completeScan(receipt.runId, { source: "pi-committed-batch", receipt, originalReport: { ...report, findings: [] } });
    });
  } finally { db.close(); }
  return new LedgerCoordinator(ledger).reconcilePinnedSource(receipt.leaseId);
}
