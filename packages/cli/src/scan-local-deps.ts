/**
 * Local dependencies of `0 scan` that touch the machine (the headless console child and the findings databases).
 * Kept apart from scan.ts so the command file stays within its size cap.
 */
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listOsecRunDatabasePaths, osecDB, resolveOsecDbPath } from "@0/engine/storage";
import { ensureChildCleanup, spawnOwned, stopTree } from "./child-lifecycle.js";

/**
 * The arguments that run this same program as a headless console for one scan. `--port 0` takes any free port, so another
 * console on the default port (a second user, another job on a shared runner, one started from a different home) cannot make
 * this one exit with "already running" and leave the scan without a console.
 */
export function headlessConsoleArgs(entry: string | undefined, dbPath?: string): string[] {
  // npm and npx start the CLI through a link without an extension (node_modules/.bin/0security -> 0security/bin/0.js), so
  // follow links before deciding whether node runs a script.
  let script = entry;
  try { if (script) script = realpathSync(script); } catch { /* not on disk: a compiled binary's virtual path */ }
  return [...(script && /\.[cm]?js$/.test(script) ? [script] : []), "--headless", "--port", "0", ...(dbPath ? ["--db-path", dbPath] : [])];
}

/** One finding's declared-scope label, as stored. */
export interface ScopeLabelRow { id: string; scope: "in-scope" | "out-of-scope"; reason: string; source: string }

/** Write the labels into the findings databases that hold those findings (the one named, else the shared one and the per-run ones). A database that does not hold a finding is left alone. */
export function saveScopeLabels(labels: ScopeLabelRow[], dbPath?: string): void {
  if (!labels.length) return;
  const paths = dbPath ? [dbPath] : [...new Set([resolveOsecDbPath(), ...listOsecRunDatabasePaths()])].slice(0, 200);
  for (const path of paths) {
    if (!existsSync(path)) continue;
    let db: osecDB | undefined;
    try {
      db = new osecDB(path);
      for (const label of labels) if (db.getFinding(label.id)) db.setFindingScope(label.id, { scope: label.scope, reason: label.reason, source: label.source });
    } catch { /* a database that cannot be opened keeps no label; the report still carries it */ }
    finally { db?.close(); }
  }
}

export function saveBusinessContextLabels(labels: Array<{ id: string; context: Parameters<osecDB["setFindingBusinessContext"]>[1] }>, dbPath?: string): void {
  const paths = dbPath ? [dbPath] : [...new Set([resolveOsecDbPath(), ...listOsecRunDatabasePaths()])].slice(0, 200);
  for (const path of paths) {
    if (!existsSync(path)) continue;
    let db: osecDB | undefined;
    try { db = new osecDB(path); for (const { id, context } of labels) if (db.getFinding(id)) db.setFindingBusinessContext(id, context); }
    finally { db?.close(); }
  }
}

export async function startHeadlessConsole(dbPath?: string): Promise<(() => void) & { failure?: () => string | undefined }> {
  // Run the same program again as `--headless`: the script when node runs a .js file, else the compiled binary itself.
  // Its output goes to a file, so when it dies the scan can say why instead of waiting for a console that is not coming.
  const dir = mkdtempSync(join(tmpdir(), "0-console-"));
  const logPath = join(dir, "console.log");
  const log = openSync(logPath, "a");
  // The scan owns this console and the workers below it: own process group, stopped on a signal or when the scan exits.
  ensureChildCleanup();
  const child = spawnOwned(process.execPath, headlessConsoleArgs(process.argv[1], dbPath), { stdio: ["ignore", log, log] });
  let failure: string | undefined;
  const tail = () => { try { return readFileSync(logPath, "utf8").trim().split("\n").slice(-6).join(" | ").slice(0, 600); } catch { return ""; } };
  child.on("error", error => { failure = `it could not be started (${error.message})`; });
  child.on("exit", (code, signal) => { failure = `it exited with ${signal ?? `code ${code}`}${tail() ? `: ${tail()}` : ""}`; });
  const stop = () => {
    stopTree(child);
    try { closeSync(log); } catch { /* already closed */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
  };
  return Object.assign(stop, { failure: () => failure });
}
