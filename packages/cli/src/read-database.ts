import { existsSync } from "node:fs";
import { isAgentChildProcess, osecDB, resolveOsecDbPath } from "@0/engine/storage";

/**
 * Opens a database for a command that only reads. A `0` the scan's own model runs from bash (ZERO_DB_ROLE=agent-child)
 * gets a read-only connection, so it never becomes a second writer next to the scan that owns the file; everyone else
 * keeps the ordinary open, which also brings an older schema up to date. A database that does not exist yet is created
 * by the ordinary open, as before.
 */
export function openReadDatabase(path?: string): osecDB {
  const resolved = resolveOsecDbPath(path);
  return new osecDB(path, resolved !== ":memory:" && isAgentChildProcess() && existsSync(resolved) ? { readOnly: true } : {});
}
