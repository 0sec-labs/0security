// Concurrency policy for connections to one 0.db shared by several processes.
//
// A scan's model runs the `0` CLI from bash (`0 findings list`, `0 skills ...`), so one database is opened by the scan
// and by short-lived child processes at the same time. Three rules keep that safe:
//
// 1. Pragmas. Under Bun (bun:sqlite, native SQLite) every writer switches the file to WAL, waits for locks and uses
//    synchronous=NORMAL (durable across application crashes, the documented WAL pairing). The Node WASM engine's VFS has
//    no WAL, so it keeps the rollback journal and its `.lock` directory; it only gets the wait.
// 2. Role. A process the scan spawned for the model announces itself with ZERO_DB_ROLE=agent-child. It may read
//    (readOnly: true) but a writable open is refused while another live process owns the database. Chosen over routing
//    writes through the owner because the owner has no IPC channel for it; the refusal names the read-only alternative.
// 3. Integrity. `checkDatabaseIntegrity` is a cheap PRAGMA quick_check a scan runs at its end and records, never fatal.
import {
  AGENT_CHILD_ROLE, ALLOW_SECOND_WRITER_ENV, DB_ROLE_ENV, DatabaseSecondWriterError, assertAgentChildMayWrite, isAgentChildProcess, type DatabaseOwnershipDeps,
} from "./database-ownership.js";
export { AGENT_CHILD_ROLE, ALLOW_SECOND_WRITER_ENV, DB_ROLE_ENV, DatabaseSecondWriterError, assertAgentChildMayWrite, isAgentChildProcess };
export { isDatabaseCorruptionText } from "../shared/database-errors.js";
import { isBunRuntime, type ShimmedDatabase } from "./wasm-shim.js";

/** `delete` keeps the rollback journal under Bun (use it when another SQLite build must share the file). */
export const JOURNAL_MODE_ENV = "ZERO_DB_JOURNAL_MODE";

export const BUSY_TIMEOUT_MS = 15_000;

/** Environment for a child process the agent starts (bash tool, `0` invoked by the model). */
export function agentChildEnv(env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  return { ...env, [DB_ROLE_ENV]: AGENT_CHILD_ROLE };
}

export interface AppliedPragmas { journalMode: string | undefined; synchronous: string }

/** Apply wait, journal mode and durability for a connection. Never throws on the journal-mode switch. */
export function applyConcurrencyPragmas(
  sqlite: ShimmedDatabase,
  options: { readOnly?: boolean; env?: Record<string, string | undefined>; bun?: boolean } = {},
): AppliedPragmas {
  const env = options.env ?? process.env;
  const bun = options.bun ?? isBunRuntime();
  sqlite.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  let journalMode: string | undefined;
  let synchronous = "FULL";
  if (bun && !options.readOnly && env[JOURNAL_MODE_ENV]?.trim().toLowerCase() !== "delete") {
    try {
      const mode = sqlite.pragma("journal_mode = WAL", { simple: true });
      journalMode = typeof mode === "string" ? mode.toLowerCase() : undefined;
    } catch { /* another process holds the file; the current mode stays */ }
    if (journalMode === "wal") { sqlite.pragma("synchronous = NORMAL"); synchronous = "NORMAL"; sqlite.writeLockedTransactions = true; }
  }
  return { journalMode, synchronous };
}

export interface DatabaseIntegrity {
  ok: boolean;
  check: "quick_check";
  /** First problem SQLite reported, or why the check could not run. */
  message?: string;
}

/** Cheap PRAGMA quick_check(1) on an open connection. Never throws: a failing check is reported, not raised. */
export function checkDatabaseIntegrity(sqlite: ShimmedDatabase): DatabaseIntegrity {
  try {
    const rows = sqlite.prepare("PRAGMA quick_check(1)").all() as Array<Record<string, unknown>>;
    const first = rows[0] ? Object.values(rows[0])[0] : "ok";
    if (typeof first === "string" && first.toLowerCase() !== "ok") return { ok: false, check: "quick_check", message: first.slice(0, 300) };
    return { ok: true, check: "quick_check" };
  } catch (error) {
    return { ok: false, check: "quick_check", message: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }
}
