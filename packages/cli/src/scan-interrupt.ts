/**
 * SIGINT and SIGTERM during a scan: note which one arrived and let the scan wind down (cancel the running threads, write the
 * partial report). A second signal exits at once. The caller prints the final line after the child processes are gone.
 */
import { setSignalInterceptor } from "./child-lifecycle.js";
import { INTERRUPT_EXIT_CODE } from "./scan-stop.js";

/** The longest the scan may take to wind down after the first signal before it exits anyway. */
export const INTERRUPT_CAP_MS = 45_000;

export interface InterruptHost {
  on(signal: "SIGINT" | "SIGTERM", handler: () => void): unknown;
  off(signal: "SIGINT" | "SIGTERM", handler: () => void): unknown;
  exit(code: number): never | void;
}

export interface Interrupt {
  requested(): boolean;
  signal(): "SIGINT" | "SIGTERM" | undefined;
  /** 130 for SIGINT, 143 for SIGTERM. */
  exitCode(): number | undefined;
  dispose(): void;
}

export function trapInterrupts(host: InterruptHost = process as unknown as InterruptHost, onInterrupt?: () => void): Interrupt {
  let received: "SIGINT" | "SIGTERM" | undefined;
  let taken = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const make = (name: "SIGINT" | "SIGTERM") => () => {
    if (received) { host.exit(INTERRUPT_EXIT_CODE[received]!); return; }
    received = name;
    // A wind-down that hangs must not hold the exit: after the cap the scan exits with the signal's code.
    watchdog = setTimeout(() => host.exit(INTERRUPT_EXIT_CODE[name]!), INTERRUPT_CAP_MS);
    watchdog.unref?.();
    onInterrupt?.();
  };
  const onInt = make("SIGINT");
  const onTerm = make("SIGTERM");
  host.on("SIGINT", onInt);
  host.on("SIGTERM", onTerm);
  // The first signal is ours (the child cleanup would otherwise kill the console before the report is written).
  const previous = setSignalInterceptor(() => { if (taken) return false; taken = true; return true; });
  return {
    requested: () => received !== undefined,
    signal: () => received,
    exitCode: () => (received ? INTERRUPT_EXIT_CODE[received] : undefined),
    dispose: () => { host.off("SIGINT", onInt); host.off("SIGTERM", onTerm); setSignalInterceptor(previous); if (watchdog) clearTimeout(watchdog); },
  };
}
