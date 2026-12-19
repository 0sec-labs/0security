// Recovery of a stale `<db>.lock` directory left by a killed process.
//
// node-sqlite3-wasm's VFS takes `mkdir <db>.lock` for every lock level (readers too) and removes it with rmdir when the
// connection returns to lock level NONE. A process killed in between (a model-launched `0` command hit by the bash
// timeout, SIGKILL, OOM) leaves the directory forever, and every later statement waits the busy timeout and fails with
// "database is locked". The VFS lives inside the wasm module, so recovery happens around it, at open and when a
// statement reports the lock.
//
// A lock is stale only when ALL of these hold:
//   (a) no process other than this one is live as a registered owner (`<db>.owner.<pid>`, writable opens), a registered
//       reader (`<db>.reader.<pid>`, read-only opens, which take the same lock) or as the recorded holder
//       (`<db>.lock.holder`, best-effort, written before lock-taking statements); dead pids never count and unsure
//       answers count as live;
//   (b) the directory's mtime is older than the threshold (ZERO_DB_STALE_LOCK_MS, default 30 s, minimum 5 s).
// Removal is rename-aside then rmdir (never recursive), and the renamed directory must be the one that was judged.
// A connection's own unlock removes the lock directory only when it is the one that connection created (see
// guardLockDirectory), so a holder whose lock was wrongly judged stale cannot remove the next holder's lock.
import { currentProcessRecord, listLiveDatabaseOwners, pidIsLive, recordTextIsLive, type DatabaseOwnershipDeps } from "./database-ownership.js";
import fs, { closeSync, fstatSync, linkSync, openSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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

// Read-only connections take the VFS lock too, so they register like owners (best effort, refcounted per path).
const readers = new Map<string, { count: number; file: string }>();
/** Register this process as a reader of `dbPath` (canonical); returns the release function. Never throws. */
export function registerLockReader(dbPath: string): () => void {
  let entry = readers.get(dbPath);
  if (entry) entry.count++;
  else {
    const file = `${dbPath}.reader.${process.pid}`;
    try { writeFileSync(file, currentProcessRecord(), { mode: 0o600 }); } catch { return () => {}; }
    readers.set(dbPath, entry = { count: 1, file });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--entry.count > 0) return;
    readers.delete(dbPath);
    try { rmSync(entry.file, { force: true }); } catch { /* already gone */ }
  };
}

/** Whether a process other than this one is registered as a live reader; dead readers' files are removed. */
function liveReaderElsewhere(dbPath: string, deps: DatabaseOwnershipDeps): boolean {
  const prefix = `${basename(dbPath)}.reader.`;
  let names: string[];
  try { names = readdirSync(dirname(dbPath)); } catch { return false; }
  let live = false;
  for (const name of names) {
    if (!name.startsWith(prefix) || !/^\d+$/.test(name.slice(prefix.length))) continue;
    const pid = Number(name.slice(prefix.length));
    if (pid === process.pid) continue;
    const file = join(dirname(dbPath), name);
    let text = "";
    try { text = readFileSync(file, "utf8"); } catch { /* unreadable */ }
    // Unreadable or half-written: only a dead pid proves it stale.
    if (text ? recordTextIsLive(text, deps) : pidIsLive(pid, deps)) live = true;
    else try { rmSync(file, { force: true }); } catch { /* best effort */ }
  }
  return live;
}

// The VFS takes the lock with fs.mkdirSync and releases it with fs.rmdirSync on the shared node:fs module. For the
// lock directories of open connections, remember which directory this process created and remove only that one.
const guarded = new Map<string, number>();
const created = new Map<string, { dev: number; ino: number }>();
let patched = false;
/** Guard `<dbPath>.lock` while a connection is open; returns the unregister function. */
export function guardLockDirectory(dbPath: string): () => void {
  const lock = `${dbPath}.lock`;
  installLockGuard();
  guarded.set(lock, (guarded.get(lock) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (guarded.get(lock) ?? 1) - 1;
    if (count > 0) guarded.set(lock, count);
    else { guarded.delete(lock); created.delete(lock); }
  };
}
function installLockGuard(): void {
  if (patched) return;
  patched = true;
  const mkdir = fs.mkdirSync;
  const rmdir = fs.rmdirSync;
  fs.mkdirSync = function (this: unknown, ...args: Parameters<typeof fs.mkdirSync>) {
    const result = mkdir.apply(this, args);
    const path = args[0];
    if (typeof path === "string" && guarded.has(path)) {
      try { const info = statSync(path); created.set(path, { dev: info.dev, ino: info.ino }); } catch { created.delete(path); }
    }
    return result;
  } as typeof fs.mkdirSync;
  fs.rmdirSync = function (this: unknown, ...args: Parameters<typeof fs.rmdirSync>) {
    const path = args[0];
    if (typeof path === "string" && guarded.has(path)) {
      const mine = created.get(path);
      created.delete(path);
      let info;
      try { info = statSync(path); } catch { return rmdir.apply(this, args); } // gone: let rmdir report ENOENT
      if (!mine || info.dev !== mine.dev || info.ino !== mine.ino) return; // another holder's lock: leave it
    }
    return rmdir.apply(this, args);
  } as typeof fs.rmdirSync;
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
  if (liveReaderElsewhere(dbPath, deps)) return false;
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

/**
 * Take an exclusive lock file (`wx`) that records this pid. A lock file is recovered only when it names a pid that no
 * longer exists; an empty, unreadable or live one is left alone. Returns the release function, or undefined when the
 * lock is held. Release removes the file only while it is still the one this call created.
 */
export function takePidLockFile(path: string, deps: DatabaseOwnershipDeps = {}): (() => void) | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try { fd = openSync(path, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0 || !removeDeadPidLockFile(path, deps)) return undefined;
      continue;
    }
    let own;
    try { writeFileSync(fd, String(process.pid)); own = fstatSync(fd); }
    catch (error) { closeSync(fd); try { unlinkSync(path); } catch { /* already gone */ } throw error; }
    return () => {
      closeSync(fd);
      try { const now = statSync(path); if (now.dev === own.dev && now.ino === own.ino) unlinkSync(path); } catch { /* already gone */ }
    };
  }
  return undefined;
}

/** Remove a lock file whose recorded pid is dead; true when the path is free to take again. */
function removeDeadPidLockFile(path: string, deps: DatabaseOwnershipDeps): boolean {
  let before;
  let text;
  try { before = statSync(path); text = readFileSync(path, "utf8").trim(); } catch { return false; }
  const pid = /^\d+$/.test(text) ? Number(text) : 0;
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || pidIsLive(pid, deps)) return false;
  const aside = `${path}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
  try { renameSync(path, aside); } catch { return true; } // ENOENT: removed by its holder or another recovery
  try {
    const moved = statSync(aside);
    // A different, fresh lock was taken between the judgement and the rename: put it back unless the path is taken again.
    if (moved.dev !== before.dev || moved.ino !== before.ino) { try { linkSync(aside, path); } catch { /* taken again */ } return false; }
    diag.warn("lock_file_stale_removed", `Removed lock file ${path} left by process ${pid}, which no longer exists.`, { path, pid });
    return true;
  } finally { try { unlinkSync(aside); } catch { /* already gone */ } }
}
