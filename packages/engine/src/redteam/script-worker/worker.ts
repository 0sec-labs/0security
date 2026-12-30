/**
 * A persistent out-of-process script worker. One child process (Python or Node) loads the operator's file once and answers requests
 * over stdin/stdout, one JSON line each way. The host adds request ids, a per-call timeout, a cap on the size of a response, crash
 * detection with a bounded number of restarts, abort support, a truncated stderr tail, and clean shutdown. The child gets only an
 * allowlisted environment. On its own THIS IS NOT A SANDBOX: the script runs with this user's access, exactly like a `command` target,
 * unless the caller passes a `launch` that wraps the interpreter in one (see sandbox.ts).
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolveInterpreter, type ScriptRuntime } from "./interpreter.js";
import { NODE_WRAPPER, PYTHON_WRAPPER, RUBY_WRAPPER, SCRIPT_PREFIX } from "./wrappers.js";

export const SCRIPT_LIMITS = { responseBytes: 1_000_000, requestBytes: 2_000_000, stderrBytes: 4000, timeoutMs: 30_000, startupMs: 20_000, maxRestarts: 3, workers: 8 } as const;
/** Environment variables every script gets. Anything else must be named in the script's `env` list. */
export const BASE_ENV_ALLOWLIST = ["PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "SystemDrive", "PATHEXT", "COMSPEC"] as const;

export class ScriptWorkerError extends Error {
  constructor(message: string, readonly kind: "timeout" | "crash" | "too-large" | "script" | "aborted" | "closed" | "broken" | "start" = "script", readonly stderr = "") { super(message); this.name = "ScriptWorkerError"; }
}

/** How the interpreter is started. A launch may wrap it (in a sandbox); `cleanup` runs when that process is gone. It throws to refuse. */
export interface ScriptCommand { command: string; args: string[]; cwd: string; env: Record<string, string> }
export type ScriptLaunch = (command: ScriptCommand) => ScriptCommand & { cleanup?: () => void };

export interface ScriptWorkerOptions {
  runtime: ScriptRuntime;
  /** Absolute path of the script file (already confined by the caller). */
  file: string;
  function: string;
  cwd: string;
  /** Names of environment variables to pass on from `parentEnv`, on top of the base allowlist. */
  env?: readonly string[];
  parentEnv?: NodeJS.ProcessEnv;
  /** A Python interpreter to use instead of the default search. */
  python?: string;
  timeoutMs?: number;
  startupTimeoutMs?: number;
  maxResponseBytes?: number;
  /** Consecutive failed starts or calls (crash, timeout, oversized reply) before the worker gives up. Default 3. */
  maxRestarts?: number;
  /** Wraps the interpreter command, for example in a sandbox. A launch that throws breaks the worker for good. */
  launch?: ScriptLaunch;
}

/** The environment a script gets: the base allowlist plus the named variables, nothing else. */
export function buildScriptEnv(parent: NodeJS.ProcessEnv, names: readonly string[], runtime: ScriptRuntime): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...BASE_ENV_ALLOWLIST, ...names]) { const value = parent[name]; if (value !== undefined) env[name] = value; }
  if (runtime === "python") { env["PYTHONIOENCODING"] = "utf-8"; env["PYTHONUNBUFFERED"] = "1"; env["PYTHONDONTWRITEBYTECODE"] = "1"; }
  return env;
}

interface Pending { id: number; child: ChildProcessWithoutNullStreams; resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout; onAbort?: () => void; signal?: AbortSignal }

const live = new Set<ChildProcessWithoutNullStreams>();
let exitHookInstalled = false;
const installExitHook = (): void => {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => { for (const child of live) { try { child.kill("SIGKILL"); } catch { /* already gone */ } } });
};
// eslint-disable-next-line no-control-regex
const clean = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ");

export class ScriptWorker {
  private child: ChildProcessWithoutNullStreams | undefined;
  private ready: Promise<void> | undefined;
  private pending: Pending | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private nextId = 1;
  private failures = 0;
  private closed = false;
  private closing: Promise<void> | undefined;
  private broken: ScriptWorkerError | undefined;
  private tail = "";
  /** Processes killed (timeout, abort, too large) that may not have exited yet; close() waits for them. */
  private readonly exiting = new Set<Promise<void>>();
  /** How many processes this worker has started. */
  starts = 0;

  constructor(private readonly options: ScriptWorkerOptions) {}

  private get maxRestarts(): number { return this.options.maxRestarts ?? SCRIPT_LIMITS.maxRestarts; }
  private get maxResponse(): number { return this.options.maxResponseBytes ?? SCRIPT_LIMITS.responseBytes; }

  /** The end of what the script wrote to stderr (and to stdout outside the protocol), truncated and with control characters removed. */
  stderrTail(): string { return clean(this.tail).trim(); }

