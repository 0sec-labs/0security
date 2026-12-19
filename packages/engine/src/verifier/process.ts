import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";

export interface ExecResult { code: number | null; output: string; timedOut: boolean; spawnError?: string }

const MAX_KEPT = 256 * 1024;
/** After SIGTERM to the process group, wait this long before SIGKILL. */
const KILL_GRACE_MS = 2_000;
/** After the child exits, wait at most this long for grandchildren to release the pipes. */
const PIPE_DRAIN_MS = 1_000;

/** Process groups on POSIX: a timeout or abort kills the child and every process it started. */
const USE_GROUP = process.platform !== "win32";

const liveGroups = new Set<number>();
let exitHookInstalled = false;
function trackGroup(pid: number): void {
  liveGroups.add(pid);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // A detached group does not receive the terminal's SIGINT; do not leave it running when we exit.
  process.once("exit", () => {
    for (const id of liveGroups) {
      try { process.kill(-id, "SIGKILL"); } catch { /* already gone */ }
    }
  });
}

function signalTree(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (USE_GROUP) {
    try { process.kill(-child.pid, sig); return; } catch { /* group gone; fall through to the child */ }
  }
  try { child.kill(sig); } catch { /* already gone */ }
}

/**
 * Run a program with an argument vector (no shell). Keeps only the tail of the output.
 *
 * On POSIX the child runs in its own process group. A timeout or abort sends SIGTERM to the
 * whole group and SIGKILL after a short grace, so grandchildren (JVMs, shells) cannot keep the
 * run alive. The promise settles when the child exits, waiting at most a short bound for any
 * leftover holder of stdout/stderr to close them.
 */
export function exec(file: string, args: string[], options: { cwd?: string; timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; stdin?: Readable }): Promise<ExecResult> {
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let settled = false;
    let exitCode: number | null = null;
    let exited = false;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    let child: ChildProcess;
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (child?.pid !== undefined) liveGroups.delete(child.pid);
    };
    const finish = (r: ExecResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Anything still in the group after the child exited is a leftover; do not leave it behind.
      if (child && (timedOut || r.spawnError)) signalTree(child, "SIGKILL");
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      resolve(r);
    };
    const terminate = () => {
      signalTree(child, "SIGTERM");
      killTimer = setTimeout(() => signalTree(child, "SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
    };
    function onAbort() {
      terminate();
      finish({ code: null, output, timedOut, spawnError: "The operation was aborted" });
    }
    if (options.signal?.aborted) {
      resolve({ code: null, output: "", timedOut: false, spawnError: "The operation was aborted" });
      return;
    }
    try {
      child = spawn(file, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: [options.stdin ? ("pipe" as const) : ("ignore" as const), "pipe", "pipe"], detached: USE_GROUP });
      if (options.stdin) { child.stdin?.on("error", () => {}); options.stdin.on("error", () => child.stdin?.destroy()); options.stdin.pipe(child.stdin!); }
    } catch (error) { resolve({ code: null, output: "", timedOut: false, spawnError: error instanceof Error ? error.message : String(error) }); return; }
    if (USE_GROUP && child.pid !== undefined) trackGroup(child.pid);
    const timer = setTimeout(() => { timedOut = true; terminate(); }, options.timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const keep = (chunk: Buffer) => { output += chunk.toString("utf8"); if (output.length > MAX_KEPT) output = output.slice(output.length - MAX_KEPT); };
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    child.on("error", (error) => finish({ code: null, output, timedOut, spawnError: error.message }));
    child.on("exit", (code) => {
      exited = true;
      exitCode = code;
      // Normally `close` follows at once; a grandchild holding the pipes must not hang us.
      drainTimer = setTimeout(() => {
        signalTree(child, "SIGKILL");
        finish({ code: exitCode, output, timedOut });
      }, PIPE_DRAIN_MS);
      drainTimer.unref?.();
    });
    child.on("close", (code) => finish({ code: exited ? exitCode : code, output, timedOut }));
  });
}
