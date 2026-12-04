// Child process for the two-process claim test: opens the ledger like a coordinator process does, claims until
// nothing is left, completing each batch, and prints the batches it won as JSON.
import { CoverageLedger } from "../coverage-ledger.js";
import { LedgerCoordinator } from "../ledger-coordinator.js";

const [path, scanId, tag] = process.argv.slice(2);
const won: number[] = [];
const leases: string[] = [];
const errors: string[] = [];
for (let turn = 0; turn < 200; turn++) {
  const ledger = new CoverageLedger(path);
  try {
    const coordinator = new LedgerCoordinator(ledger, { leaseTtlMs: 600_000 });
    const claim = coordinator.claim({ scanId: scanId! });
    if (!claim) break;
    won.push(claim.batch);
    leases.push(claim.leaseId);
    coordinator.result({ scanId: scanId!, batch: claim.batch, result: { leaseId: claim.leaseId, reviewed: true, costUsd: 0.01, threadId: `${tag}-${claim.batch}`, findings: [] } });
  } catch (error) {
    errors.push(String(error instanceof Error ? error.message : error).slice(0, 200));
  } finally {
    ledger.close();
  }
}
console.log(JSON.stringify({ tag, won, leases, errors }));
