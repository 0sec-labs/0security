/**
 * SQLite engine → better-sqlite3 API shim.
 *
 * Exposes `createShimmedDatabase(path)` and `createDrizzleFromShim(...)`,
 * both of which return objects that present the better-sqlite3 surface area
 * expected by drizzle-orm's `BetterSQLiteSession`. This lets 0 use a
 * pure-WASM SQLite implementation (no native bindings, no NODE_MODULE_VERSION
 * drift) while keeping the existing drizzle query-builder code unchanged.
 *
 * Background: better-sqlite3 ships native `.node` files per Node ABI and
 * occasionally the `prebuild-install` dependency chain picks the wrong one,
 * producing the infamous `NODE_MODULE_VERSION X requires NODE_MODULE_VERSION Y`
 * crash. WASM sidesteps this entirely — one binary runs on every Node version,
 * Bun, Deno, Electron, whatever.
 *
 * Bun runtime branch (v0.10.1+): when running under Bun (e.g. inside the
 * `bun build --compile` single-file binary), we route to the built-in
 * `bun:sqlite` engine instead of `node-sqlite3-wasm`. node-sqlite3-wasm
 * resolves its `.wasm` sidecar via `__dirname`, which after `--compile`
 * points at the build host's filesystem — so the binary crashes on startup
 * with `ENOENT … node-sqlite3-wasm.wasm` on any other machine. bun:sqlite
 * is statically linked into the Bun runtime itself, so it has no external
 * asset to resolve. The public shim surface (StatementShim / ShimmedDatabase
 * / createDrizzleFromShim) is unchanged.
 */

// We DO NOT statically import either engine at the top level:
//
//   - `node-sqlite3-wasm` runs `fs.readFileSync(__dirname + "/...wasm")` at
//     module-load time. Inside a `bun build --compile` binary, `__dirname`
//     resolves to the build host's filesystem (baked into the binary), so a
//     top-level import crashes with `ENOENT … node-sqlite3-wasm.wasm` on
//     ANY other machine — even though the Bun branch never actually calls
//     into it. The crash happens during module evaluation, before
//     `isBunRuntime()` can ever fire. Hence: lazy require inside
//     `createWasmEngine`, which only executes on the Node path.
//
//   - `bun:sqlite` only resolves under the Bun runtime, so a static import
//     would fail under Node. Loaded lazily inside `createBunEngine`.
//
// We import BetterSQLiteSession from the deep `/session` subpath to avoid
// pulling in `drizzle-orm/better-sqlite3/driver.js`, which `import`s
// `better-sqlite3` at module load and would defeat the whole point.
import { BetterSQLiteSession } from "drizzle-orm/better-sqlite3/session";
import { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core/db";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core/dialect";
import {
  createTableRelationsHelpers,
  extractTablesRelationalConfig,
  type RelationalSchemaConfig,
  type TablesRelationalConfig,
} from "drizzle-orm/relations";
import { createRequire } from "node:module";
import { closeSync, openSync, realpathSync } from "node:fs";
import { clearLockHolder, noteLockHolder, registerLocalConnection, registerLockReader, recoverStaleDatabaseLock, withStaleLockRecovery } from "./stale-lock.js";
import { assertAgentChildMayWrite, registerDatabaseOwnerBestEffort } from "./database-ownership.js";
import { prepareWalDatabaseForWasm } from "./wal-conversion.js";

/**
 * Detect the Bun runtime. We check both the global `Bun` object and
 * `process.versions.bun` because either may be unavailable in test setups
 * that mock one but not the other. Exported for tests so they can stub
 * the detection result.
 */
export function isBunRuntime(): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = globalThis as any;
  if (typeof g.Bun !== "undefined") return true;
  const versions = (typeof process !== "undefined" && process.versions) as
    | (NodeJS.ProcessVersions & { bun?: string })
    | undefined;
  return !!(versions && versions.bun);
}

type BindValue = number | bigint | string | Uint8Array | null | boolean;

interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

/**
 * Normalize the varargs drizzle-orm (and better-sqlite3 users) pass to
 * `stmt.run(...args)` into the single-argument form node-sqlite3-wasm expects.
 *
 * Rules:
 *  - zero args           → undefined (no binding)
 *  - N positional args   → array of args
 *  - single object arg   → assume named binding; prepend `@` to each key so
 *                          node-sqlite3-wasm matches the existing `@name`
 *                          placeholders used in our raw-SQL sites
 */
