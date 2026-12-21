// Finding edits from commands run on a server replica's host (HA phase 4). With a shared database named in the
// environment, the replica's read copy holds every replica's findings; a command reads findings from it and makes its
// edit on the shared record, so the edit reaches every replica whichever one found the finding. Without one, or with a
// database named explicitly, commands read and write that database as before.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { RECORD_LOADS, osecDB, resolveOsecDbPath, runOnRecord, type AuditInput, type RecordLoad } from "@0/engine/storage";
import { haDatabaseNamed, openHaFindingsRecord, openHaSessionStore } from "./ha-bridge.js";

/** The replica's read copy of the shared findings record, next to its main database. */
export function haRecordCopyPath(dbPath?: string): string {
  return join(dirname(resolveOsecDbPath(dbPath)), "ha-findings-record.db");
}

/**
 * The read copy to read findings from on a replica's host, or undefined: no shared database named, a database named
 * explicitly, or no copy yet (the server has not run here, so every finding this host knows is in its own databases).
 */
export function haFindingsReadPath(dbPath: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (dbPath || !haDatabaseNamed(env)) return undefined;
  const copy = haRecordCopyPath();
  return existsSync(copy) ? copy : undefined;
}

/** Whether `path` is this host's read copy of the shared record, so a write must go to the record. */
export function isHaRecordCopy(path: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return path !== undefined && path === haRecordCopyPath() && haDatabaseNamed(env);
}

/** Open a findings database to read. The read copy opens read-only: it refuses every write but the server's pull. */
export function openFindingsToRead(path: string, env: NodeJS.ProcessEnv = process.env): osecDB {
  return new osecDB(path, isHaRecordCopy(path, env) ? { readOnly: true } : {});
}

/**
 * Edit one finding held in the database at `path`. When `path` is the replica's read copy, the edit runs on the shared
 * record as one writer (`family` loads the finding's whole family for edits that read it; `load` names the rows
 * itself). The copy itself refuses writes.
 */
export async function editFinding<T>(path: string, findingId: string, op: (db: osecDB) => T, options: { family?: boolean; load?: RecordLoad; env?: NodeJS.ProcessEnv } = {}): Promise<T> {
  const env = options.env ?? process.env;
  if (isHaRecordCopy(path, env)) {
    const handle = await openHaFindingsRecord(env);
    if (!handle) throw new Error("The shared database named in the environment could not be opened.");
    try {
      return await runOnRecord(handle.store, options.load ?? (options.family ? RECORD_LOADS.family(findingId) : RECORD_LOADS.finding(findingId)), op);
    } finally {
      await handle.close();
    }
  }
  const db = new osecDB(path);
  try { return op(db); } finally { db.close(); }
}

/**
 * Append one event to the shared audit log, for a command on a replica's host whose change went to the shared record:
 * the event belongs next to the change, where every replica's audit view reads it. Never throws, like `recordAudit`.
 */
export async function recordSharedAudit(input: AuditInput, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    const handle = await openHaSessionStore(env);
    if (!handle) return;
    try { await handle.audit.append(input); } finally { await handle.store.close(); }
  } catch { /* auditing must not break the action it records */ }
}

/**
 * Refuse a command that would write findings on this host only. On a replica's host (shared database named, no
 * database named explicitly) such a write would reach one replica, while the shared record owns these columns; say
 * where to make the change instead. Passing --db-path edits that one database on purpose.
 */
export function refuseReplicaLocalWrite(what: string, dbPath: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
  if (dbPath || !haDatabaseNamed(env)) return;
  throw new Error(`${what} would change only this host's database, but this host is a server replica with a shared database (ZERO_HA_DATABASE_URL). Make the change in the console or through the findings API so every replica sees it, or pass --db-path to edit one database on purpose.`);
}
