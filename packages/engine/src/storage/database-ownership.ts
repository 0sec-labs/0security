// Cross-process ownership and maintenance exclusion for disk-backed databases.
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface DatabaseOwnershipDeps {
  /** Signal-0 probe; defaults to process.kill. Injectable for tests. */
  probe?: (pid: number) => void;
  /** Wall clock in milliseconds. Injectable for lock-age tests. */
  now?: () => number;
}

interface RegisterDatabaseOwnerOptions {
  readOnly?: boolean;
}

interface LiveDatabaseOwner {
  pid: number;
  ownerPath: string;
}

const MALFORMED_CLAIM_GRACE_MS = 10_000;
const RECENT_LOCK_WINDOW_MS = 5 * 60_000;
const processStartedAt = new Date(Date.now() - process.uptime() * 1_000).toISOString();
const processToken = randomUUID();
const openDatabases = new Map<string, { count: number; ownerPath: string | undefined }>();
const maintenanceOpenBypass = new Set<string>();
let exitCleanupInstalled = false;

/** Resolve aliases to one storage identity, including before the database exists. */
function canonicalDatabasePath(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const absolute = resolve(path);
    return join(realpathSync(dirname(absolute)), basename(absolute));
  }
}

function ownersPath(path: string): string {
  return `${path}.owners`;
}

function claimPath(path: string): string {
  return `${path}.maintenance`;
}

function isProcessAlive(pid: number, probe: (pid: number) => void): boolean {
  try {
    probe(pid);
    return true;
  } catch (error) {
    // EPERM means the process exists but cannot be signalled.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function removeEmptyOwnersDirectory(path: string): void {
  try { rmdirSync(ownersPath(path)); }
  catch { /* Another owner exists or the directory is already absent. */ }
}

function installExitCleanup(): void {
  if (exitCleanupInstalled) return;
  exitCleanupInstalled = true;
  process.once("exit", () => {
    for (const [path, entry] of openDatabases) {
      if (entry.ownerPath !== undefined) {
        try { rmSync(entry.ownerPath, { force: true }); } catch { /* Best effort during exit. */ }
      }
      removeEmptyOwnersDirectory(path);
    }
    openDatabases.clear();
  });
}

/** Classify claims for ordinary openers without modifying operator-visible evidence. */
function activeMaintenancePid(path: string, now: () => number = Date.now): number | undefined | null {
  const maintenance = claimPath(path);
  let claimStat: Stats;
  try { claimStat = statSync(maintenance); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const claim = readMaintenanceClaim(maintenance);
  if (claim !== undefined) return claim.pid;
  return now() - claimStat.mtimeMs > MALFORMED_CLAIM_GRACE_MS ? undefined : null;
}

function isReadOnlyRegistrationFailure(error: unknown): boolean {
  return ["EACCES", "EROFS", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
}

/** Register one process as an owner before opening either SQLite engine. */
export function registerDatabaseOwner(path: string, options: RegisterDatabaseOwnerOptions = {}): () => void {
  if (!path || path === ":memory:" || path.startsWith("file:")) return () => undefined;
  const canonicalPath = canonicalDatabasePath(path);

  const mayBypassMaintenance = (pid: number | undefined | null) =>
    pid === process.pid && maintenanceOpenBypass.has(canonicalPath);
  const maintenanceBlocksOpen = (pid: number | undefined | null) => {
    if (pid === undefined || mayBypassMaintenance(pid)) return false;
    if (pid === null || pid === process.pid) return true;
    return isProcessAlive(pid, candidate => { process.kill(candidate, 0); });
  };
  const before = activeMaintenancePid(canonicalPath);
  if (maintenanceBlocksOpen(before)) {
    throw new Error(`Database maintenance is in progress for ${path}; retry after it finishes.`);
  }

  const existing = openDatabases.get(canonicalPath);
  if (existing) {
    existing.count++;
    return makeRelease(canonicalPath);
  }

  const directory = ownersPath(canonicalPath);
  const ownerPath = `${directory}/${process.pid}-${processToken}`;
  let fd: number | undefined;
  let ownerRecordWritten = false;
  try {
    for (let attempt = 0; attempt < 2 && fd === undefined; attempt++) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      try { fd = openSync(ownerPath, "wx", 0o600); }
      catch (error) {
        // The prior last owner can remove the empty directory between mkdir/open.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt > 0) throw error;
      }
    }
    if (fd === undefined) throw new Error(`Could not register database owner for ${path}.`);
    writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: processStartedAt }) + "\n");
    closeSync(fd);
    fd = undefined;
    ownerRecordWritten = true;
  } catch (error) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* Preserve the registration error. */ }
    try { rmSync(ownerPath, { force: true }); } catch { /* Best effort after a partial registration. */ }
    removeEmptyOwnersDirectory(canonicalPath);
    if (!options.readOnly || !isReadOnlyRegistrationFailure(error)) throw error;
  }
  openDatabases.set(canonicalPath, { count: 1, ownerPath: ownerRecordWritten ? ownerPath : undefined });
  installExitCleanup();

  // This second check is paired with maintenance's publish-then-scan ordering.
  // It closes the race where a claim appears after the first check.
  const after = activeMaintenancePid(canonicalPath);
  if (maintenanceBlocksOpen(after)) {
    makeRelease(canonicalPath)();
    throw new Error(`Database maintenance is in progress for ${path}; retry after it finishes.`);
  }
  return makeRelease(canonicalPath);
}

/** Permit only repair's verification handle to open under its own claim. */
export function openDuringDatabaseMaintenance<T>(path: string, open: () => T): T {
  const canonicalPath = canonicalDatabasePath(path);
  maintenanceOpenBypass.add(canonicalPath);
  try { return open(); }
  finally { maintenanceOpenBypass.delete(canonicalPath); }
}

