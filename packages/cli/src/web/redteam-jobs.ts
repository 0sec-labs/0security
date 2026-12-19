/**
 * Red team jobs started from the console: `redteam run` or `redteam evals` on one config, as a child process of this CLI.
 * The argv is fixed (subcommand, --config, --unsafe-no-isolation only when the caller sent it as true, and for `run` an optional
 * --only-failed or --resume with a run id the routes checked, or a bounded --suggest-prompts count for evals); there is no shell. The child runs in its own process group so
 * cancel and console shutdown stop everything it started. Output is untrusted: ANSI and control characters are removed,
 * credentials masked like the run store does, and only a bounded tail is kept.
 *
 * The table is saved to `.redteam/jobs.json` in the project folder (0600, written atomically, the last 20 jobs with a shorter
 * output tail), so a restarted console still lists them. A job saved as running lost its process: it loads as an error.
 */
import { FEEDBACK_ENV } from "../commands/eval-feedback.js";
import { PROMPT_VARIANT_LIMITS } from "@0/engine";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, relative } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parse as parseYaml } from "yaml";
import { killTree, spawnOwned } from "../child-lifecycle.js";
import { redact } from "../commands/redteam-run.js";
import { clip, RUN_ID } from "./redteam-store.js";

/** `traces` runs `redteam traces score --pull` (production traces from the store tracing.pull names); only Sentinel watches start it. */
export type JobKind = "run" | "evals" | "proof" | "traces";
/** A proof job (`redteam proof reproduce|verify`): the proof id, and for a new proof the run and result it starts from. */
export interface ProofJob { action: "reproduce" | "verify"; id: string; run?: string; result?: string; control?: boolean }
export const PROOF_JOB_ID = /^pf-[0-9a-f]{16}$/;
/** A result key as the console shows it (test|strategy|target|run): printable, no leading dash, bounded. */
export const RESULT_KEY = /^[^\u0000-\u001f\u007f-]{1}[^\u0000-\u001f\u007f]{0,399}$/;
export type JobStatus = "running" | "passed" | "failed" | "inconclusive" | "error" | "cancelled";
/** CLI refusals that the flag answers: no sandbox on this machine, or an evals/script opt-in. */
const NEEDS_UNSAFE = /No agent sandbox on this machine|need(s)? --unsafe-no-isolation|[Pp]ass --unsafe-no-isolation|call run again with unsafeNoIsolation/;

export interface JobView {
  id: string; kind: JobKind; status: JobStatus;
  /** The config, relative to the project folder (what `?config=` takes). */
  config: string;
  startedAt: string; endedAt?: string; exitCode?: number; runId?: string;
  unsafeNoIsolation: boolean;
  /** The CLI refused because the config needs --unsafe-no-isolation; the console may ask and start it again with it. */
  needsUnsafe?: boolean;
  /** `--only-failed <run>`: "previous" or a run id. */
  onlyFailed?: string;
  /** `--resume <run>`: a run id. */
  resume?: string;
  suggestPrompts?: number;
  /** Kind proof: which proof and what is done to it. */
  proof?: ProofJob;
  /** Why the job ended without an exit code, such as "console restarted". */
  reason?: string;
  /** The team that owned the config when the job started (server team mode); absent means shared. */
  team?: string;
}
export interface JobDetail extends JobView { log: string; truncated: boolean }
export type JobEvent = { type: "output"; lines: string[] } | { type: "end"; job: JobView };