function normalizeBindArgs(args: unknown[]): unknown {
  if (args.length === 0) return undefined;
  if (args.length === 1) {
    const a = args[0];
    if (
      a !== null &&
      typeof a === "object" &&
      !Array.isArray(a) &&
      !(a instanceof Uint8Array)
    ) {
      // Named binding: keys like { id, scope } → { "@id": ..., "@scope": ... }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(a as Record<string, unknown>)) {
        // If the caller already included a sigil, respect it; otherwise add @.
        out[/^[:@$]/.test(k) ? k : `@${k}`] = v;
      }
      return out;
    }
    // Single positional value (string/number/etc) — wrap in array so the
    // wasm driver treats it as positional rather than named.
    return [a as BindValue];
  }
  return args as BindValue[];
}

/**
 * Engine-agnostic statement adapter. Both `node-sqlite3-wasm`'s Statement
 * and `bun:sqlite`'s Statement satisfy this interface (with thin wrappers
 * for `run`'s return shape and `null` → `undefined` normalisation).
 */
interface RawStatement {
  run(bind: unknown): RunResult;
  get(bind: unknown): Record<string, unknown> | undefined;
  all(bind: unknown): Array<Record<string, unknown>>;
  /** Same rows as `all`, but as ordered value arrays. Used by drizzle's `raw()`. */
  values(bind: unknown): unknown[][];
}

/**
 * Engine-agnostic database adapter.
 */
interface RawDatabase {
  prepare(sql: string): RawStatement;
  exec(sql: string): void;
  close(): void;
  readonly inTransaction: boolean;
  readonly isOpen: boolean;
}

class StatementShim {
  private readonly stmt: RawStatement;
  private readonly rawMode: boolean;

  constructor(stmt: RawStatement, rawMode = false) {
    this.stmt = stmt;
    this.rawMode = rawMode;
  }

  run(...args: unknown[]): RunResult {
    const bind = normalizeBindArgs(args);
    return this.stmt.run(bind);
  }

  get(...args: unknown[]): unknown {
    const bind = normalizeBindArgs(args);
    if (this.rawMode) {
      // drizzle's `raw().get()` expects row values as an ordered array.
      const rows = this.stmt.values(bind);
      return rows[0];
    }
    const row = this.stmt.get(bind);
    if (row == null) return undefined;
    return row;
  }

  all(...args: unknown[]): unknown[] {
    const bind = normalizeBindArgs(args);
    if (this.rawMode) return this.stmt.values(bind);
    return this.stmt.all(bind);
  }

  /** better-sqlite3 compat: return a statement that yields rows as arrays. */
  raw(): StatementShim {
    return new StatementShim(this.stmt, true);
  }

  // Stubs for methods drizzle never calls but better-sqlite3 exposes.
  // Keeps TypeScript structural typing happy if something reaches for them.
  pluck(): this {
    return this;
  }
  expand(): this {
    return this;
  }
  bind(): this {
    return this;
  }
}

/**
 * better-sqlite3 Database look-alike. Wraps an engine-agnostic `RawDatabase`
 * (either node-sqlite3-wasm or bun:sqlite) and exposes the subset of the
 * better-sqlite3 API that 0's database.ts and drizzle's
 * `BetterSQLiteSession` actually call.
 */
export class ShimmedDatabase {
  private readonly engine: RawDatabase;
  private releaseOwner: (() => void) | undefined;

  constructor(engine: RawDatabase, releaseOwner?: () => void) {
    this.engine = engine;
    this.releaseOwner = releaseOwner;
  }

  prepare(sql: string): StatementShim {
    return new StatementShim(this.engine.prepare(sql));
  }

  exec(sql: string): this {
    this.engine.exec(sql);
    return this;
  }

  /** Return PRAGMA rows, or the first row's first value in simple mode.
   * Setting errors propagate so callers cannot assume a safety setting applied
   * after SQLite rejected it. SQLite itself ignores unknown PRAGMA names.
   */
  pragma(query: string, opts?: { simple?: boolean }): unknown {
    const rows = this.prepare(`PRAGMA ${query}`).all() as Array<Record<string, unknown>>;
    return opts?.simple ? (rows[0] ? Object.values(rows[0])[0] : undefined) : rows;
  }

  /**
   * Set for a writable Bun connection in either journal mode: a plain or deferred transaction that reads and then
   * writes can fail at once with SQLITE_BUSY when another process committed in between (WAL) or holds the write lock
   * (rollback journal), where the busy timeout cannot help, so those begin as IMMEDIATE.
   * Explicit `.immediate` / `.exclusive` and read-only connections are unchanged.
   */
  writeLockedTransactions = false;

