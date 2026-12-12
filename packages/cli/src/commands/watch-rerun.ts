/**
 * `--watch` for `redteam evals` and `eval run`: run once, then re-run whenever the config or a file it names changes, until Ctrl-C.
 * Watching uses node's fs.watch on the parent folders (editors often replace a file instead of writing it, which ends a watch on the file
 * itself), filtered to the file names that matter. Changes are debounced, and a change during a run queues exactly one more run.
 * A run that fails with a usage error (for example a config being edited) is reported and watching goes on. Nothing here makes a request.
 */
import { watch as fsWatch } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { ProcessHooks } from "./redteam-run.js";

export const WATCH_DEBOUNCE_MS = 300;
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

export interface WatchDeps {
  err(text: string): void;
  proc: Pick<ProcessHooks, "on" | "off">;
  /** Watches one folder and calls back with the changed file name (or null when the platform does not say). */
  watchDir(dir: string, onChange: (file: string | null) => void): { close(): void };
  /** Clears the terminal before a re-run; a no-op when stderr is not a terminal. */
  clear(): void;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  now(): Date;
}

export const defaultWatchDeps: WatchDeps = {
  err: text => process.stderr.write(text),
  proc: { on: (signal, handler) => process.on(signal, handler), off: (signal, handler) => process.off(signal, handler) },
  watchDir: (dir, onChange) => {
    const watcher = fsWatch(dir, { persistent: true }, (_event, file) => onChange(file === null ? null : String(file)));
    watcher.on("error", () => undefined);
    return watcher;
  },
  clear: () => { if (process.stderr.isTTY) process.stderr.write("\x1b[2J\x1b[3J\x1b[H"); },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => new Date(),
};

export interface WatchOptions {
  /** The files to watch, read again after every run so a newly named dataset or script is picked up. Must not throw: return at least the config. */
  files(): string[];
  /** One run; returns its exit code. A thrown error is printed and watching continues. */
  run(): Promise<number>;
  debounceMs?: number;
}

/** Runs, then watches until SIGINT or SIGTERM. Resolves 0 once stopped between runs (a run in progress handles the signal itself). */
export function watchAndRerun(options: WatchOptions, deps: WatchDeps = defaultWatchDeps): Promise<number> {
  const debounceMs = options.debounceMs ?? WATCH_DEBOUNCE_MS;
  let watchers: { close(): void }[] = [];
  let timer: unknown; let running = false; let pending = false; let stopped = false; let runs = 0;
  let finish: (code: number) => void = () => undefined;
  const done = new Promise<number>(resolveDone => { finish = resolveDone; });

  const closeWatchers = () => { for (const w of watchers) { try { w.close(); } catch { /* already closed */ } } watchers = []; };
  const listFiles = (): string[] => [...new Set(options.files().map(file => resolve(file)))];
  const arm = (files: string[]) => {
    closeWatchers();
    const byDir = new Map<string, Set<string>>();
    for (const file of files) { const names = byDir.get(dirname(file)) ?? new Set<string>(); names.add(basename(file)); byDir.set(dirname(file), names); }
    for (const [dir, names] of byDir) {
      try { watchers.push(deps.watchDir(dir, file => { if (file === null || names.has(basename(file))) schedule(); })); }
      catch (error) { deps.err(`warning: cannot watch ${stripControl(dir)}: ${stripControl(error instanceof Error ? error.message : String(error))}\n`); }
    }
  };
  const schedule = () => {
    if (stopped) return;
    if (timer !== undefined) deps.clearTimer(timer);
    timer = deps.setTimer(() => { timer = undefined; if (running) pending = true; else void cycle(); }, debounceMs);
  };
  const cycle = async (): Promise<void> => {
    running = true; runs += 1;
    if (runs > 1) { deps.clear(); deps.err(`Change detected; re-running (run ${runs}).\n`); }
    let summary: string;
    try { const code = await options.run(); summary = `exit ${code}${code === 0 ? " (pass)" : code === 1 ? " (fail)" : " (inconclusive)"}`; }
    catch (error) { const message = stripControl(error instanceof Error ? error.message : String(error)); deps.err(`error: ${message}\n`); summary = "error"; }
    running = false;
    if (stopped) return;
    const files = listFiles();
    arm(files);
    deps.err(`\n[watch] run ${runs} finished at ${deps.now().toLocaleTimeString()} with ${summary}. Watching ${files.length} file${files.length === 1 ? "" : "s"} for changes; press Ctrl-C to stop.\n`);
    if (pending) { pending = false; schedule(); }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) deps.clearTimer(timer);
    closeWatchers();
    deps.proc.off("SIGINT", stop); deps.proc.off("SIGTERM", stop);
    deps.err("[watch] stopped.\n");
    finish(0);
  };
  deps.proc.on("SIGINT", stop); deps.proc.on("SIGTERM", stop);
  void cycle();
  return done;
}