function makeRelease(path: string): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const entry = openDatabases.get(path);
    if (!entry) return;
    entry.count--;
    if (entry.count > 0) return;
    openDatabases.delete(path);
    if (entry.ownerPath !== undefined) rmSync(entry.ownerPath, { force: true });
    removeEmptyOwnersDirectory(path);
  };
}

function liveDatabaseOwnerRecords(path: string, deps: DatabaseOwnershipDeps): LiveDatabaseOwner[] {
  const probe = deps.probe ?? ((pid: number) => { process.kill(pid, 0); });
  let names: string[];
  try { names = readdirSync(ownersPath(path)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const live: LiveDatabaseOwner[] = [];
  for (const name of names) {
    const match = /^(\d{1,10})-[0-9a-f-]+$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    const ownerPath = `${ownersPath(path)}/${name}`;
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    if (isProcessAlive(pid, probe)) live.push({ pid, ownerPath });
    else {
      try { rmSync(ownerPath, { force: true }); } catch { /* Stale cleanup is best effort. */ }
    }
  }
  if (live.length === 0) removeEmptyOwnersDirectory(path);
  return live.sort((a, b) => a.pid - b.pid);
}

/** Live owners other than this process. Dead entries are ignored and reaped. */
export function liveDatabaseOwners(path: string, deps: DatabaseOwnershipDeps = {}): number[] {
  if (!path || path === ":memory:" || path.startsWith("file:")) return [];
  return liveDatabaseOwnerRecords(canonicalDatabasePath(path), deps).map(owner => owner.pid);
}

interface MaintenanceClaim {
  pid: number;
  token: string;
}

function readMaintenanceClaim(path: string): MaintenanceClaim | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; token?: unknown };
    return typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0 &&
      typeof parsed.token === "string" && parsed.token.length > 0
      ? { pid: parsed.pid, token: parsed.token }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Release only this acquisition's still-published claim. */
function releaseMaintenanceClaim(maintenance: string, token: string): boolean {
  if (readMaintenanceClaim(maintenance)?.token !== token) return false;
  // Claims are never replaced automatically; only a manual removal can race this unlink.
  try { unlinkSync(maintenance); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  return true;
}

function publishMaintenanceClaim(path: string, operation: "reset" | "repair", token: string): void {
  const maintenance = claimPath(path);
  const temporary = `${maintenance}.${process.pid}-${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: processStartedAt, operation }) + "\n");
    closeSync(fd);
    fd = undefined;
    // A hard link publishes the already-complete inode without replacing another holder's claim.
    linkSync(temporary, maintenance);
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* Preserve the claim error. */ }
    rmSync(temporary, { force: true });
  }
}

function recentNonSymlinkLock(path: string, now: () => number): boolean {
  try {
    const database = lstatSync(path);
    if (!database.isFile() && !database.isSymbolicLink()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    const stat = lstatSync(`${path}.lock`);
    return !stat.isSymbolicLink() && now() - stat.mtimeMs <= RECENT_LOCK_WINDOW_MS;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Atomically exclude new openers for the full destructive operation. Publishing
 * the claim before scanning owners is paired with each opener's second check.
 */
export function acquireDatabaseMaintenance(
  path: string,
  operation: "reset" | "repair",
  deps: DatabaseOwnershipDeps = {},
): () => void {
  const canonicalPath = canonicalDatabasePath(path);
  const maintenance = claimPath(canonicalPath);
  const probe = deps.probe ?? ((pid: number) => { process.kill(pid, 0); });
  const now = deps.now ?? Date.now;
  const token = randomUUID();
  const ownEntry = openDatabases.get(canonicalPath);
  if (ownEntry) {
    throw new Error(
      `Refusing to ${operation} ${path}: this process still has the database open (${ownEntry.count} handle(s)); close it first.`,
    );
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      publishMaintenanceClaim(canonicalPath, operation, token);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const claim = readMaintenanceClaim(maintenance);
      if (claim !== undefined) {
        if (claim.pid !== process.pid && !isProcessAlive(claim.pid, probe)) {
          throw new Error(
            `Refusing to ${operation} ${path}: ${maintenance} was left by process ${claim.pid}, which is no longer running. Remove it and retry.`,
          );
        }
        throw new Error(`Refusing to ${operation} ${path}: process ${claim.pid} holds ${maintenance}.`);
      }
      let claimStat: Stats;
      try { claimStat = statSync(maintenance); }
      catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw statError;
      }
      if (now() - claimStat.mtimeMs > MALFORMED_CLAIM_GRACE_MS) {
        throw new Error(
          `Refusing to ${operation} ${path}: ${maintenance} is incomplete or unreadable. ` +
          "If no 0 maintenance is running, remove it and retry.",
        );
      }
      throw new Error(`Refusing to ${operation} ${path}: another maintenance operation holds ${maintenance}.`);
    }

    try {
      const owners = liveDatabaseOwnerRecords(canonicalPath, deps);
      if (owners.length > 0) {
        const owner = owners[0]!;
        throw new Error(
          `Refusing to ${operation} ${path}: process ${owner.pid} has the database open (owner record ${owner.ownerPath}). ` +
          "Stop it and retry; if no such 0 process is running, remove that file.",
        );
      }
      if (recentNonSymlinkLock(path, now)) {
        throw new Error(
          `Refusing to ${operation} ${path}: ${path}.lock was modified recently and may be held by a running process.`,
        );
      }
    } catch (error) {
      releaseMaintenanceClaim(maintenance, token);
      throw error;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseMaintenanceClaim(maintenance, token);
    };
  }
  throw new Error(`Refusing to ${operation} ${path}: could not acquire ${maintenance}.`);
}
