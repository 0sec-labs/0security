// Database file location, reset/repair and open-time safety checks.
import { isBunRuntime, type ShimmedDatabase } from "./wasm-shim.js";
import { homeStateDir } from "../shared/index.js";
import { ensureDatabaseDirectory } from "./db-directory.js";
import { join } from "node:path";
import { closeSync, existsSync, lstatSync, openSync, readSync, renameSync, rmSync, type Stats } from "node:fs";
import { acquireDatabaseMaintenance, type DatabaseOwnershipDeps } from "./database-ownership.js";


export const DEFAULT_DB_DIR = homeStateDir();

export const DEFAULT_DB_PATH = join(DEFAULT_DB_DIR, "0.db");


export function resolveOsecDbPath(dbPath?: string): string {
  const configuredPath = process.env["ZERO_DB_PATH"]?.trim();
  return dbPath ?? (configuredPath ? configuredPath : DEFAULT_DB_PATH);
}


export interface ResetDatabaseDeps extends DatabaseOwnershipDeps {
  /** Filesystem rename; injectable to exercise the abort-before-removal path. */
  rename?: (from: string, to: string) => void;
}

function assertRegularDatabasePath(path: string, operation: string): void {
  let stat: Stats;
  try { stat = lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isFile() && !stat.isSymbolicLink()) {
    throw new Error(`Refusing to ${operation} ${path}: the database path is not a regular file (is it a directory?). Check ZERO_DB_PATH / --db-path.`);
  }
}

/**
 * Run `mutate` while holding the exclusive maintenance claim, after verifying
 * that no live process has registered the database open. Nothing is touched
 * when the check refuses.
 */
export function withDatabaseMaintenance<T>(
  path: string,
  operation: "repair" | "reset",
  deps: DatabaseOwnershipDeps,
  mutate: () => T,
): T {
  ensureDatabaseDirectory(path);
  assertRegularDatabasePath(path, operation);
  const release = acquireDatabaseMaintenance(path, operation, deps);
  try { return mutate(); }
  finally { release(); }
}

/**
 * Explicit, destructive reset of the database and its sidecars (no backup).
 *
 * Refuses to touch anything when the base path is a directory or other
 * non-file, or when any live process has registered the database open (see
 * database-ownership.ts). Symlinks are removed as links, never followed.
 * Recursive removal applies solely to the `.lock` path (node-sqlite3-wasm uses a
 * lock directory), never to the database path.
 */
export function resetOsecDatabase(dbPath?: string, deps: ResetDatabaseDeps = {}): string {
  const path = resolveOsecDbPath(dbPath);
  return withDatabaseMaintenance(path, "reset", deps, () => {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      // force swallows ENOENT; non-recursive removes symlinks as links and fails on directories.
      rmSync(`${path}${suffix}`, { force: true });
    }
    rmSync(`${path}.lock`, { force: true, recursive: true });
    rmSync(`${path}.lock.holder`, { force: true });
    return path;
  });
}


