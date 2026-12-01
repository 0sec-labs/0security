/**
 * Runs the regular expressions of added matchers (an operator file or a repository's `.0/matchers.*`) in a worker thread that is
 * terminated when it takes too long. A regular expression match cannot be interrupted in the thread that runs it, and an added
 * pattern runs on lines and paths the scanned code controls, so the match happens elsewhere: the calling thread sends strings,
 * waits with a deadline and, when the worker has not answered in time, terminates it. The call stays synchronous (inventory
 * building is synchronous): the caller blocks in Atomics.wait on a shared flag and then reads the reply from a message port.
 *
 * The worker holds no secrets: it gets an empty environment, a small memory limit, no arguments and only strings. Its code is a
 * constant below and imports nothing from the scanned folder. The bundled matchers never come here.
 */
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from "node:worker_threads";

export interface TestCase { source: string; flags: string; text: string }
export interface LineJob {
  lines: string[];
  /** Lines longer than this are not matched. */
  maxLine: number;
  matchers: Array<{ source: string; flags: string; stopSource?: string; stopFlags?: string }>;
  /** Most matches one matcher reports for the file. */
  cap: number;
}
/** `[line index, matcher index, the match array]`, matcher by matcher, lines in order. */
export type LineEvents = Array<[number, number, Array<string | undefined>]>;
export type Outcome<T> = { ok: true; value: T } | { ok: false; timedOut: true; /** Index of the case or matcher that was running. */ current: number };

export const DEFAULT_DEADLINE_MS = 1000;
const READY_WAIT_MS = 10_000;

/** Raised when the worker cannot start. Extras are not loaded then; the scan never falls back to matching in the calling thread. */
export class IsolatedWorkerUnavailableError extends Error {
  constructor(cause: string) {
    super(`added matchers run in an isolated worker and this build cannot start one (${cause}); use the npm/native build or omit --matchers/--repo-matchers`);
    this.name = "IsolatedWorkerUnavailableError";
  }
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const ctl = new Int32Array(workerData.sab);
const port = workerData.port;
const cache = new Map();
const compile = (source, flags) => {
  const key = flags + "/" + source;
  let re = cache.get(key);
  if (!re) { re = new RegExp(source, flags); if (cache.size > 2000) cache.clear(); cache.set(key, re); }
  return re;
};
parentPort.on("message", (job) => {
  let reply;
  try {
    if (job.op === "test") {
      const out = [];
      for (let i = 0; i < job.cases.length; i++) {
        Atomics.store(ctl, 1, i);
        const c = job.cases[i];
        out.push(compile(c.source, c.flags).test(c.text));
      }
      reply = { ok: true, value: out };
    } else {
      const events = [];
      for (let m = 0; m < job.matchers.length; m++) {
        Atomics.store(ctl, 1, m);
        const spec = job.matchers[m];
        const re = compile(spec.source, spec.flags);
        const stop = spec.stopSource ? compile(spec.stopSource, spec.stopFlags || "") : undefined;
        let found = 0;
        for (let i = 0; i < job.lines.length; i++) {
          const line = job.lines[i];
          if (line.length > job.maxLine) continue;
          if (stop && stop.test(line)) break;
          const match = re.exec(line);
          if (!match) continue;
          events.push([i, m, Array.from(match)]);
          if (++found >= job.cap) break;
        }
      }
      reply = { ok: true, value: events };
    }
  } catch (error) {
    reply = { ok: false, error: String(error && error.message ? error.message : error) };
  }
  port.postMessage(reply);
  Atomics.store(ctl, 0, 1);
  Atomics.notify(ctl, 0);
});
Atomics.store(ctl, 2, 1);
Atomics.notify(ctl, 2);
`;

let live = 0;
let started = 0;
/** Workers started and not yet terminated, for tests. */
export const liveIsolatedWorkers = (): number => live;
/** Workers started so far, for tests. */
export const startedIsolatedWorkers = (): number => started;

export class IsolatedRegex {
  private worker: Worker | undefined;
  private port: MessagePort | undefined;
  private ctl: Int32Array | undefined;

  constructor(private readonly deadlineMs: number = DEFAULT_DEADLINE_MS) {}

  private start(): { worker: Worker; port: MessagePort; ctl: Int32Array } {
    if (this.worker && this.port && this.ctl) return { worker: this.worker, port: this.port, ctl: this.ctl };
    const sab = new SharedArrayBuffer(16);
    const ctl = new Int32Array(sab);
    const { port1, port2 } = new MessageChannel();
    let worker: Worker;
    try {
      worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: { sab, port: port2 },
        transferList: [port2],
        env: {},
        argv: [],
        execArgv: [],
        stdout: false,
        stderr: false,
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, codeRangeSizeMb: 16 },
      });
    } catch (error) {
      port1.close();
      throw new IsolatedWorkerUnavailableError(error instanceof Error ? error.message : String(error));
    }
    worker.unref();
    worker.on("error", () => { /* the deadline reports a worker that died */ });
    live++; started++;
    this.worker = worker; this.port = port1; this.ctl = ctl;
    // The deadline covers matching, not start-up: wait until the worker is listening.
    if (Atomics.wait(ctl, 2, 0, READY_WAIT_MS) === "timed-out") {
      this.stop();
      throw new IsolatedWorkerUnavailableError("the worker did not start in time");
    }
    return { worker, port: port1, ctl };
  }

  private stop(): void {
    const worker = this.worker;
    if (worker) { live--; void worker.terminate().catch(() => {}); }
    this.port?.close();
    this.worker = undefined; this.port = undefined; this.ctl = undefined;
  }

  private call<T>(job: object, deadlineMs: number): Outcome<T> {
    const { worker, port, ctl } = this.start();
    Atomics.store(ctl, 0, 0);
    Atomics.store(ctl, 1, 0);
    worker.postMessage(job);
    if (Atomics.wait(ctl, 0, 0, Math.max(1, deadlineMs)) === "timed-out") {
      const current = Atomics.load(ctl, 1);
      this.stop(); // a fresh worker starts for the next call
      return { ok: false, timedOut: true, current };
    }
    const reply = receiveMessageOnPort(port)?.message as { ok: boolean; value?: T; error?: string } | undefined;
    if (!reply || !reply.ok) { this.stop(); throw new Error(`Added matcher worker failed: ${reply?.error ?? "no reply"}`); }
    return { ok: true, value: reply.value as T };
  }

  /** `new RegExp(source, flags).test(text)` for each case, in the worker. */
  test(cases: readonly TestCase[], deadlineMs: number = this.deadlineMs): Outcome<boolean[]> {
    if (!cases.length) return { ok: true, value: [] };
    return this.call<boolean[]>({ op: "test", cases }, deadlineMs);
  }

  /** Match every line of one file with each matcher, in the worker. */
  lines(job: LineJob, deadlineMs: number = this.deadlineMs): Outcome<LineEvents> {
    if (!job.matchers.length) return { ok: true, value: [] };
    return this.call<LineEvents>({ op: "lines", ...job }, deadlineMs);
  }

  /** Terminate the worker. Safe to call twice. */
  close(): void { this.stop(); }
}
