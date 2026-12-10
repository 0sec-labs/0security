/**
 * What a user may call "a scan". A batched scan prints an id like scan-1a2b3c4d and keeps its findings under the threads
 * of its batches; a single-thread scan is its thread. Every command that takes a scan accepts either id and gets the
 * same answer: the threads to read, and where they are stored.
 */
import { existsSync } from "node:fs";
import { CoverageLedger, osecDB, type LedgerScan } from "@0/engine/storage";
import { findingDatabasePaths } from "./finding-focus.js";
import { openReadDatabase } from "./read-database.js";

export interface ResolvedScan {
  /** The batched scan's id, when the reference named one (or a thread of one). */
  scanId?: string;
  ledger?: LedgerScan;
  /** Database path that holds the coverage ledger for `ledger`. */
  ledgerPath?: string;
  /** Every thread whose findings belong to the scan, with the database that holds it. */
  threads: Array<{ id: string; dbPath: string }>;
  /** Thread id to database path for every thread seen while resolving a ledger scan. */
  threadPaths?: ReadonlyMap<string, string>;
}

export class UnknownScanError extends Error {}

function ledgersIn(paths: readonly string[]): Array<{ path: string; scans: LedgerScan[] }> {
  const out: Array<{ path: string; scans: LedgerScan[] }> = [];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    let ledger: CoverageLedger | undefined;
    try { ledger = new CoverageLedger(path); out.push({ path, scans: ledger.recentScans(20000) }); } catch { /* a database without a readable ledger holds no batched scan */ } finally { ledger?.close(); }
  }
  return out;
}

function threadsIn(paths: readonly string[], limit: number): Array<{ id: string; dbPath: string; target: string }> {
  const out: Array<{ id: string; dbPath: string; target: string }> = [];
  for (const dbPath of paths) {
    if (!existsSync(dbPath)) continue;
    let db: osecDB | undefined;
    try { db = openReadDatabase(dbPath); for (const scan of db.listScans(limit)) out.push({ id: scan.id, dbPath, target: scan.target }); } catch { /* unreadable: nothing to list */ } finally { db?.close(); }
  }
  return out;
}

/** Resolve a scan id, a thread id (of a batched scan: the whole scan) or a unique prefix of a scan id to the threads that hold its findings. */
export function resolveScan(ref: string, dbPath?: string): ResolvedScan {
  const wanted = ref.trim();
  const paths = findingDatabasePaths(dbPath);
  const ledgers = ledgersIn(paths);
  const all = ledgers.flatMap(entry => entry.scans);
  const exact = all.find(scan => scan.id === wanted);
  const prefixed = all.filter(scan => wanted.length >= 6 && scan.id.startsWith(wanted));
  if (!exact && prefixed.length > 1) throw new UnknownScanError(`Scan prefix '${wanted}' is ambiguous: ${prefixed.map(scan => scan.id).join(", ")}.`);
  const threads = threadsIn(paths, 100000);
  // A thread id of a batched scan names that scan, as in `scan --resume` and `scan --coverage`.
  const ledger = exact ?? prefixed[0] ?? all.find(scan => scan.threadIds.includes(wanted));
  if (ledger) {
    const held = ledger.threadIds.flatMap(id => { const thread = threads.find(item => item.id === id); return thread ? [{ id, dbPath: thread.dbPath }] : []; });
    const ledgerPath = ledgers.find(entry => entry.scans.some(scan => scan.id === ledger.id))?.path;
    const threadPaths = new Map(threads.map(item => [item.id, item.dbPath]));
    return { scanId: ledger.id, ledger, ...(ledgerPath ? { ledgerPath } : {}), threads: held, threadPaths };
  }
  const thread = threads.find(item => item.id === wanted);
  if (thread) return { threads: [{ id: thread.id, dbPath: thread.dbPath }] };
  const scans = all.slice(0, 8).map(scan => scan.id);
  const known = threads.slice(0, 8).map(item => item.id);
  throw new UnknownScanError(`No scan or thread '${wanted}'. Scan ids look like scan-1a2b3c4d${scans.length ? ` (${scans.join(", ")})` : ""}; thread ids are UUIDs${known.length ? ` (${known.join(", ")})` : ""}.`);
}