  /** Synchronous transactions with SQLite's actual lock-acquisition modes. */
  transaction<Args extends unknown[], R>(fn: (...args: Args) => R) {
    const engine = this.engine;
    const wrap = (requested: string) => (...args: Args): R => {
      const begin = this.writeLockedTransactions && (requested === "BEGIN" || requested === "BEGIN DEFERRED") ? "BEGIN IMMEDIATE" : requested;
      // BEGIN stays outside the rollback handler: if it fails, this wrapper
      // does not own a transaction and must not roll back another caller's.
      engine.exec(begin);
      try {
        const result = fn(...args);
        engine.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          engine.exec("ROLLBACK");
        } catch {
          // If the rollback itself fails, surface the original error.
        }
        throw err;
      }
    };
    const runInTx = wrap("BEGIN");
    return Object.assign(runInTx, {
      default: runInTx,
      deferred: wrap("BEGIN DEFERRED"),
      immediate: wrap("BEGIN IMMEDIATE"),
      exclusive: wrap("BEGIN EXCLUSIVE"),
    });
  }

  close(): void {
    try { this.engine.close(); }
    finally {
      const release = this.releaseOwner;
      this.releaseOwner = undefined;
      release?.();
    }
  }

  get inTransaction(): boolean {
    return this.engine.inTransaction;
  }

  get open(): boolean {
    return this.engine.isOpen;
  }
}

export const WINDOWS_LOCK_RETRY_MS = 5_000;

/**
 * node-sqlite3-wasm's VFS locks with `mkdir <db>.lock` and unlocks with rmdir. On Windows a directory another process
 * just removed stays "delete pending" while any handle to it is open, and mkdir then fails with EPERM instead of EEXIST;
 * the VFS reports that as "disk I/O error" (SQLITE_IOERR_LOCK) instead of busy, so the busy timeout never waits for it.
 * Taking the first lock happens before anything is read or written, and a failed one-statement autocommit write was
 * rolled back, so an I/O error raised outside a transaction is retried like busy for a short time. Inside a transaction
 * the lock is already held and an I/O error is real, so it is thrown at once. Other platforms are unchanged.
 */
export function retryWindowsLockIoError<T>(
  inTransaction: () => boolean,
  operation: () => T,
  deps: { platform?: NodeJS.Platform; now?: () => number; sleep?: (ms: number) => void; budgetMs?: number } = {},
): T {
  if ((deps.platform ?? process.platform) !== "win32" || inTransaction()) return operation();
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); });
  const deadline = now() + (deps.budgetMs ?? WINDOWS_LOCK_RETRY_MS);
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (error) {
      if (!/disk I\/O error/i.test(error instanceof Error ? error.message : String(error)) || inTransaction() || now() >= deadline) throw error;
      sleep(Math.min(5 + attempt * 5, 50));
    }
  }
}

/** True for SQL text that holds at most one statement (a trailing semicolon is allowed). */
function isSingleStatement(sql: string): boolean {
  return !/;\s*\S/.test(sql.replace(/'(?:[^']|'')*'/g, "''"));
}

/**
 * node-sqlite3-wasm engine adapter. Pure pass-through — node-sqlite3-wasm's
 * Statement already returns the row shapes RawStatement requires.
 *
 * The `require()` is lazy on purpose: node-sqlite3-wasm's module-level code
 * does `fs.readFileSync(__dirname + "/node-sqlite3-wasm.wasm")`. In a
 * `bun build --compile` binary, `__dirname` is the build host's path, so
 * loading the module on any other machine throws ENOENT. Keeping the
 * require inside this function means the WASM-loading side effect only
 * fires on the Node path, which the Bun-compiled binary never enters.
 */
