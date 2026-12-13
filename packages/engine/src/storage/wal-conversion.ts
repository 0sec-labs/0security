// WAL-mode databases under the Node WASM engine.
//
// Bun builds (the standalone binary) before this fix switched 0.db to WAL on every writable open; a Bun writer still
// does with ZERO_DB_JOURNAL_MODE=wal, and otherwise switches it back (see database-concurrency-policy.ts). The Node
// WASM engine (the npm package, a source checkout's dist/0.js) has no WAL support: node-sqlite3-wasm fails such a file
// with a bare "unable to open database file". A user who ran the binary and then the npm build was locked out of the
// console with that message.
//
// A writable Node open converts the file back to the rollback journal with Node's built-in native SQLite
// (`node:sqlite`): `PRAGMA journal_mode=DELETE` checkpoints every committed WAL frame into the main file and rewrites
// the header, the conversion SQLite itself documents. Nothing is edited by hand. It runs only when:
//   - no other live process is registered as a database owner, and native SQLite's own locks grant exclusive access
//     (a Bun process with the file open makes the switch fail, and nothing changes);
//   - the `-wal` sidecar is absent, empty or starts with a valid WAL header. Anything else may be data SQLite would
//     discard as garbage, so it is left untouched.
// Read-only opens never convert. When conversion is not possible the open fails with an explanation instead.
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { listLiveDatabaseOwners, type DatabaseOwnershipDeps } from "./database-ownership.js";
import { diag } from "../diagnostics/channel.js";

const SQLITE_MAGIC = "SQLite format 3\0";
// WAL header magic, big- or little-endian checksum variant (https://sqlite.org/fileformat2.html#walformat).
const WAL_MAGICS = new Set([0x377f0682, 0x377f0683]);

function readHead(path: string, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, "r");
  try { return buffer.subarray(0, readSync(fd, buffer, 0, length, 0)); }
  finally { closeSync(fd); }
}

/** True when `path` is an SQLite file whose header selects WAL (file format bytes 18/19 = 2). */
export function isWalModeDatabase(path: string): boolean {
  if (!existsSync(path)) return false;
  const header = readHead(path, 20);
  if (header.length < 20 || header.subarray(0, 16).toString("ascii") !== SQLITE_MAGIC) return false;
  return header[18] === 2 || header[19] === 2;
}

/** `empty`: no sidecar or 0 bytes; `valid`: starts with a WAL header; `unknown`: anything else. */
export function walSidecarState(path: string): "empty" | "valid" | "unknown" {
  const wal = `${path}-wal`;
  let size: number;
  try { size = statSync(wal).size; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "empty" : "unknown"; }
  if (size === 0) return "empty";
  const head = readHead(wal, 4);
  return head.length === 4 && WAL_MAGICS.has(head.readUInt32BE(0)) ? "valid" : "unknown";
}

export function unsupportedWalMessage(path: string, reason?: string): string {
  return `Cannot open WAL-mode database at ${path} with the Node WASM SQLite engine` +
    (reason ? ` (${reason})` : "") + ". " +
    "The database and WAL/SHM files have been preserved. Stop all database users, " +
    "back up the database together with its sidecars, then use a native SQLite " +
    "connection to checkpoint the WAL and set PRAGMA journal_mode=DELETE. " +
    "Do not delete WAL/SHM files or rewrite the database header. Alternatively, use the Bun native SQLite runtime.";
}

interface NativeDatabase { exec(sql: string): void; prepare(sql: string): { get(): unknown }; close(): void }
type NativeSqlite = { DatabaseSync: new (path: string) => NativeDatabase };

/** Load `node:sqlite` without printing its ExperimentalWarning; null when this Node has none. */
function loadNativeSqlite(): NativeSqlite | null {
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== "function") return null;
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning.message;
    if (/SQLite is an experimental feature/i.test(text)) return;
    (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try { return (getBuiltin.call(process, "node:sqlite") as NativeSqlite | undefined) ?? null; }
  catch { return null; }
  finally { process.emitWarning = emitWarning; }
}

export interface WalConversionDeps extends DatabaseOwnershipDeps {
  /** Injectable for tests: the native module, or null to simulate a Node without `node:sqlite`. */
  nativeSqlite?: NativeSqlite | null;
}

/**
 * Make `path` openable by the Node WASM engine. No-op unless the header selects WAL. Read-only callers and
 * unsafe states get an explanatory error; a writable caller gets the native conversion described above.
 * Call only under Node (Bun opens WAL natively) and only for ordinary disk paths.
 */
export function prepareWalDatabaseForWasm(path: string, options: { readOnly: boolean }, deps: WalConversionDeps = {}): void {
  if (!isWalModeDatabase(path)) return;
  if (options.readOnly) throw new Error(unsupportedWalMessage(path));
  const sidecar = walSidecarState(path);
  if (sidecar === "unknown") throw new Error(unsupportedWalMessage(path, `${path}-wal is not a recognisable WAL file`));
  const others = listLiveDatabaseOwners(path, deps).filter(owner => owner.pid !== process.pid);
  if (others.length > 0) {
    throw new Error(unsupportedWalMessage(path, `another 0 process (pid ${others.map(owner => owner.pid).join(", ")}) is using it; stop it and retry`));
  }
  const native = deps.nativeSqlite === undefined ? loadNativeSqlite() : deps.nativeSqlite;
  if (!native) throw new Error(unsupportedWalMessage(path, "this Node has no built-in node:sqlite to convert it"));

  let mode: unknown;
  try {
    const db = new native.DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      mode = (db.prepare("PRAGMA journal_mode = DELETE").get() as { journal_mode?: unknown } | undefined)?.journal_mode;
    } finally { db.close(); }
  } catch (error) {
    throw new Error(unsupportedWalMessage(path, `converting it failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
  }
  if (String(mode).toLowerCase() !== "delete" || isWalModeDatabase(path)) {
    throw new Error(unsupportedWalMessage(path, "another process holds it open, so it could not be switched to the rollback journal"));
  }
  diag.warn(
    "db_wal_converted",
    `Converted ${path} from WAL to the rollback journal so the Node build of 0 can open it ` +
    "(an older Bun build of 0, or one run with ZERO_DB_JOURNAL_MODE=wal, had switched it to WAL). No data was changed.",
    { path, walSidecar: sidecar },
  );
}
