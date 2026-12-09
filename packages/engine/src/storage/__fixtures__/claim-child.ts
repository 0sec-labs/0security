// Child process for the two-process claim test: opens the ledger like a coordinator process does, claims until
// nothing is left, completing each batch, and prints the batches it won as JSON.
//
// SQLite gives up with "database is locked" once its busy timeout runs out, which a starved CI runner can reach
// even though nothing is wrong: every claim and result is one atomic BEGIN IMMEDIATE transaction, so a refused
// attempt changed nothing and is safe to repeat. The child therefore retries a locked database (opening the
// ledger included) a bounded number of times, and reports how often. Any other error is still reported.
import { CoverageLedger } from "../coverage-ledger.js";
import { LedgerCoordinator } from "../ledger-coordinator.js";

const [path, scanId, tag] = process.argv.slice(2);
const MAX_BUSY_RETRIES = 600;
const won: number[] = [];
const leases: string[] = [];
const errors: string[] = [];
let busyRetries = 0;

const isBusy = (error: unknown): boolean => /database is locked|SQLITE_BUSY/i.test(error instanceof Error ? error.message : String(error));
const sleep = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

function withBusyRetry<T>(operation: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (error) {
      if (!isBusy(error) || attempt >= MAX_BUSY_RETRIES) throw error;
      busyRetries++;
      sleep(25 + Math.floor(Math.random() * 50));
    }
  }
}

for (let turn = 0; turn < 200; turn++) {
  let ledger: CoverageLedger | undefined;
  try {
    ledger = withBusyRetry(() => new CoverageLedger(path));
    const coordinator = new LedgerCoordinator(ledger, { leaseTtlMs: 600_000 });
    const claim = withBusyRetry(() => coordinator.claim({ scanId: scanId! }));
    if (!claim) break;
    won.push(claim.batch);
    leases.push(claim.leaseId);
    withBusyRetry(() => coordinator.result({ scanId: scanId!, batch: claim.batch, result: { leaseId: claim.leaseId, reviewed: true, costUsd: 0.01, threadId: `${tag}-${claim.batch}`, findings: [] } }));
  } catch (error) {
    errors.push(String(error instanceof Error ? error.message : error).slice(0, 200));
  } finally {
    ledger?.close();
  }
}
console.log(JSON.stringify({ tag, won, leases, errors, busyRetries }));
