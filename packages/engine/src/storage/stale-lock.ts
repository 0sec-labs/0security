// Recovery of a stale `<db>.lock` directory left by a killed process.
//
// node-sqlite3-wasm's VFS takes `mkdir <db>.lock` for every lock level (readers too) and removes it with rmdir when the
// connection returns to lock level NONE. A process killed in between (a model-launched `0` command hit by the bash
// timeout, SIGKILL, OOM) leaves the directory forever, and every later statement waits the busy timeout and fails with
// "database is locked". The VFS lives inside the wasm module, so recovery happens around it, at open and when a
// statement reports the lock.
//
// A lock is stale only when ALL of these hold:
//   (a) no process other than this one is live as a registered owner (`<db>.owner.<pid>`) or as the recorded holder
//       (`<db>.lock.holder`, best-effort, written before lock-taking statements); dead pids never count and unsure
//       answers count as live;
//   (b) the directory's mtime is older than the threshold (ZERO_DB_STALE_LOCK_MS, default 30 s, minimum 5 s).
// Removal is rename-aside then rmdir (never recursive), and the renamed directory must be the one that was judged.
import { currentProcessRecord, listLiveDatabaseOwners, recordTextIsLive, type DatabaseOwnershipDeps } from "./database-ownership.js";
import { readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { diag } from "../diagnostics/channel.js";

export const STALE_LOCK_ENV = "ZERO_DB_STALE_LOCK_MS";
export const DEFAULT_STALE_LOCK_MS = 30_000;
export const MIN_STALE_LOCK_MS = 5_000;

export function staleLockThresholdMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[STALE_LOCK_ENV]?.trim();
  if (!raw) return DEFAULT_STALE_LOCK_MS;
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_STALE_LOCK_MS;
  return Math.max(MIN_STALE_LOCK_MS, Math.floor(value));
}

export const holderPath = (dbPath: string): string => `${dbPath}.lock.holder`;

let lastHolderWrite = 0;
/** Best-effort: record this process as the likely lock holder. Throttled; never throws. */
export function noteLockHolder(dbPath: string, now = Date.now()): void {
  if (now - lastHolderWrite < 250) return;
  lastHolderWrite = now;
  try { writeFileSync(holderPath(dbPath), currentProcessRecord(), { mode: 0o600 }); } catch { /* best effort */ }
}

// Connections of this process: a lock one of them holds in an open transaction is never stale, however old.
const localConnections = new Map<string, Set<() => boolean>>();
/** Register a connection's "is in a transaction" probe; returns the unregister function. */
export function registerLocalConnection(dbPath: string, inTransaction: () => boolean): () => void {
  let set = localConnections.get(dbPath);
  if (!set) localConnections.set(dbPath, set = new Set());
  set.add(inTransaction);
  return () => { set.delete(inTransaction); if (set.size === 0) localConnections.delete(dbPath); };
}
function localTransactionOpen(dbPath: string): boolean {
  for (const probe of localConnections.get(dbPath) ?? []) { try { if (probe()) return true; } catch { return true; } }
  return false;
}

/** Remove the holder file when it still names this process (called when a connection closes). */
export function clearLockHolder(dbPath: string): void {
  lastHolderWrite = 0;
  try {
    const pid = (JSON.parse(readFileSync(holderPath(dbPath), "utf8")) as { pid?: number }).pid;
    if (pid === process.pid) rmSync(holderPath(dbPath), { force: true });
  } catch { /* none, unreadable or already gone */ }
}

export function isDatabaseLockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|SQLITE_BUSY/i.test(message);
}

export interface StaleLockDeps extends DatabaseOwnershipDeps {
  env?: Record<string, string | undefined>;
}

/**
 * Remove `<dbPath>.lock` when it is provably stale. Returns true when the directory is gone afterwards by this call.
 * `dbPath` must be the canonical database path (the one the VFS locks beside).
 */
export function recoverStaleDatabaseLock(dbPath: string, deps: StaleLockDeps = {}): boolean {
  const lock = `${dbPath}.lock`;
  const now = (deps.now ?? Date.now)();
  let before;
  try { before = statSync(lock); } catch { return false; }
  if (!before.isDirectory()) return false;
  if (localTransactionOpen(dbPath)) return false;
  const threshold = staleLockThresholdMs(deps.env);
  const age = now - before.mtimeMs;
  if (age < threshold) return false;

  // (a) live registered owners other than this process; stale session files are cleaned by the listing.
  if (listLiveDatabaseOwners(dbPath, deps).some(owner => owner.pid !== process.pid)) return false;
  // Recorded holder: a live process other than this one protects the lock.
  let holderText = "";
  try { holderText = readFileSync(holderPath(dbPath), "utf8"); } catch { /* none recorded */ }
  if (holderText) {
    let holderPid = 0;
    try { holderPid = (JSON.parse(holderText) as { pid?: number }).pid ?? 0; } catch { /* unreadable */ }
    if (holderPid !== process.pid && recordTextIsLive(holderText, deps)) return false;
  }

  const aside = `${lock}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
  try { renameSync(lock, aside); } catch { return false; } // ENOENT: someone else recovered or the holder released
  let moved;
  try { moved = statSync(aside); } catch { return false; }
  if (moved.ino !== before.ino || moved.mtimeMs !== before.mtimeMs) {
    // A different, fresh lock was taken between the judgement and the rename: put it back.
    try { renameSync(aside, lock); } catch { /* narrow race; the holder's own rmdir tolerates ENOENT */ }
    return false;
  }
  try { rmdirSync(aside); } catch { return false; }
  try { rmSync(holderPath(dbPath), { force: true }); } catch { /* best effort */ }
  diag.warn(
    "db_stale_lock_removed",
    `Removed stale database lock ${lock} (last modified ${Math.round(age / 1000)}s ago, no live process owns it). ` +
    "A process that was killed while using the database left it behind.",
    { path: dbPath, ageMs: Math.round(age) },
  );
  return true;
}

/** Run `operation`; when it reports a locked database and the lock is stale, remove it and run it once more. */
export function withStaleLockRecovery<T>(dbPath: string, operation: () => T, deps: StaleLockDeps = {}): T {
  try { return operation(); }
  catch (error) {
    if (!isDatabaseLockedError(error) || !recoverStaleDatabaseLock(dbPath, deps)) throw error;
    return operation();
  }
}
