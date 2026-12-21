import { lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { readAutomaticLedger } from "@0/engine";
import { UsageError } from "./output.js";

const SAFE_WINDOW = /^[A-Za-z0-9._-]+$/;

/** One local writer per rule/window. No trace text, credentials or raw IDs are persisted. */
export async function withTraceLedger<T>(config: string, window: string, run: (state: ReturnType<typeof readAutomaticLedger>, save: () => void) => Promise<T>): Promise<T> {
  if (!SAFE_WINDOW.test(window) || window === "." || window === ".." || window.includes("..")) {
    throw new UsageError(`Invalid trace ledger window name: ${window}`);
  }
  const dir = join(dirname(resolve(config)), ".redteam", "automatic");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = resolve(join(dir, window + ".json"));
  if (!path.startsWith(resolve(dir) + sep)) {
    throw new UsageError(`Invalid trace ledger window name: ${window}`);
  }
  const lock = path + ".lock";
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch { throw new UsageError(`Cannot lock ${lock}. Check for another watcher before removing a stale lock.`); }
  try {
    let text: string | undefined;
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new UsageError(`Trace ledger path is not a regular file: ${path}`);
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const state = readAutomaticLedger(text);
    const save = () => {
      const tmp = path + "." + randomUUID();
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    };
    return await run(state, save);
  } finally { rmdirSync(lock); }
}
