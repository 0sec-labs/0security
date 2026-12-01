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
/** How long a group gets to stop after SIGTERM before it is sent SIGKILL. */
export const KILL_GRACE_MS = 3000;
const POSIX = process.platform !== "win32";

/** Whether anything is left in process group `pgid`: ESRCH means the group is gone, EPERM means it exists. */
export function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Signal a child's whole group, also when its leader has already exited. Windows has no groups: the child itself is signalled. */
function killGroup(child: Pick<ChildProcess, "pid" | "kill">, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (POSIX && pid) {
    try { process.kill(-pid, signal); return; } catch { /* no such group: fall through to the child itself */ }
  }
  try { child.kill(signal); } catch { /* already gone */ }
}

export const killTree = killGroup;

interface Tracked { child: ChildProcess; exited: boolean; terminating: boolean }

/**
 * The process groups one scan started. A group stays tracked until it is EMPTY, not until its leader exits: a worker in
 * the group may outlive the console and must still be stopped. SIGKILL to the group is always scheduled after SIGTERM and
 * never cancelled when the leader exits.
 */
export class ChildRegistry {
  private readonly tracked = new Map<number, Tracked>();
  constructor(private readonly graceMs: number = KILL_GRACE_MS) {}

  add(child: ChildProcess): void {
    const pid = child.pid;
    if (!pid) return;
    const entry: Tracked = { child, exited: false, terminating: false };
    this.tracked.set(pid, entry);
    child.once("exit", () => {
      entry.exited = true;
      // The leader died by itself (a crash, or its parent check): whatever it left running in the group is stopped too.
      if (!entry.terminating && this.alive(pid, entry)) this.terminate(pid);
    });
  }

  private alive(pid: number, entry: Tracked): boolean { return POSIX ? groupAlive(pid) : !entry.exited; }

  /** Groups that still have a live process; the ones that are empty are forgotten. */
  pids(): number[] {
    for (const [pid, entry] of this.tracked) if (!this.alive(pid, entry)) this.tracked.delete(pid);
    return [...this.tracked.keys()];
  }
  get size(): number { return this.pids().length; }

  /** SIGTERM to the group now, and SIGKILL to the group after the grace period if it still has a process. Once per group. */
  terminate(pid: number): void {
    const entry = this.tracked.get(pid);
    if (!entry || entry.terminating) return;
    entry.terminating = true;
    killGroup(entry.child, "SIGTERM");
    const timer = setTimeout(() => { if (this.alive(pid, entry)) killGroup(entry.child, "SIGKILL"); }, this.graceMs);
    timer.unref();
  }
  terminateAll(): void { for (const pid of [...this.tracked.keys()]) this.terminate(pid); }

  /** SIGKILL to every group that still has a process, now. */
  killAll(signal: NodeJS.Signals = "SIGKILL"): void { for (const [pid, entry] of this.tracked) if (this.alive(pid, entry)) killGroup(entry.child, signal); }
}

export const children = new ChildRegistry();

/** Start a child in its own process group (so it can be stopped with everything below it) that knows its parent. */
export function spawnOwned(command: string, args: readonly string[], options: SpawnOptions = {}, registry: ChildRegistry = children): ChildProcess {
  const child = spawn(command, [...args], { ...options, detached: POSIX, env: { ...(options.env ?? process.env), [PARENT_PID_ENV]: String(process.pid) } });
  registry.add(child);
  return child;
}

/** Stop a child's whole group: SIGTERM now, SIGKILL to the group after the grace period if anything is still there. */
export function stopTree(child: ChildProcess, registry: ChildRegistry = children): void {
  if (child.pid) registry.terminate(child.pid);
}

export interface LifecycleDeps {
  proc: Pick<NodeJS.Process, "on" | "off" | "once">;
  exit: (code: number) => void;
  registry?: ChildRegistry;
  /** The longest the scan waits for the groups to empty before it kills them and exits anyway. */
  hardCapMs?: number;
  log?: (text: string) => void;
}

const SIGNALS = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const;
export const HARD_CAP_MS = 10_000;

/**
 * Stop the children when the scan is told to stop or exits. On a signal: SIGTERM to every group, then wait until every
 * group is EMPTY (the registry escalates to SIGKILL after the grace period) and exit with the conventional 128 + signal
 * code. After the hard cap the groups are killed, the leftover pids are logged and the scan exits anyway. A repeated
 * signal escalates to SIGKILL once and never starts a second wait. Returns a function that removes the handlers.
 */
export function installChildCleanup(deps: LifecycleDeps): () => void {
  const registry = deps.registry ?? children;
  const cap = deps.hardCapMs ?? HARD_CAP_MS;
  let stopping = false;
  let escalated = false;
  const handlers: Array<[string, () => void]> = SIGNALS.map(([signal, code]) => [signal, () => {
    if (stopping) {
      if (!escalated) { escalated = true; registry.killAll("SIGKILL"); }
      return;
    }
    stopping = true;
    if (registry.size === 0) { deps.exit(code); return; }
    registry.terminateAll();
    const started = Date.now();
    const poll = setInterval(() => {
      if (registry.size === 0) { clearInterval(poll); deps.exit(code); return; }
      if (Date.now() - started >= cap) {
        clearInterval(poll);
        const left = registry.pids();
        registry.killAll("SIGKILL");
        deps.log?.(`the scan exits with processes still running in group${left.length === 1 ? "" : "s"} ${left.join(", ")}; they were sent SIGKILL`);
        deps.exit(code);
      }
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
  installed ??= installChildCleanup({ proc: process, exit: code => process.exit(code), log: text => process.stderr.write(`${text}\n`) });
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
