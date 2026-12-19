// Liveness protocol for destructive database maintenance (repair, reset).
//
// SQLite's own lock (a `<db>.lock` directory in node-sqlite3-wasm, nothing at all
// in Bun) exists only while a transaction runs and records no owner, so it cannot
// prove that nobody has the database open. Instead every writable open registers
// a session file `<db>.owner.<pid>` and removes it on close. Maintenance first takes
// an exclusive `<db>.repair.lock` directory and then refuses if any live session
// exists. Openers register first and then look for the repair lock, so either the
// opener sees the lock and backs off or the repair sees the session and refuses.
import { execFileSync } from "node:child_process";
import {
  closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { diag } from "../diagnostics/channel.js";

/** The only registration failure that may stop a database from opening: repair or reset is running. */
export class DatabaseMaintenanceInProgressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseMaintenanceInProgressError";
  }
}

/**
 * The one path every route to a database file shares. A process that opens the file through a symlink must register its
 * session beside the real file, because that is where repair and reset look: a session beside the link would be invisible to
 * them. Falls back to the absolute path when the file does not exist yet.
 */
export function canonicalDatabasePath(dbPath: string): string {
  const path = resolve(dbPath);
  try { return realpathSync(path); } catch { return path; }
}

export interface DatabaseOwnershipDeps {
  /** Signal-0 probe; defaults to process.kill. Injectable for tests. */
  probe?: (pid: number) => void;
  /** Start-time identity of a pid, or null when it cannot be determined. */
  startTime?: (pid: number) => string | null;
  now?: () => number;
}

interface OwnerRecord { pid: number; startTime: string | null; token: string; }

/** Opaque start-time string of a process; null when this platform cannot tell. */
export function processStartTime(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22 (starttime); the command name in field 2 may contain spaces or ')'.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[19] ?? null;
    }
    if (process.platform === "darwin") {
      const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
      }).trim();
      return out || null;
    }
  } catch { /* process gone or ps unavailable */ }
  return null;
}

function defaultProbe(pid: number): void { process.kill(pid, 0); }