function createWasmEngine(path: string, readOnly = false): RawDatabase {
  const sqliteWasm = createRequire(import.meta.url)(
    "node-sqlite3-wasm",
  ) as typeof import("node-sqlite3-wasm");
  const { Database: WasmDatabaseCtor } = sqliteWasm;
  type WasmDatabase = InstanceType<typeof sqliteWasm.Database>;
  type WasmStatement = InstanceType<typeof sqliteWasm.Statement>;
  // The VFS serializes processes with a `<file>.lock` directory next to the database file it was
  // given. A symlinked database file would put that lock beside the link, and a second process
  // that reaches the same file by its real name would lock somewhere else and write alongside.
  // Opening the resolved file makes every route to one file share one lock.
  let canonical = path;
  if (path !== ":memory:" && path !== "") { try { canonical = realpathSync(path); } catch { /* missing file: nothing to resolve */ } }
  // A killed process may have left the VFS lock behind; clear it when provably stale, before and when a statement hits it.
  const onDisk = canonical !== ":memory:" && canonical !== "" && !canonical.startsWith("file:");
  if (onDisk) { try { recoverStaleDatabaseLock(canonical); } catch { /* recovery is best effort */ } }
  const guard = <T>(operation: () => T, retryLockIoError = true): T => {
    if (!onDisk) return operation();
    if (!readOnly) noteLockHolder(canonical);
    return withStaleLockRecovery(canonical, retryLockIoError ? () => retryWindowsLockIoError(() => wasm.inTransaction, operation) : operation);
  };
  // Read-only connections take the same lock, so they register too and stale-lock recovery leaves their lock alone.
  const releaseReader = onDisk && readOnly ? registerLockReader(canonical) : () => {};
  let wasm: WasmDatabase;
  try { wasm = new WasmDatabaseCtor(canonical, readOnly ? { readOnly: true } : {}); }
  catch (error) { releaseReader(); throw error; }
  // node-sqlite3-wasm's get() stops at SQLITE_ROW without resetting the
  // cursor. Its close_v2() also defers closing while statements survive.
  // Finish every execution, then reprepare transparently on reuse so read
  // locks never outlive synchronous shim calls (including failed calls).
  const unregister = onDisk ? registerLocalConnection(canonical, () => wasm.isOpen && wasm.inTransaction) : () => {};
  const prepared = new Set<WasmStatement>();
  const wrapStatement = (sql: string): RawStatement => {
    let initial: WasmStatement | undefined = guard(() => wasm.prepare(sql));
    prepared.add(initial);
    const execute = <T>(operation: (statement: WasmStatement) => T): T => {
      if (!wasm.isOpen) throw new Error("Database already closed");
      let statement = initial ?? guard(() => wasm.prepare(sql));
      initial = undefined;
      prepared.add(statement);
      let succeeded = false;
      let attempts = 0;
      try {
        const result = guard(() => {
          // After a stale lock was cleared the failed statement cannot be reset, so the retry runs a fresh one.
          if (attempts++ > 0) {
            prepared.delete(statement);
            try { statement.finalize(); } catch { /* the failed statement is discarded */ }
            statement = wasm.prepare(sql);
            prepared.add(statement);
          }
          return operation(statement);
        });
        succeeded = true;
        return result;
      } finally {
        prepared.delete(statement);
        try { statement.finalize(); }
        catch (error) { if (succeeded) throw error; }
      }
    };
    return {
      run: bind => execute(statement => statement.run(bind as any) as unknown as RunResult),
      get: bind => execute(statement => {
        const row = statement.get(bind as any);
        return row == null ? undefined : (row as Record<string, unknown>);
      }),
      all: bind => execute(statement => statement.all(bind as any) as Array<Record<string, unknown>>),
      values: bind => execute(statement => {
        const rows = statement.all(bind as any) as Array<Record<string, unknown>>;
        return rows.map(row => Object.values(row));
      }),
    };
  };
  return {
    prepare: sql => wrapStatement(sql),
    exec: (sql) => {
      // A retry re-runs the whole text, so only one statement is retried: earlier statements of a script may have committed.
      guard(() => wasm.exec(sql), isSingleStatement(sql));
    },
    close: () => {
      for (const statement of prepared) statement.finalize();
      prepared.clear();
      unregister();
      try { wasm.close(); } finally {
        if (onDisk && !readOnly) clearLockHolder(canonical);
        releaseReader();
      }
    },
    get inTransaction() {
      return wasm.inTransaction;
    },
    get isOpen() {
      return wasm.isOpen;
    },
  };
}

/**
 * bun:sqlite engine adapter. bun:sqlite is a built-in module statically
 * linked into the Bun runtime, so it has no external `.wasm` sidecar to
 * resolve at runtime — which is exactly what makes `bun build --compile`
 * binaries portable across machines.
 *
 * API alignment with better-sqlite3:
 *   - `new Database(path)`: same.
 *   - `db.exec(sql)`: same.
 *   - `db.prepare(sql)` returns a Statement with `.run/.get/.all/.values`.
 *   - `Statement.run(args)` returns `{ changes, lastInsertRowid }`.
 *   - `Statement.get(args)` returns `null` (not `undefined`) when no row
 *     matches — we normalize to `undefined` to match the WASM branch.
 *   - Named bindings accept both `@name` and bare `name` keys.
 *   - `db.inTransaction`, `db.close()`: same.
 *
 * We use `createRequire` on the special `bun:sqlite` URL so that bundlers
 * which can't statically resolve `bun:` builtins still let the binary
 * import it at runtime. Marked external in scripts/bundle-cli.mjs to keep
 * esbuild from rewriting it.
 */
