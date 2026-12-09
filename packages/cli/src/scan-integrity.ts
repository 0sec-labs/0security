import { existsSync } from "node:fs";
import { osecDB, resolveOsecDbPath } from "@0/engine/storage";
import type { ScanOutcome } from "./scan-report.js";

/**
 * The scan's database after the run: a cheap PRAGMA quick_check on a fresh read-only connection, recorded in report.json
 * as `databaseIntegrity`. Never fatal and never writes: a scan that used no database (pre-pass only, skipped) or whose
 * file cannot be opened records nothing for the first and a failed check for the second.
 */
export function withDatabaseIntegrity(outcome: ScanOutcome, dbPath?: string): ScanOutcome {
  if (outcome.threadId === "none" || outcome.databaseIntegrity) return outcome;
  const path = resolveOsecDbPath(dbPath);
  if (path === ":memory:" || !existsSync(path)) return outcome;
  let db: osecDB | undefined;
  try { db = new osecDB(path, { readOnly: true }); return { ...outcome, databaseIntegrity: db.checkIntegrity() }; }
  catch (error) { return { ...outcome, databaseIntegrity: { ok: false, check: "quick_check", message: (error instanceof Error ? error.message : String(error)).slice(0, 300) } }; }
  finally { try { db?.close(); } catch { /* the check already has its answer */ } }
}