/** What the jobs need from a started child; the real one wraps child_process, tests pass a fake. */
export interface JobProcess {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  /** Called once, after the output streams closed. */
  onClose(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  onError(listener: (error: Error) => void): void;
  kill(signal: NodeJS.Signals): void;
}
export type JobSpawner = (command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => JobProcess;

export const JOB_LIMITS = { kept: 20, running: 2, logBytes: 64 * 1024, lineChars: 4000, killGraceMs: 5000, savedLogBytes: 16 * 1024, saveDelayMs: 1000, fileBytes: 2 * 1024 * 1024 } as const;
export function validSuggestionCount(kind: JobKind, count: unknown): count is number {
  const { min, max } = PROMPT_VARIANT_LIMITS.count;
  return kind === "evals" && typeof count === "number" && Number.isInteger(count) && count >= min && count <= max;
}

/** What `onlyFailed` takes besides a run id. */
export const ONLY_FAILED_PREVIOUS = "previous";
const JOB_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const SAVED_SCHEMA = "0.redteam.jobs.v1";
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const TEAM = /^[a-z][a-z0-9_-]{0,63}$/;

/** This CLI again: the same executable, plus the entry script when it runs from source or a bundle (not a compiled binary). */
export function cliLaunch(): { command: string; prefix: string[] } {
  let entry: string | undefined = process.argv[1];
  try { if (entry) entry = realpathSync(entry); } catch { entry = undefined; }
  const script = entry && /\.[cm]?[jt]s$/.test(entry) && !/[\/]\$bunfs[\/]|[\\/]~BUN[\\/]/i.test(entry);
  return { command: process.execPath, prefix: script ? [entry!] : [] };
}

export const defaultSpawner: JobSpawner = (command, args, options) => {
  const child: ChildProcess = spawnOwned(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  return {
    stdout: child.stdout, stderr: child.stderr,
    onClose: listener => { child.once("close", listener); },
    onError: listener => { child.once("error", listener); },
    kill: signal => killTree(child, signal),
  };
};

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g;
/** One output line as plain text: no escape sequences, no control or bidirectional characters, credentials masked, length capped. */
export const cleanLine = (line: string): string => redact(clip(line.replace(ANSI, ""), JOB_LIMITS.lineChars), "");

/** Exit to status: 0 passed, 1 failed, 2 inconclusive, a signal or a cancel is cancelled. A 1 or 2 without a saved run is a CLI error. */
export function jobStatus(code: number | null, signal: NodeJS.Signals | null, runId: string | undefined, cancelled: boolean): Exclude<JobStatus, "running"> {
  if (cancelled || signal) return "cancelled";
  if (code === 0) return "passed";
  if ((code === 1 || code === 2) && runId) return code === 1 ? "failed" : "inconclusive";
  return "error";
}

const SAVED = /Saved as run (\d{8}T\d{6}Z-[0-9a-f]{8})/;
const runIds = (dir: string): Set<string> => {
  try { return new Set(readdirSync(dir).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)).filter(id => RUN_ID.test(id))); } catch { return new Set(); }
};

interface Job {
  view: JobView; configPath: string; runsDir: string; before: Set<string>;
  lines: string[]; bytes: number; truncated: boolean; partial: Record<"stdout" | "stderr", string>;
  process?: JobProcess; cancelled: boolean; killTimer?: ReturnType<typeof setTimeout>;
  listeners: Set<(event: JobEvent) => void>;
}

export class JobBusyError extends Error {
  constructor(message: string, readonly job?: JobView) { super(message); }
}

export interface JobsOptions { spawn?: JobSpawner; launch?: () => { command: string; prefix: string[] }; env?: NodeJS.ProcessEnv; killGraceMs?: number; now?: () => Date }

/** The jobs of one console process: at most 2 running, one per config, the last 20 kept in memory. */
export class RedteamJobs {
  private readonly jobs = new Map<string, Job>();
  private hooked = false;
  private file?: string;
  private saveTimer?: ReturnType<typeof setTimeout>;
  constructor(private readonly options: JobsOptions = {}) {}

  /**
   * Saves the table to `file` from now on and, the first time, loads the jobs saved there before the ones in memory. A job saved as
   * running lost its process with the console that started it: it loads as an error, "console restarted" (written back with the next
   * change, so reading the list never writes). A missing, unreadable or malformed file is an empty table.
   */
  persist(file: string): void {
    if (this.file === file) return;
    this.file = file;
    let saved: unknown;
    try {
      const stat = lstatSync(file);
      if (stat.isFile() && stat.size <= JOB_LIMITS.fileBytes) saved = JSON.parse(readFileSync(file, "utf8"));
    } catch { saved = undefined; }
    const list = typeof saved === "object" && saved !== null && (saved as { schema?: unknown }).schema === SAVED_SCHEMA && Array.isArray((saved as { jobs?: unknown }).jobs) ? (saved as { jobs: unknown[] }).jobs : [];
    const now = (this.options.now ?? (() => new Date()))().toISOString();
    const loaded = new Map<string, Job>();
    for (const raw of list.slice(-JOB_LIMITS.kept)) {
      const entry = savedJob(raw);
      if (!entry || this.jobs.has(entry.view.id)) continue;
      if (entry.view.status === "running") {
        Object.assign(entry.view, { status: "error", reason: "console restarted", endedAt: now });
        entry.lines.push("Console restarted; the job was stopped.");
      }
      const bytes = entry.lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
      loaded.set(entry.view.id, { view: entry.view, configPath: "", runsDir: "", before: new Set(), lines: entry.lines, bytes, truncated: entry.truncated, partial: { stdout: "", stderr: "" }, cancelled: false, listeners: new Set() });
    }
    if (!loaded.size) return;
    const current = [...this.jobs];
    this.jobs.clear();
    for (const [id, job] of [...loaded, ...current]) this.jobs.set(id, job);
    this.prune();
  }