/** ESRCH means no such process; success and EPERM both mean it exists. */
function pidExists(pid: number, probe: (pid: number) => void): boolean {
  try { probe(pid); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Whether `pid` exists (signal-0 probe; unsure answers count as live). */
export function pidIsLive(pid: number, deps: DatabaseOwnershipDeps = {}): boolean {
  return pidExists(pid, deps.probe ?? defaultProbe);
}

/** True when the record names a live process. Unsure answers count as live. */
function recordIsLive(record: OwnerRecord, deps: DatabaseOwnershipDeps): boolean {
  if (!pidExists(record.pid, deps.probe ?? defaultProbe)) return false;
  if (record.startTime === null) return true; // cannot tell whether the pid was reused
  const current = (deps.startTime ?? processStartTime)(record.pid);
  if (current === null) return true;
  return current === record.startTime;
}

/** True when `text` is a serialized owner record naming a live process (unreadable text counts as not live here). */
export function recordTextIsLive(text: string, deps: DatabaseOwnershipDeps = {}): boolean {
  const record = parseRecord(text);
  return record !== null && recordIsLive(record, deps);
}

/** Serialized record for this process, for sibling holder files. */
export function currentProcessRecord(): string {
  return JSON.stringify({ pid: process.pid, startTime: processStartTime(process.pid), token: randomBytes(6).toString("hex") });
}

function parseRecord(text: string): OwnerRecord | null {
  try {
    const value = JSON.parse(text) as Partial<OwnerRecord>;
    if (Number.isSafeInteger(value.pid) && (value.pid as number) > 0 && typeof value.token === "string"
      && (value.startTime === null || typeof value.startTime === "string")) return value as OwnerRecord;
  } catch { /* fall through */ }
  return null;
}

function safeRead(file: string): string {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

const repairLockPath = (path: string) => `${path}.repair.lock`;
const LOCK_GRACE_MS = 30_000;
/** A VFS `.lock` directory is treated as possibly in use for this long. */
export const UNREGISTERED_LOCK_MS = 5 * 60_000;

// --- registration (every writable open) -------------------------------------

const held = new Map<string, { count: number; file: string; token: string }>();

const NO_HARDLINK = new Set(["EPERM", "ENOTSUP", "ENOSYS", "EXDEV", "EINVAL"]);

function writeSession(file: string, token: string): void {
  const record: OwnerRecord = { pid: process.pid, startTime: processStartTime(process.pid), token };
  const body = JSON.stringify(record);
  const tmp = `${file}.${token}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try { writeSync(fd, body); } finally { closeSync(fd); }
    // link() fails with EEXIST like O_EXCL and publishes the complete content atomically.
    linkSync(tmp, file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (!NO_HARDLINK.has(code)) throw error;
    // No hard links on this filesystem: exclusive-create the final name directly. A reader that
    // sees a half-written file treats it as live (unreadable = unsure), never as stale.
    const fd = openSync(file, "wx", 0o600);
    try { writeSync(fd, body); } finally { closeSync(fd); }
  } finally { rmSync(tmp, { force: true }); }
}

let warned = false;

/**
 * Best-effort registration for database opens: opening must never depend on being able to
 * register. Only the deliberate maintenance-in-progress refusal propagates; any other failure
 * is reported once per process on the diagnostics channel and the open proceeds unregistered.
 */
export function registerDatabaseOwnerBestEffort(dbPath: string, deps: DatabaseOwnershipDeps = {}): () => void {
  try { return registerDatabaseOwner(dbPath, deps); }
  catch (error) {
    if (error instanceof DatabaseMaintenanceInProgressError) throw error;
    if (!warned) {
      warned = true;
      const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
      diag.warn(
        "db_owner_registration_skipped",
        `Could not register this process as an owner of ${dbPath} (${code}); opening anyway. ` +
        "Database repair/reset cannot see this process and can rely only on the recent-.lock check.",
        { path: dbPath, code },
      );
    }
    return () => {};
  }
}

/** Test seam: allow the once-per-process warning to fire again. */
export function _resetOwnerWarningForTests(): void { warned = false; }

/**
 * Register this process as a writer of `dbPath`. Returns a release function.
 * Throws when a maintenance operation holds (or has just taken) the repair lock.
 */
export function registerDatabaseOwner(dbPath: string, deps: DatabaseOwnershipDeps = {}): () => void {
  const path = canonicalDatabasePath(dbPath);
  let entry = held.get(path);
  if (entry) {
    entry.count++;
  } else {
    const token = randomBytes(12).toString("hex");
    const file = `${path}.owner.${process.pid}`;
    for (let attempt = 0; ; attempt++) {
      try { writeSession(file, token); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw error;
        // This process holds no session for the path, so a file under its pid is left by a dead predecessor.
        rmSync(file, { force: true });
      }
    }
    entry = { count: 1, file, token };
    held.set(path, entry);
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    const current = held.get(path);
    if (!current || --current.count > 0) return;
    held.delete(path);
    try {
      if (parseRecord(safeRead(current.file))?.token === current.token) unlinkSync(current.file);
    } catch { /* already gone */ }
  };
  const blocker = activeRepairLock(path, deps);
  if (blocker) {
    release();
    throw new DatabaseMaintenanceInProgressError(`Cannot open ${path}: ${blocker}`);
  }
  return release;
}

// --- inspection --------------------------------------------------------------

export interface LiveOwner { pid: number; file: string; unreadable?: boolean; }

/** Live registered sessions for `path`; provably stale session files are removed. Unreadable ones count as live. */
export function listLiveDatabaseOwners(dbPath: string, deps: DatabaseOwnershipDeps = {}): LiveOwner[] {
  const path = canonicalDatabasePath(dbPath);
  const dir = dirname(path);
  const prefix = `${basename(path)}.owner.`;
  const live: LiveOwner[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return live; }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    const file = join(dir, name);
    const tmp = /^(\d+)\.[0-9a-f]+\.tmp$/.exec(rest);
    if (tmp) {
      // Unpublished temp file of a crashed opener.
      if (!pidExists(Number(tmp[1]), deps.probe ?? defaultProbe)) rmSync(file, { force: true });
      continue;
    }
    if (!/^\d+$/.test(rest)) continue;
    const record = parseRecord(safeRead(file));
    if (!record || record.pid !== Number(rest)) {
      // Unreadable (possibly half-written): only a dead pid proves it stale.
      if (pidExists(Number(rest), deps.probe ?? defaultProbe)) live.push({ pid: Number(rest), file, unreadable: true });
      else rmSync(file, { force: true });
    } else if (recordIsLive(record, deps)) {
      live.push({ pid: record.pid, file });
    } else {
      rmSync(file, { force: true });
    }
  }
  return live;
}

/** Description of a live repair lock, or null when none (a stale one is ignored, not removed). */
function activeRepairLock(path: string, deps: DatabaseOwnershipDeps): string | null {
  const lock = repairLockPath(path);
  if (!existsSync(lock)) return null;
  const owner = parseRecord(safeRead(join(lock, "owner")));
  if (!owner) {
    // The owner file is written right after mkdir; only a young unreadable lock counts as live.
    return isYoung(lock, deps) ? `database maintenance is starting (${lock})` : null;
  }
  return recordIsLive(owner, deps)
    ? `database maintenance (repair/reset) is running in process ${owner.pid}; retry when it finishes`
    : null;
}

function isYoung(path: string, deps: DatabaseOwnershipDeps): boolean {
  try { return (deps.now ?? Date.now)() - statSync(path).mtimeMs < LOCK_GRACE_MS; } catch { return false; }
}

// --- exclusive maintenance ---------------------------------------------------

/**
 * Take the exclusive maintenance claim and verify nobody has the database open.
 * Nothing on disk besides the claim and provably stale session files is touched
 * before this returns. The returned function releases the claim.
 */
export function acquireDatabaseMaintenance(
  dbPath: string,
  operation: "repair" | "reset",
  deps: DatabaseOwnershipDeps = {},
): () => void {
  const path = canonicalDatabasePath(dbPath);
  const lock = repairLockPath(path);
  const token = randomBytes(12).toString("hex");
  const busy = (pid?: number) => new Error(
    `Refusing to ${operation} ${path}: another maintenance operation ${pid ? `(process ${pid}) ` : ""}holds ${lock}. Wait for it to finish.`,
  );

  for (let attempt = 0; ; attempt++) {
    try { mkdirSync(lock, { mode: 0o700 }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = parseRecord(safeRead(join(lock, "owner")));
      if (owner ? recordIsLive(owner, deps) : isYoung(lock, deps)) throw busy(owner?.pid);
      if (attempt > 0) throw busy();
      // Stale claim of a crashed run: move it aside and check that it is the one we judged stale.
      const aside = `${lock}.stale-${token}`;
      try { renameSync(lock, aside); } catch { continue; }
      const moved = parseRecord(safeRead(join(aside, "owner")));
      if (moved?.token !== owner?.token) {
        try { renameSync(aside, lock); } catch { /* narrow race; session check below still protects open databases */ }
        throw busy(moved?.pid);
      }
      rmSync(aside, { recursive: true, force: true });
    }
  }

  const release = (): void => { rmSync(lock, { recursive: true, force: true }); };
  try {
    const record: OwnerRecord = { pid: process.pid, startTime: processStartTime(process.pid), token };
    writeFileSync(join(lock, "owner"), JSON.stringify(record), { mode: 0o600 });
    const owners = listLiveDatabaseOwners(path, deps);
    if (owners.length > 0) {
      const who = owners.map(o => `process ${o.pid}`).join(", ");
      throw new Error(
        owners.some(o => o.unreadable)
          ? `Refusing to ${operation} ${path}: ${who} left a session file that cannot be read (${owners.find(o => o.unreadable)!.file}) and the process still exists, so it may have the database open. ` +
            "Stop it, or remove that file if you are sure it is not using the database. Nothing was changed."
          : `Refusing to ${operation} ${path}: ${who} ${owners.length === 1 ? "has" : "have"} the database open ` +
            `(registered in ${owners[0]!.file}). Stop ${owners.length === 1 ? "it" : "them"} and retry. Nothing was changed.`,
      );
    }
    const vfsLock = `${path}.lock`;
    if (existsSync(vfsLock)) {
      const age = (deps.now ?? Date.now)() - lstatSync(vfsLock).mtimeMs;
      if (age < UNREGISTERED_LOCK_MS) {
        throw new Error(
          `Refusing to ${operation} ${path}: ${vfsLock} was modified ${Math.round(age / 1000)}s ago, so a process that does not register itself ` +
          "(for example an older 0 version) may be writing. Wait a few minutes, or remove that directory yourself if no such process runs. Nothing was changed.",
        );
      }
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

// --- agent-child role (moved here so wasm-shim can enforce it for every store without importing the policy module) ---
/** Environment variable that marks a process as spawned by an agent run on behalf of a scan. */
export const DB_ROLE_ENV = "ZERO_DB_ROLE";
export const AGENT_CHILD_ROLE = "agent-child";
/** Set to 1 to let an agent child open the database for writing despite a live owner. */
export const ALLOW_SECOND_WRITER_ENV = "ZERO_DB_ALLOW_SECOND_WRITER";
export function isAgentChildProcess(env: Record<string, string | undefined> = process.env): boolean {
  return env[DB_ROLE_ENV]?.trim() === AGENT_CHILD_ROLE;
}

export class DatabaseSecondWriterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseSecondWriterError";
  }
}

/**
 * Refuse a writable open by an agent child while a live process other than this one owns the database. Stale owner
 * files (dead pids) are removed by the listing and never block. No-op for every other process.
 */
export function assertAgentChildMayWrite(
  dbPath: string,
  deps: DatabaseOwnershipDeps & { env?: Record<string, string | undefined> } = {},
): void {
  const env = deps.env ?? process.env;
  if (!isAgentChildProcess(env) || env[ALLOW_SECOND_WRITER_ENV] === "1") return;
  const others = listLiveDatabaseOwners(dbPath, deps).filter(owner => owner.pid !== process.pid);
  if (others.length === 0) return;
  const who = others.map(owner => `process ${owner.pid}`).join(", ");
  throw new DatabaseSecondWriterError(
    `Refusing to open ${dbPath} for writing: ${who} owns it (a running scan) and this process was started by that scan's agent. ` +
    "Concurrent writers can corrupt the database. Use a read-only command (findings list/show, skills, threads list) " +
    `or wait for the scan to finish. To override deliberately, set ${ALLOW_SECOND_WRITER_ENV}=1.`,
  );
}
