/**
 * The scan owns the processes it starts. The headless console it starts for itself runs workers of its own; none of them
 * may outlive the scan, because they keep calling the model and spending. Each child gets its own process group, so one
 * signal reaches the console and every worker below it; the scan forwards SIGINT, SIGTERM and SIGHUP to those groups and
 * cleans up when it exits; and a child that finds its parent gone stops by itself (the parent may have been killed with
 * SIGKILL, which no handler can catch).
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

/** The variable that tells a child which process started it. */
export const PARENT_PID_ENV = "ZERO_PARENT_PID";
/** How long a child gets to stop after SIGTERM before its group is killed. */
export const KILL_GRACE_MS = 3000;
const POSIX = process.platform !== "win32";

/** Signal a child and everything in its process group. A child that is already gone is not an error. */
export function killTree(child: Pick<ChildProcess, "pid" | "kill">, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (POSIX && pid) {
    try { process.kill(-pid, signal); return; } catch { /* no such group: fall through to the child itself */ }
  }
  try { child.kill(signal); } catch { /* already gone */ }
}

/** The children one scan started. */
export class ChildRegistry {
  private readonly children = new Set<Pick<ChildProcess, "pid" | "kill">>();
  add(child: ChildProcess): void {
    this.children.add(child);
    child.once("exit", () => this.children.delete(child));
  }
  get size(): number { return this.children.size; }
  killAll(signal: NodeJS.Signals): void { for (const child of this.children) killTree(child, signal); }
}

export const children = new ChildRegistry();

/** Start a child in its own process group (so it can be stopped with everything below it) that knows its parent. */
export function spawnOwned(command: string, args: readonly string[], options: SpawnOptions = {}, registry: ChildRegistry = children): ChildProcess {
  const child = spawn(command, [...args], { ...options, detached: POSIX, env: { ...(options.env ?? process.env), [PARENT_PID_ENV]: String(process.pid) } });
  registry.add(child);
  return child;
}

/** Stop a child's whole group: SIGTERM now, SIGKILL if anything is still there after the grace period. */
export function stopTree(child: ChildProcess, graceMs: number = KILL_GRACE_MS): void {
  killTree(child, "SIGTERM");
  const timer = setTimeout(() => killTree(child, "SIGKILL"), graceMs);
  timer.unref();
  child.once("exit", () => clearTimeout(timer));
}

export interface LifecycleDeps {
  proc: Pick<NodeJS.Process, "on" | "off" | "once">;
  exit: (code: number) => void;
  registry?: ChildRegistry;
  graceMs?: number;
}

const SIGNALS = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const;

/**
 * Stop the children when the scan is told to stop or exits. On a signal: SIGTERM to every group, wait for the grace
 * period (SIGKILL after it), then exit with the conventional 128 + signal code. Returns a function that removes the handlers.
 */
export function installChildCleanup(deps: LifecycleDeps): () => void {
  const registry = deps.registry ?? children;
  const grace = deps.graceMs ?? KILL_GRACE_MS;
  let stopping = false;
  const handlers: Array<[string, () => void]> = SIGNALS.map(([signal, code]) => [signal, () => {
    if (stopping) { registry.killAll("SIGKILL"); deps.exit(code); return; }
    stopping = true;
    registry.killAll("SIGTERM");
    // Exit as soon as the children are gone, or when the grace period ends, whichever comes first.
    const started = Date.now();
    const poll = setInterval(() => {
      if (registry.size === 0 || Date.now() - started >= grace) { clearInterval(poll); registry.killAll("SIGKILL"); deps.exit(code); }
    }, 50);
  }]);
  for (const [signal, handler] of handlers) deps.proc.on(signal, handler);
  const onExit = (): void => { registry.killAll("SIGKILL"); };
  deps.proc.once("exit", onExit);
  return () => { for (const [signal, handler] of handlers) deps.proc.off(signal, handler); deps.proc.off("exit", onExit); };
}

let installed: (() => void) | undefined;
/** Install the cleanup on the real process, once. */
export function ensureChildCleanup(): void {
  installed ??= installChildCleanup({ proc: process, exit: code => process.exit(code) });
}

export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export interface ParentWatch {
  parentPid: number;
  onOrphan: () => void;
  isAlive?: (pid: number) => boolean;
  /** The parent that started this process now is another one (init, or a subreaper): the original parent died. */
  currentParent?: () => number;
  intervalMs?: number;
  timers?: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
}

/** Call `onOrphan` once when the parent that started this process is gone. Returns a function that stops watching. */
export function watchParent(watch: ParentWatch): () => void {
  const alive = watch.isAlive ?? processAlive;
  const timers = watch.timers ?? { set: (fn, ms) => { const t = setInterval(fn, ms); t.unref(); return t; }, clear: handle => clearInterval(handle as NodeJS.Timeout) };
  let done = false;
  const handle = timers.set(() => {
    if (done) return;
    const reparented = watch.currentParent !== undefined && watch.currentParent() !== watch.parentPid;
    if (!reparented && alive(watch.parentPid)) return;
    done = true;
    timers.clear(handle);
    watch.onOrphan();
  }, watch.intervalMs ?? 2000);
  return () => { done = true; timers.clear(handle); };
}

/** For a process the scan started: stop it and its group when the process that started it dies. No-op without the variable. */
export function exitWhenOrphaned(env: Record<string, string | undefined> = process.env): (() => void) | undefined {
  const parent = Number(env[PARENT_PID_ENV]);
  if (!Number.isInteger(parent) || parent <= 1) return undefined;
  return watchParent({
    parentPid: parent,
    currentParent: () => process.ppid,
    onOrphan: () => {
      // The console may have workers of its own: take the group down with it.
      if (POSIX) { try { process.kill(-process.pid, "SIGTERM"); } catch { /* not a group leader */ } }
      process.exit(1);
    },
  });
}