  /** Writes the table now: a temporary file (0600) renamed over jobs.json. Failures are ignored; the table in memory stays right. */
  private save(): void {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = undefined; }
    if (!this.file) return;
    const jobs = [...this.jobs.values()].slice(-JOB_LIMITS.kept).map(job => {
      const kept = tail(job.lines, JOB_LIMITS.savedLogBytes);
      return { ...job.view, log: kept.lines, truncated: job.truncated || kept.dropped };
    });
    const temp = `${this.file}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(temp, `${JSON.stringify({ schema: SAVED_SCHEMA, jobs })}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temp, this.file);
    } catch { try { rmSync(temp, { force: true }); } catch { /* nothing written */ } }
  }

  /** Output arrives line by line: save at most once per delay while a job runs. */
  private saveSoon(): void {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.save(), JOB_LIMITS.saveDelayMs);
    this.saveTimer.unref?.();
  }

  list(): JobView[] { return [...this.jobs.values()].map(job => ({ ...job.view })).reverse(); }
  get(id: string): JobDetail | undefined {
    const job = this.jobs.get(id);
    return job && { ...job.view, log: job.lines.join("\n"), truncated: job.truncated };
  }
  private running(): Job[] { return [...this.jobs.values()].filter(job => job.view.status === "running"); }

  /**
   * Starts `redteam <kind> --config <file>` in the config's folder. `root` is the project folder, `configPath` already resolved inside it.
   * `onlyFailed` ("previous" or a run id) and `resume` (a run id) are for kind run only; anything else throws.
   */
  start(input: { root: string; configPath: string; runsDir: string; kind: JobKind; unsafeNoIsolation: boolean; onlyFailed?: string; resume?: string; suggestPrompts?: number; checkCounts?: string; team?: string; proof?: ProofJob }): JobView {
    if ((input.kind === "proof") !== (input.proof !== undefined)) throw new Error("A proof job needs proof, and only a proof job takes it.");
    if (input.proof) checkProofJob(input.proof);
    if (input.suggestPrompts !== undefined && !validSuggestionCount(input.kind, input.suggestPrompts)) throw new Error("Invalid suggestPrompts for this job.");
    if ((input.onlyFailed !== undefined || input.resume !== undefined) && input.kind !== "run") throw new Error("onlyFailed and resume are for kind run.");
    if (input.onlyFailed !== undefined && input.resume !== undefined) throw new Error("onlyFailed and resume are alternatives.");
    if (input.onlyFailed !== undefined && input.onlyFailed !== ONLY_FAILED_PREVIOUS && !RUN_ID.test(input.onlyFailed)) throw new Error("onlyFailed must be previous or a run id.");
    if (input.resume !== undefined && !RUN_ID.test(input.resume)) throw new Error("resume must be a run id.");
    const busy = this.running().find(job => job.configPath === input.configPath);
    if (busy) throw new JobBusyError(`${busy.view.config} is already running.`, { ...busy.view });
    if (this.running().length >= JOB_LIMITS.running) throw new JobBusyError(`${JOB_LIMITS.running} jobs are already running.`);
    const now = this.options.now ?? (() => new Date());
    const view: JobView = {
      id: `${now().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${randomBytes(4).toString("hex")}`,
      kind: input.kind, status: "running", config: relative(realpathSync(input.root), input.configPath) || basename(input.configPath),
      startedAt: now().toISOString(), unsafeNoIsolation: input.unsafeNoIsolation,
      ...(input.suggestPrompts !== undefined ? { suggestPrompts: input.suggestPrompts } : {}),
      ...(input.onlyFailed !== undefined ? { onlyFailed: input.onlyFailed } : {}), ...(input.resume !== undefined ? { resume: input.resume } : {}),
      ...(input.proof ? { proof: { ...input.proof } } : {}),
      ...(input.team !== undefined && TEAM.test(input.team) ? { team: input.team } : {}),
    };
    const job: Job = { view, configPath: input.configPath, runsDir: input.runsDir, before: runIds(input.runsDir), lines: [], bytes: 0, truncated: false, partial: { stdout: "", stderr: "" }, cancelled: false, listeners: new Set() };
    this.jobs.set(view.id, job);
    this.prune();
    const launch = (this.options.launch ?? cliLaunch)();
    // Production traces run no target and no script, so they take no isolation flag.
    const args = input.proof ? [...launch.prefix, ...proofArgs(input.proof, basename(input.configPath), input.unsafeNoIsolation)]
      : input.kind === "traces" ? [...launch.prefix, "redteam", "traces", "score", "--config", basename(input.configPath), "--pull"]
      : [...launch.prefix, "redteam", input.kind, "--config", basename(input.configPath), ...(input.unsafeNoIsolation ? ["--unsafe-no-isolation"] : []),
        ...(input.suggestPrompts !== undefined ? ["--suggest-prompts", String(input.suggestPrompts)] : []),
        ...(input.onlyFailed !== undefined ? ["--only-failed", input.onlyFailed] : []), ...(input.resume !== undefined ? ["--resume", input.resume] : [])];
    const env: NodeJS.ProcessEnv = { ...(this.options.env ?? process.env), NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" };
    delete env[FEEDBACK_ENV];
    if (input.suggestPrompts && input.checkCounts) env[FEEDBACK_ENV] = input.checkCounts;
    if (!this.options.spawn) this.hookShutdown();
    try {
      job.process = (this.options.spawn ?? defaultSpawner)(launch.command, args, { cwd: dirname(input.configPath), env });
    } catch (error) {
      this.append(job, [`Could not start: ${error instanceof Error ? error.message : String(error)}`]);
      this.finish(job, null, null, true);
      return { ...view };
    }
    this.save();
    for (const stream of ["stdout", "stderr"] as const) {
      const source = job.process[stream]; if (!source) continue;
      const decoder = new StringDecoder("utf8");
      source.on("data", (chunk: Buffer | string) => this.output(job, stream, typeof chunk === "string" ? chunk : decoder.write(chunk)));
    }
    job.process.onError(error => { this.append(job, [cleanLine(`Could not start: ${error.message}`)]); this.finish(job, null, null, true); });
    job.process.onClose((code, signal) => this.finish(job, code, signal));
    return { ...view };
  }

  /** SIGTERM to the job's process group now, SIGKILL after the grace period if it has not ended. */
  cancel(id: string): JobView | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (job.view.status !== "running" || job.cancelled) return { ...job.view };
    job.cancelled = true;
    try { job.process?.kill("SIGTERM"); } catch { /* already gone */ }
    job.killTimer = setTimeout(() => { if (job.view.status === "running") try { job.process?.kill("SIGKILL"); } catch { /* gone */ } }, this.options.killGraceMs ?? JOB_LIMITS.killGraceMs);
    job.killTimer.unref?.();
    return { ...job.view };
  }

  /** Every running job, stopped at once (console shutdown). */
  stopAll(signal: NodeJS.Signals = "SIGTERM"): void {
    for (const job of this.running()) { job.cancelled = true; try { job.process?.kill(signal); } catch { /* gone */ } }
  }

  /** Listen to a job's new output and its end. Returns the unsubscribe, or undefined for an unknown job. */
  subscribe(id: string, listener: (event: JobEvent) => void): (() => void) | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    job.listeners.add(listener);
    return () => { job.listeners.delete(listener); };
  }

  private output(job: Job, stream: "stdout" | "stderr", text: string): void {
    const parts = (job.partial[stream] + text).replace(/\r\n?/g, "\n").split("\n");
    let rest = parts.pop() ?? "";
    // A line that never ends is flushed in pieces, so the buffer stays bounded.
    while (rest.length > JOB_LIMITS.lineChars) { parts.push(rest.slice(0, JOB_LIMITS.lineChars)); rest = rest.slice(JOB_LIMITS.lineChars); }
    job.partial[stream] = rest;
    const lines = parts.map(cleanLine);
    if (lines.length) { this.append(job, lines); this.saveSoon(); }
  }

  private append(job: Job, lines: string[]): void {
    for (const line of lines) {
      const runId = SAVED.exec(line)?.[1];
      if (runId) job.view.runId = runId;
      // Only a refusal for want of a sandbox (or an evals opt-in) offers the retry without isolation; lines that merely mention the flag do not.
      if (NEEDS_UNSAFE.test(line) && !job.view.unsafeNoIsolation) job.view.needsUnsafe = true;
      job.lines.push(line); job.bytes += Buffer.byteLength(line) + 1;
    }
    while (job.bytes > JOB_LIMITS.logBytes && job.lines.length > 1) { job.bytes -= Buffer.byteLength(job.lines.shift()!) + 1; job.truncated = true; }
    this.emit(job, { type: "output", lines });
  }

  private finish(job: Job, code: number | null, signal: NodeJS.Signals | null, failed = false): void {
    if (job.view.status !== "running") return;
    const tail = [job.partial.stdout, job.partial.stderr].filter(Boolean).map(cleanLine);
    job.partial = { stdout: "", stderr: "" };
    if (tail.length) this.append(job, tail);
    if (job.killTimer) clearTimeout(job.killTimer);
    if (!job.view.runId) {
      const created = [...runIds(job.runsDir)].filter(id => !job.before.has(id)).sort();
      if (created.length) job.view.runId = created.at(-1)!;
    }
    // A proof job saves no run: exit 1 is a recorded result that did not move the proof where asked, 2 a refusal.
    job.view.status = failed ? "error" : jobStatus(code, signal, job.view.kind === "proof" ? (code === 1 ? job.view.proof?.id : undefined) : job.view.runId, job.cancelled);
    if (job.view.status === "passed" || job.view.status === "cancelled") delete job.view.needsUnsafe;
    if (code !== null) job.view.exitCode = code;
    job.view.endedAt = (this.options.now ?? (() => new Date()))().toISOString();
    job.process = undefined;
    this.emit(job, { type: "end", job: { ...job.view } });
    job.listeners.clear();
    this.prune();
    this.save();
  }

  private emit(job: Job, event: JobEvent): void {
    for (const listener of [...job.listeners]) { try { listener(event); } catch { /* a closed stream */ } }
  }

  /** Oldest finished jobs go first; running ones are never dropped. */
  private prune(): void {
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= JOB_LIMITS.kept) return;
      if (job.view.status !== "running") this.jobs.delete(id);
    }
  }

  /** The console stopping (signal or exit) stops the jobs too; children also stop by themselves when this process is gone. */
  private hookShutdown(): void {
    if (this.hooked) return;
    this.hooked = true;
    process.once("exit", () => { this.stopAll("SIGKILL"); this.save(); });
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => this.stopAll("SIGTERM"));
  }
}

