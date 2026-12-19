// The web server's one merged view of findings: the shared database plus every per-run scan database.
// With a shared database (HA), the view reads this replica's copy of the shared findings record instead.
import { FindingsService, resolveOsecDbPath } from "@0/engine/storage";
import { openSharedDb } from "./shared-db.js";
import type { FindingsRecordSync } from "./findings-record-sync.js";

const services = new Map<string, FindingsService>();
let shared: { sync: FindingsRecordSync; service: FindingsService } | undefined;


/** The local view, ignoring any shared record: the databases this process writes. */
export function localFindingsServiceFor(dbPath: string | undefined): FindingsService {
  const key = dbPath ?? "";
  let service = services.get(key);
  if (!service) {
    service = new FindingsService({
      ...(dbPath ? { sharedDbPath: dbPath, includeRuns: false } : { sharedDbPath: resolveOsecDbPath() }),
      openShared: () => openSharedDb(dbPath),
    });
    services.set(key, service);
  }
  return service;
}

/** An explicit database path names that database only; the default console also reads scan run databases. */
export function findingsServiceFor(dbPath: string | undefined): FindingsService {
  return shared?.service ?? localFindingsServiceFor(dbPath);
}

/** Read findings from the shared record through `sync` (server replicas with a shared database), or locally again with undefined. */
export function configureSharedFindings(sync: FindingsRecordSync | undefined): void {
  shared = sync ? {
    sync,
    service: new FindingsService({ sharedDbPath: sync.copyPath, includeRuns: false, openShared: () => openSharedDb(sync.copyPath), refresh: () => sync.sync() }),
  } : undefined;
}

/** The shared record sync, when this replica uses one. */
export function sharedFindings(): FindingsRecordSync | undefined {
  return shared?.sync;
}

/**
 * The database the dashboard reads cases, work items and scan events from. One server reads its main database there;
 * with a shared database this is the read copy that holds every replica's main databases, brought up to date first.
 */
export async function mainRecordPath(dbPath: string | undefined): Promise<string | undefined> {
  if (!shared) return dbPath;
  await shared.sync.sync();
  return shared.sync.mainCopyPath;
}

/** Bring the copy of the shared record up to date before a read that does not go through the view. No-op without one. */
export async function refreshSharedFindings(): Promise<void> {
  await shared?.sync.sync();
}