function createBunEngine(path: string, readOnly = false): RawDatabase {
  // Lazy require — bun:sqlite only exists under the Bun runtime, so any
  // top-level import would crash a Node load.
  const requireFromHere = createRequire(import.meta.url);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { Database: BunDatabase } = requireFromHere("bun:sqlite") as {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Database: any;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db: any = readOnly ? new BunDatabase(path, { readonly: true }) : new BunDatabase(path);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wrapStatement = (stmt: any): RawStatement => ({
    run: (bind) => {
      const r = bind === undefined ? stmt.run() : stmt.run(bind);
      return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
    },
    get: (bind) => {
      const row = bind === undefined ? stmt.get() : stmt.get(bind);
      return row == null ? undefined : (row as Record<string, unknown>);
    },
    all: (bind) =>
      (bind === undefined ? stmt.all() : stmt.all(bind)) as Array<
        Record<string, unknown>
      >,
    values: (bind) =>
      (bind === undefined ? stmt.values() : stmt.values(bind)) as unknown[][],
  });
  return {
    prepare: (sql) => wrapStatement(db.prepare(sql)),
    exec: (sql) => {
      db.exec(sql);
    },
    close: () => db.close(),
    get inTransaction() {
      return Boolean(db.inTransaction);
    },
    get isOpen() {
      // bun:sqlite doesn't expose an `isOpen` flag; treat the handle as
      // open for the lifetime of the wrapper. Callers only use this for
      // diagnostics.
      return true;
    },
  };
}

export function createShimmedDatabase(path: string, options: { readOnly?: boolean } = {}): ShimmedDatabase {
  const readOnly = options.readOnly === true;
  // Ordinary disk files only; SQLite special names and URI options keep their engine-defined semantics.
  const disk = Boolean(path) && path !== ":memory:" && !path.startsWith("file:");
  // Writable disk opens register a session file (before anything is created) so repair/reset
  // can prove nobody has the file open.
  // The agent-child rule applies to every store that opens the file (the coverage ledger, learning, sentinels...), not
  // only osecDB: a model-started `0 scan` that wrote through the ledger and was killed mid-transaction left the VFS
  // `.lock` directory behind, and every later write of the real scan failed with "database is locked".
  if (disk && !readOnly) assertAgentChildMayWrite(path);
  const release = disk && !readOnly ? registerDatabaseOwnerBestEffort(path) : undefined;
  try {
    // Reserve ordinary disk files privately before either engine can create them
    // with its own defaults. Exclusive creation leaves existing/read-only files
    // untouched and avoids a window with broader permissions.
    if (disk && !readOnly) {
      try { closeSync(openSync(path, "wx", 0o600)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const bun = isBunRuntime();
    // An older Bun build of 0 (or ZERO_DB_JOURNAL_MODE=wal) leaves the file in WAL mode, which the WASM engine cannot
    // open: convert it or explain why not.
    if (disk && !bun) prepareWalDatabaseForWasm(path, { readOnly });
    const engine = bun ? createBunEngine(path, readOnly) : createWasmEngine(path, readOnly);
    return new ShimmedDatabase(engine, release);
  } catch (error) {
    release?.();
    throw error;
  }
}

/**
 * Build a drizzle BaseSQLiteDatabase bound to our shimmed client. Mirrors
 * what `drizzle-orm/better-sqlite3/driver.js::construct()` does, minus the
 * top-of-file `import Client from "better-sqlite3"` that would load the
 * native binding.
 */
export function createDrizzleFromShim<
  TSchema extends Record<string, unknown>,
>(
  client: ShimmedDatabase,
  config: { schema?: TSchema } = {},
): BaseSQLiteDatabase<"sync", RunResult, TSchema> {
  const dialect = new SQLiteSyncDialect({});
  let schema: RelationalSchemaConfig<TablesRelationalConfig> | undefined;
  if (config.schema) {
    const tablesConfig = extractTablesRelationalConfig(
      config.schema,
      createTableRelationsHelpers,
    );
    schema = {
      fullSchema: config.schema,
      schema: tablesConfig.tables,
      tableNamesMap: tablesConfig.tableNamesMap,
    };
  }
  // `client` is structurally compatible with better-sqlite3's Database for
  // the methods BetterSQLiteSession actually calls (prepare, transaction).
  const session = new BetterSQLiteSession(
    client as any,
    dialect,
    schema as any,
    {},
  );
  const db = new BaseSQLiteDatabase("sync", dialect, session, schema as any);
  (db as any).$client = client;
  return db as BaseSQLiteDatabase<"sync", RunResult, TSchema>;
}