/** Throws when a proof job's fields are not what the routes accept. */
export function checkProofJob(proof: ProofJob): void {
  if (proof.action !== "reproduce" && proof.action !== "verify") throw new Error("proof.action must be reproduce or verify.");
  if (typeof proof.id !== "string" || !PROOF_JOB_ID.test(proof.id)) throw new Error("proof.id must be a proof id.");
  if ((proof.run === undefined) !== (proof.result === undefined)) throw new Error("proof.run and proof.result go together.");
  if (proof.run !== undefined && (proof.action !== "reproduce" || typeof proof.run !== "string" || !RUN_ID.test(proof.run))) throw new Error("proof.run must be a run id, for reproduce.");
  if (proof.result !== undefined && (typeof proof.result !== "string" || !RESULT_KEY.test(proof.result))) throw new Error("proof.result must be a result key.");
  if (proof.control !== undefined && typeof proof.control !== "boolean") throw new Error("proof.control must be true or false.");
}

/** The argv of a proof job: fixed flags, values in `--flag=value` form so none can read as an option. */
export function proofArgs(proof: ProofJob, configFile: string, unsafeNoIsolation = false): string[] {
  const start = proof.run !== undefined && proof.result !== undefined;
  // Agent, command and script targets replay in the sandbox, as in a run; --unsafe-no-isolation only when the caller sent it as true.
  return ["redteam", "proof", proof.action, ...(start ? [] : [proof.id]), `--config=${configFile}`, ...(start ? [`--run=${proof.run}`, `--result=${proof.result}`] : []), ...(proof.control ? ["--control"] : []), ...(unsafeNoIsolation ? ["--unsafe-no-isolation"] : [])];
}