  /** Calls the function with JSON arguments and returns its JSON result. Calls on one worker run one at a time, in order. */
  call(args: readonly unknown[], options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    const run = this.queue.then(() => this.callNow(args, options));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async callNow(args: readonly unknown[], options: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown> {
    if (this.closed) throw new ScriptWorkerError("the script worker was closed", "closed");
    if (this.broken) throw this.broken;
    if (options.signal?.aborted) throw new ScriptWorkerError("the call was aborted", "aborted");
    const line = JSON.stringify({ id: this.nextId, args });
    if (Buffer.byteLength(line) > SCRIPT_LIMITS.requestBytes) throw new ScriptWorkerError(`the request is larger than ${SCRIPT_LIMITS.requestBytes} bytes`, "too-large");
    try { await this.ensureStarted(); }
    catch (error) { throw this.broken ?? this.fail(error as ScriptWorkerError); }
    if (options.signal?.aborted) throw new ScriptWorkerError("the call was aborted", "aborted");
    const child = this.child!;
    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs ?? SCRIPT_LIMITS.timeoutMs;
    return new Promise<unknown>((resolve, reject) => {
      const pending: Pending = {
        id, child,
        resolve: value => { this.settle(pending); this.failures = 0; resolve(value); },
        reject: error => { this.settle(pending); reject(error); },
        timer: setTimeout(() => { this.kill(); pending.reject(this.fail(new ScriptWorkerError(`the script did not answer within ${timeoutMs} ms and was stopped`, "timeout", this.stderrTail()))); }, timeoutMs),
      };
      if (options.signal) {
        pending.signal = options.signal;
        pending.onAbort = () => { this.kill(); pending.reject(new ScriptWorkerError("the call was aborted", "aborted")); };
        options.signal.addEventListener("abort", pending.onAbort, { once: true });
      }
      this.pending = pending;
      child.stdin.write(JSON.stringify({ id, args }) + "\n", error => { if (error && this.pending === pending) { this.kill(); pending.reject(this.fail(new ScriptWorkerError("could not send the request to the script", "crash", this.stderrTail()))); } });
    });
  }

  private settle(pending: Pending): void {
    clearTimeout(pending.timer);
    if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
    if (this.pending === pending) this.pending = undefined;
  }

  /** Counts a failure that needs a restart; after maxRestarts in a row the worker is broken for good. */
  private fail(error: ScriptWorkerError): ScriptWorkerError {
    this.failures++;
    if (this.failures > this.maxRestarts) {
      this.broken = new ScriptWorkerError(`the script failed ${this.failures} times in a row and will not be restarted again (last: ${error.message})`, "broken", error.stderr || this.stderrTail());
      return this.broken;
    }
    return error;
  }

  private ensureStarted(): Promise<void> {
    if (this.child && this.ready) return this.ready;
    this.ready = this.start();
    return this.ready;
  }

  private async start(): Promise<void> {
    const { runtime } = this.options;
    const parentEnv = this.options.parentEnv ?? process.env;
    let interpreter;
    try { interpreter = await resolveInterpreter(runtime, { ...(this.options.python ? { configured: this.options.python } : {}), env: parentEnv }); }
    catch (error) { this.broken = new ScriptWorkerError(error instanceof Error ? error.message : String(error), "broken"); throw this.broken; }
    installExitHook();
    this.tail = "";
    const code = runtime === "python" ? PYTHON_WRAPPER : runtime === "ruby" ? RUBY_WRAPPER : NODE_WRAPPER;
    const argv = runtime === "python" ? ["-c", code, this.options.file, this.options.function] : ["-e", code, this.options.file, this.options.function];
    let command: ScriptCommand & { cleanup?: () => void } = { command: interpreter.command, args: [...interpreter.args, ...argv], cwd: this.options.cwd, env: buildScriptEnv(parentEnv, this.options.env ?? [], runtime) };
    if (this.options.launch) {
      try { command = this.options.launch(command); }
      catch (error) { this.broken = new ScriptWorkerError(error instanceof Error ? error.message : String(error), "broken"); throw this.broken; }
    }
    const child = spawn(command.command, command.args, { cwd: command.cwd, env: command.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child; this.starts++;
    live.add(child);
    if (command.cleanup) { const cleanup = command.cleanup; let done = false; const once = (): void => { if (!done) { done = true; cleanup(); } }; child.once("exit", once); child.once("error", once); }
    const addTail = (text: string): void => { this.tail = (this.tail + text).slice(-SCRIPT_LIMITS.stderrBytes); };
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => addTail(chunk));
    child.stdin.on("error", () => { /* handled through the exit of the child */ });
    child.stdout.setEncoding("utf8");
    let buffer = "";
    let readyState: { resolve(): void; reject(error: Error): void; timer: NodeJS.Timeout } | undefined;
    const ready = new Promise<void>((resolve, reject) => {
      readyState = { resolve, reject, timer: setTimeout(() => { this.kill(); reject(new ScriptWorkerError(`the script did not load within ${this.options.startupTimeoutMs ?? SCRIPT_LIMITS.startupMs} ms`, "start", this.stderrTail())); }, this.options.startupTimeoutMs ?? SCRIPT_LIMITS.startupMs) };
    });
    ready.catch(() => undefined);
    const handleLine = (line: string): void => {
      if (!line.startsWith(SCRIPT_PREFIX)) { if (line.trim()) addTail(`[stdout] ${line}\n`); return; }
      let message: { type?: string; id?: number; ok?: boolean; result?: unknown; error?: string; trace?: string };
      try { message = JSON.parse(line.slice(SCRIPT_PREFIX.length)); } catch { return; }
      if (message.type === "ready") {
        if (!readyState) return;
        clearTimeout(readyState.timer);
        if (message.ok) readyState.resolve();
        else {
          // A file that does not load will not load next time either: stop at once instead of restarting.
          this.broken = new ScriptWorkerError(`the script could not be loaded: ${clean(String(message.error ?? "unknown error")).slice(0, 300)}`, "broken", this.stderrTail());
          readyState.reject(this.broken);
        }
        readyState = undefined;
        return;
      }
      const pending = this.pending;
      if (!pending || message.id !== pending.id) return;
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new ScriptWorkerError(`the script raised ${clean(String(message.error ?? "an error")).slice(0, 300)}`, "script", [message.trace, this.stderrTail()].filter(Boolean).join("\n")));
    };
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (Buffer.byteLength(line) > this.maxResponse + SCRIPT_PREFIX.length) { this.tooLarge(child); return; }
        handleLine(line);
      }
      if (Buffer.byteLength(buffer) > this.maxResponse + SCRIPT_PREFIX.length) { buffer = ""; this.tooLarge(child); }
    });
    const onGone = (reason: string): void => {
      live.delete(child);
      if (this.child === child) { this.child = undefined; this.ready = undefined; }
      if (readyState) { clearTimeout(readyState.timer); readyState.reject(new ScriptWorkerError(`the script ${reason} before it was ready`, "start", this.stderrTail())); readyState = undefined; }
      const pending = this.pending?.child === child ? this.pending : undefined;
      if (pending && !this.closed) pending.reject(this.fail(new ScriptWorkerError(`the script ${reason} while handling a request`, "crash", this.stderrTail())));
      else if (pending) pending.reject(new ScriptWorkerError("the script worker was closed", "closed"));
    };
    child.on("error", error => onGone(`could not start (${error.message})`));
    child.on("exit", (code, signal) => onGone(signal ? `was killed by ${signal}` : `exited with code ${code}`));
    await ready;
  }

  private tooLarge(child: ChildProcessWithoutNullStreams): void {
    const pending = this.pending?.child === child ? this.pending : undefined;
    this.kill(child);
    pending?.reject(this.fail(new ScriptWorkerError(`the script answered with more than ${this.maxResponse} bytes`, "too-large", this.stderrTail())));
  }

  private kill(child: ChildProcessWithoutNullStreams | undefined = this.child): void {
    if (!child) return;
    if (this.child === child) { this.child = undefined; this.ready = undefined; }
    live.delete(child);
    if (child.exitCode === null && child.signalCode === null) {
      const exited: Promise<void> = new Promise<void>(resolve => { child.once("exit", () => resolve()); child.once("error", () => resolve()); })
        .then(() => { this.exiting.delete(exited); });
      this.exiting.add(exited);
    }
    try { child.stdin.destroy(); } catch { /* ignore */ }
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  }

  /** Stops the worker: asks the script to finish by closing its stdin, then kills it after a short grace period. Safe to call twice. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      const child = this.child;
      this.child = undefined; this.ready = undefined;
      if (this.pending) this.pending.reject(new ScriptWorkerError("the script worker was closed", "closed"));
      // A killed process can outlive kill() for a moment; on Windows it keeps its working folder in use until it is gone.
      const killed = this.exiting.size ? new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 2000);
        void Promise.all(this.exiting).then(() => { clearTimeout(timer); resolve(); });
      }) : undefined;
      if (!child) { if (killed) await killed; return; }
      if (killed) await killed;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 1000);
        const done = (): void => { clearTimeout(timer); live.delete(child); resolve(); };
        if (child.exitCode !== null || child.signalCode !== null) return done();
        child.once("exit", done);
        child.once("error", done);
        try { child.stdin.end(); } catch { try { child.kill("SIGKILL"); } catch { /* ignore */ } }
      });
    })();
    return this.closing;
  }
}

/** N workers on one script. Calls go to the worker with the fewest queued calls. A stateful script needs `workers: 1`. */
export class ScriptPool {
  private readonly workers: ScriptWorker[];
  private readonly load: number[];
  constructor(options: ScriptWorkerOptions & { workers?: number }) {
    const count = Math.min(Math.max(1, Math.trunc(options.workers ?? 1)), SCRIPT_LIMITS.workers);
    this.workers = Array.from({ length: count }, () => new ScriptWorker(options));
    this.load = new Array<number>(count).fill(0);
  }
  get size(): number { return this.workers.length; }
  async call(args: readonly unknown[], options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    let best = 0;
    for (let i = 1; i < this.load.length; i++) if (this.load[i]! < this.load[best]!) best = i;
    this.load[best]!++;
    try { return await this.workers[best]!.call(args, options); } finally { this.load[best]!--; }
  }
  stderrTail(): string { return this.workers.map(worker => worker.stderrTail()).filter(Boolean).join("\n"); }
  async close(): Promise<void> { await Promise.all(this.workers.map(worker => worker.close())); }
}
