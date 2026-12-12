/**
 * Turn on the local debug log for one `0 redteam` or `0 eval` invocation.
 *
 * The log records the command line, the terminal output (stdout and stderr,
 * line by line), engine diagnostics, an unhandled error's stack and the exit
 * code. Every line is redacted before it is written (see the engine's
 * `debug-log`). The file stays under `~/.0/logs`; `0 logs` reads it and
 * `0 logs export` packs it for a bug report. Nothing is sent anywhere.
 */
import { openDebugLog, subscribeDiagnostics, type DebugLog, type DebugLogLevel } from "@0/engine";
import { VERSION } from "@0/engine/shared";

/** Top-level commands that keep a debug log. */
export const DEBUG_LOGGED_COMMANDS: ReadonlySet<string> = new Set(["redteam", "eval"]);

type Write = typeof process.stdout.write;

/** Splits written chunks into whole lines, so a secret is never cut in half before redaction. */
export function lineSplitter(emit: (line: string) => void): { push(chunk: unknown): void; flush(): void } {
  let pending = "";
  return {
    push(chunk) {
      pending += typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : "";
      // Bound a line that never ends (a progress bar redrawn with \r).
      if (pending.length > 64 * 1024) { emit(pending); pending = ""; return; }
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) emit(line);
    },
    flush() {
      if (pending.trim()) emit(pending);
      pending = "";
    },
  };
}

export interface InstalledDebugLog {
  readonly log: DebugLog;
  /** Record a failure (its stack included) before the process exits. */
  recordError(error: unknown): void;
  /** Restore the streams and close the file. Runs on process exit too. */
  uninstall(): void;
}

/** Open the log and tee the process output into it. Undefined when `top` is not logged or the log is off. */
export function installDebugLog(top: string | undefined, argv: readonly string[], options: { env?: NodeJS.ProcessEnv; dir?: string } = {}): InstalledDebugLog | undefined {
  if (!top || !DEBUG_LOGGED_COMMANDS.has(top)) return undefined;
  const log = openDebugLog({ command: top, env: options.env ?? process.env, ...(options.dir ? { dir: options.dir } : {}) });
  if (!log) return undefined;
  log.write("info", `0security ${VERSION} on ${process.platform}-${process.arch}, node ${process.version}`);
  log.write("info", `command: 0 ${argv.join(" ")}`);
  log.write("info", `cwd: ${process.cwd()}`);

  const tee = (stream: NodeJS.WriteStream, level: DebugLogLevel) => {
    const original = stream.write as Write;
    const lines = lineSplitter((line) => log.write(level, line));
    stream.write = function (this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]) {
      try { lines.push(chunk); } catch { /* the log never breaks output */ }
      return (original as (...args: unknown[]) => boolean).call(this, chunk, ...rest);
    } as Write;
    return () => { lines.flush(); stream.write = original; };
  };
  const restoreOut = tee(process.stdout, "info");
  const restoreErr = tee(process.stderr, "warn");
  const unsubscribe = subscribeDiagnostics({ emit: (event) => log.write(event.level, `[${event.code}] ${event.message}${Object.keys(event.fields).length ? ` ${JSON.stringify(event.fields)}` : ""}`) });

  let done = false;
  const uninstall = (): void => {
    if (done) return;
    done = true;
    restoreOut();
    restoreErr();
    unsubscribe();
    log.close();
  };
  const onExit = (code: number): void => {
    log.write("info", `exit code ${code}`);
    uninstall();
  };
  process.once("exit", onExit);
  return {
    log,
    recordError(error) {
      log.write("error", error instanceof Error ? (error.stack ?? error.message) : String(error));
    },
    uninstall() {
      process.off("exit", onExit);
      uninstall();
    },
  };
}