/** A saved job as read back from jobs.json: every field checked, text cleaned again (the file sits in the project folder). */
function savedJob(raw: unknown): { view: JobView; lines: string[]; truncated: boolean } | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const statuses: readonly string[] = ["running", "passed", "failed", "inconclusive", "error", "cancelled"];
  if (typeof r["id"] !== "string" || !JOB_ID.test(r["id"]) || (r["kind"] !== "run" && r["kind"] !== "evals" && r["kind"] !== "proof" && r["kind"] !== "traces") || typeof r["status"] !== "string" || !statuses.includes(r["status"])) return undefined;
  if (typeof r["config"] !== "string" || !r["config"] || typeof r["startedAt"] !== "string" || !ISO.test(r["startedAt"])) return undefined;
  const view: JobView = { id: r["id"], kind: r["kind"], status: r["status"] as JobStatus, config: clip(r["config"], 1024), startedAt: r["startedAt"], unsafeNoIsolation: r["unsafeNoIsolation"] === true };
  if (typeof r["endedAt"] === "string" && ISO.test(r["endedAt"])) view.endedAt = r["endedAt"];
  if (typeof r["exitCode"] === "number" && Number.isInteger(r["exitCode"])) view.exitCode = r["exitCode"];
  if (typeof r["runId"] === "string" && RUN_ID.test(r["runId"])) view.runId = r["runId"];
  if (r["needsUnsafe"] === true) view.needsUnsafe = true;
  if (typeof r["onlyFailed"] === "string" && (r["onlyFailed"] === ONLY_FAILED_PREVIOUS || RUN_ID.test(r["onlyFailed"]))) view.onlyFailed = r["onlyFailed"];
  if (validSuggestionCount(view.kind, r["suggestPrompts"])) view.suggestPrompts = r["suggestPrompts"];
  if (typeof r["resume"] === "string" && RUN_ID.test(r["resume"])) view.resume = r["resume"];
  if (view.kind === "proof") {
    const proof = r["proof"] as Record<string, unknown> | undefined;
    try { if (!proof || typeof proof !== "object") return undefined; const read = { action: proof["action"], id: proof["id"], ...(proof["run"] !== undefined ? { run: proof["run"] } : {}), ...(proof["result"] !== undefined ? { result: proof["result"] } : {}), ...(proof["control"] === true ? { control: true } : {}) } as ProofJob; checkProofJob(read); view.proof = read; } catch { return undefined; }
  }
  if (typeof r["team"] === "string" && TEAM.test(r["team"])) view.team = r["team"];
  else if (r["team"] !== undefined) return undefined; // An owner that cannot be read must not turn into "shared".
  if (typeof r["reason"] === "string" && r["reason"]) view.reason = cleanLine(r["reason"]).slice(0, 200);
  const lines = Array.isArray(r["log"]) ? r["log"].filter((line): line is string => typeof line === "string").map(cleanLine) : [];
  return { view, lines, truncated: r["truncated"] === true };
}

