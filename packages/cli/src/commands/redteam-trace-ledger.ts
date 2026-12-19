import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { readAutomaticLedger } from "@0/engine";
import { UsageError } from "./output.js";

/** One local writer per rule/window. No trace text, credentials or raw IDs are persisted. */
export async function withTraceLedger<T>(config: string, window: string, run: (state: ReturnType<typeof readAutomaticLedger>, save: () => void) => Promise<T>): Promise<T> {
  const dir = join(dirname(resolve(config)), ".redteam", "automatic");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, window + ".json");
  const lock = path + ".lock";
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch { throw new UsageError(`Cannot lock ${lock}. Check for another watcher before removing a stale lock.`); }
  try {
    let text: string | undefined;
    try { text = readFileSync(path, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const state = readAutomaticLedger(text);
    const save = () => {
      const tmp = path + "." + randomUUID();
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    };
    return await run(state, save);
  } finally { rmdirSync(lock); }
}