export function timestampTag(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

const BACKUP_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;

/**
 * Move the database and every sidecar aside as one unit. The caller must hold
 * the maintenance claim (see withDatabaseMaintenance).
 *
 * Every file is renamed (same directory, atomic, nothing is copied or deleted).
 * If any rename fails, the files already moved are moved back and the error is
 * thrown, so a failure leaves the original layout in place and no data removed.
 * The VFS `.lock` directory holds no data and is removed only after all moves.
 * Returns the backup base path, or null when there was nothing to move.
 */
export function backupCorruptDatabase(path: string, deps: ResetDatabaseDeps = {}): string | null {
  const present = BACKUP_SUFFIXES.filter(suffix => existsSyncOrLink(`${path}${suffix}`));
  if (present.length === 0) {
    rmSync(`${path}.lock`, { force: true, recursive: true });
    return null;
  }

  let backupPath = `${path}.corrupt-${timestampTag()}`;
  for (let n = 1; BACKUP_SUFFIXES.some(suffix => existsSyncOrLink(`${backupPath}${suffix}`)); n++) {
    backupPath = `${path}.corrupt-${timestampTag()}-${n}`;
  }

  const rename = deps.rename ?? renameSync;
  const moved: string[] = [];
  try {
    for (const suffix of present) {
      rename(`${path}${suffix}`, `${backupPath}${suffix}`);
      moved.push(suffix);
    }
  } catch (error) {
    const stuck: string[] = [];
    for (const suffix of moved.reverse()) {
      try { renameSync(`${backupPath}${suffix}`, `${path}${suffix}`); }
      catch { stuck.push(`${backupPath}${suffix}`); }
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not back up ${path}: ${reason}. Nothing was deleted.` +
      (stuck.length ? ` These files could not be moved back and hold your data: ${stuck.join(", ")}.` : ""),
      { cause: error },
    );
  }
  rmSync(`${path}.lock`, { force: true, recursive: true });
  return backupPath;
}

function existsSyncOrLink(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}


export function ensureDatabaseHealthy(sqlite: ShimmedDatabase): void {
  const rows = sqlite.prepare("PRAGMA quick_check(1)").all() as Array<Record<string, unknown>>;
  const first = rows[0] ? Object.values(rows[0])[0] : "ok";
  if (typeof first === "string" && first.toLowerCase() !== "ok") {
    throw new Error(first);
  }
}


/** Reject unsupported WAL files without editing their header or sidecars.
 * A WAL can contain committed data missing from the main file. Conversion must
 * be performed by a native SQLite connection after all other users stop.
 */
export function assertDatabaseEngineCompatibility(path: string): void {
  if (isBunRuntime() || path === ":memory:" || !existsSync(path)) return;
  const header = Buffer.alloc(20);
  const fd = openSync(path, "r");
  let bytesRead: number;
  try { bytesRead = readSync(fd, header, 0, header.length, 0); }
  finally { closeSync(fd); }
  if (bytesRead < header.length || header.subarray(0, 16).toString("ascii") !== "SQLite format 3\0") return;
  if (header[18] !== 2 && header[19] !== 2) return;
  throw new Error(
    `Cannot open WAL-mode database at ${path} with the Node WASM SQLite engine. ` +
    "The database and WAL/SHM files have been preserved. Stop all database users, " +
    "back up the database together with its sidecars, then use a native SQLite " +
    "connection to checkpoint the WAL and set PRAGMA journal_mode=DELETE. " +
    "Do not delete WAL/SHM files or rewrite the database header. Alternatively, use the Bun native SQLite runtime.",
  );
}


/**
 * Explain a failed open. SQLite's own words ("database is locked", "database disk image is
 * malformed") do not say which file, who is likely to blame or what is safe to do next, and the
 * obvious fix for the first (delete `-journal` too) is what turns it into the second.
 * The original error stays the `cause` and its text stays in the message.
 */
export function explainDatabaseOpenError(path: string, error: unknown): Error {
  const text = error instanceof Error ? error.message : String(error);
  const unchanged = error instanceof Error ? error : new Error(text);
  if (path === ":memory:") return unchanged;
  if (/database is locked|SQLITE_BUSY/i.test(text) && existsSync(`${path}.lock`)) {
    return new Error(
      `${text}. ${path} is in use by another 0 process, or a process that was killed left ${path}.lock behind. ` +
      "Stop the other process, or give each concurrent run its own HOME (HOME=<new dir>) or --db-path. " +
      `If no 0 process is running, remove only the ${path}.lock directory and keep ${path}-journal: ` +
      "SQLite uses the journal to undo the interrupted write, and deleting it corrupts the database.",
      { cause: error },
    );
  }
  if (/malformed|not a database|invalid page number|never used|out of order|btreeInitPage|\*\*\* in database/i.test(text)) {
    return new Error(
      `${text}. ${path} is damaged. Usual causes: the file was copied while a 0 process was using it, ` +
      `${path}-journal or ${path}.lock was deleted after a crash, a 0 process was killed during a write, ` +
      "or another SQLite program or a differently built 0 (npm package and standalone binary) used the same file at the same time. " +
      `Nothing was changed. To start empty, move ${path} and any ${path}-journal and ${path}.lock aside together (the scan history in it is lost), ` +
      "and give each concurrent run its own HOME.",
      { cause: error },
    );
  }
  return unchanged;
}