/** The last lines of a log that fit in `max` bytes; true when lines were dropped. */
function tail(lines: readonly string[], max: number): { lines: string[]; dropped: boolean } {
  const out: string[] = []; let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const size = Buffer.byteLength(lines[i]!) + 1;
    if (bytes + size > max) return { lines: out.reverse(), dropped: true };
    out.push(lines[i]!); bytes += size;
  }
  return { lines: out.reverse(), dropped: false };
}

/** A config the jobs may start: a regular .yaml or .yml file. Returns why not, or undefined when it may. */
export function configProblem(configPath: string): string | undefined {
  let stat;
  try { stat = lstatSync(configPath); } catch { return `${basename(configPath)} does not exist.`; }
  if (stat.isSymbolicLink() || !stat.isFile()) return `${basename(configPath)} is not a regular file.`;
  if (!/\.ya?ml$/i.test(configPath)) return "config must end in .yaml or .yml.";
  return undefined;
}

/** The kind the console offers for a config: evals when it has a top-level `evals:` block, else run. */
export function configKind(text: string): "run" | "evals" {
  return /^evals\s*:/m.test(text) ? "evals" : "run";
}

/** Whether a config names a trace store to pull from (`tracing.pull`), which `redteam traces score --pull` needs. Unparsable text: false. */
export function configPulls(text: string): boolean {
  if (!/^tracing\s*:/m.test(text)) return false;
  try {
    const raw = parseYaml(text, { maxAliasCount: 20 }) as unknown;
    const tracing = typeof raw === "object" && raw !== null ? (raw as { tracing?: unknown }).tracing : undefined;
    const pull = typeof tracing === "object" && tracing !== null ? (tracing as { pull?: unknown }).pull : undefined;
    return typeof pull === "object" && pull !== null && !Array.isArray(pull);
  } catch { return false; }
}
