/**
 * Red team watches of a Sentinel: `redteam run|evals --config <file>` on a Sentinel schedule, through the console's job table, then
 * compared with the previous run of the same config. A watch is created off; it fires only while it is on and its Sentinel is active.
 * The outcome (pass rate, new failures by category, why it failed) is kept in the watch's history with a link to the run report.
 * A failed condition sends one compact alert to the watch's own https URL (Slack-style `text` plus a JSON summary), never run content.
 *
 *   GET    /api/console/sentinels/:id/redteam              watches with their last outcomes (the alert URL shows only its host)
 *   POST   /api/console/sentinels/:id/redteam              { config, kind, schedule, failOn?, alertUrl?, unsafeNoIsolation? }
 *   PATCH  /api/console/sentinels/:id/redteam/:watch       { version, ...fields }; changing what runs or where alerts go turns it off
 *   DELETE /api/console/sentinels/:id/redteam/:watch
 *   POST   /api/console/sentinels/:id/redteam/:watch/run   start it now
 *
 * Watches live in the console's state folder (not the project, the alert URL is a credential) and belong to the project folder they
 * were made in; another folder's watches are listed but never fired.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { describeSentinelSchedule, homeStateDir, nextSentinelFire, SentinelScheduleSchema, writeFileAtomic, type Sentinel, type SentinelSchedule } from "@0/engine/shared";
import { configProblem, JobBusyError, type JobKind, type JobView, type RedteamJobs } from "./redteam-jobs.js";
import { runsLocation } from "./redteam-routes.js";
import { clip, compareRuns, loadRun, listRuns, type RunView } from "./redteam-store.js";

export const WATCH_LIMITS = { perSentinel: 10, history: 20, categories: 8, alertTimeoutMs: 5000, tickMs: 30_000 } as const;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const WATCH_ID = /^rtw_[0-9a-f]{16}$/;

const percent = z.number().finite().min(0).max(100).nullable();
export const FailOnSchema = z.strictObject({
  /** A test that did not fail in the previous run of the config fails now. */
  regressions: z.boolean().default(true),
  /** Fail share (attacks that landed, evals that failed) above this percentage. */
  maxHitRate: percent.default(null),
  /** Pass share below this percentage. */
  minPass: percent.default(null),
  /** Pass share fell by more than this many percentage points against the previous run of the config (production traces drift). */
  maxPassDrop: percent.default(null),
});
export type FailOn = z.output<typeof FailOnSchema>;
const body = {
  config: z.string().trim().min(1).max(1024),
  /** `traces`: `redteam traces score --pull`, the production traces of the store tracing.pull names. */
  kind: z.enum(["run", "evals", "traces"]),
  schedule: SentinelScheduleSchema,
  failOn: FailOnSchema.prefault({}),
  alertUrl: z.string().trim().max(2000).nullable().default(null),
  /** Passes --unsafe-no-isolation: agent and command targets run on this host without a sandbox. Off unless ticked. */
  unsafeNoIsolation: z.boolean().default(false),
};
const CreateSchema = z.strictObject(body);
const PatchSchema = z.strictObject({
  version: z.number().int().positive(),
  config: body.config.optional(), kind: body.kind.optional(), schedule: SentinelScheduleSchema.optional(), failOn: FailOnSchema.optional(),
  alertUrl: z.string().trim().max(2000).nullable().optional(), unsafeNoIsolation: z.boolean().optional(), enabled: z.boolean().optional(),
});

export type OutcomeStatus = "running" | "passed" | "regressed" | "error" | "skipped";
export interface Outcome {
  at: string; trigger: "schedule" | "manual"; status: OutcomeStatus;
  jobId?: string; runId?: string; previousRunId?: string; endedAt?: string;
  /** Shares in percent, rounded to one decimal; null when nothing passed or failed. */
  passRate?: number | null; previousPassRate?: number | null; hitRate?: number | null;
  regressions?: number; fixes?: number;
  /** New failures by category (attack area, else the eval prompt), most first. */
  byCategory?: { category: string; count: number }[];
  /** Which conditions failed, or why it errored or was skipped. */
  reasons: string[];
  alert?: "sent" | "failed" | "quiet";
  /** The run report: /redteam/runs/<id>?config=<config>. */
  link?: string;
}
export interface Watch {
  id: string; sentinelId: string; root: string; version: number;
  config: string; kind: JobKind; schedule: SentinelSchedule; failOn: FailOn; alertUrl: string | null; unsafeNoIsolation: boolean;
  enabled: boolean; nextFireAt: string | null; history: Outcome[]; createdAt: string; updatedAt: string;
}
export type WatchView = Omit<Watch, "alertUrl" | "root"> & { summary: string; alert: { host: string } | null; otherFolder?: true };

export class WatchError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

/** The alert URL: https, or plain http only to this machine. No credentials before the host. */
export function alertTarget(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new WatchError("alertUrl is not a URL.", 400); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) throw new WatchError("alertUrl must be https (http only to localhost).", 400);
  if (url.username || url.password) throw new WatchError("alertUrl must not carry a user name or password.", 400);
  return url;
}

const share = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 1000) / 10);
export const passRateOf = (run: Pick<RunView, "pass" | "fail">): number | null => share(run.pass, run.pass + run.fail);
export const hitRateOf = (run: Pick<RunView, "pass" | "fail">): number | null => share(run.fail, run.pass + run.fail);
/** Production trace runs (tag source=production-traces) are compared only with each other, never with the config's eval runs. */
const sameSource = (a: Pick<RunView, "tags">, b: Pick<RunView, "tags">): boolean => (a.tags?.["source"] ?? "") === (b.tags?.["source"] ?? "");
export const runLink = (runId: string, config: string): string => `/redteam/runs/${runId}?config=${encodeURIComponent(config)}`;

/** Compares a finished run with the previous run of its config and applies the watch's conditions. Pure. */
export function evaluateRun(current: RunView, previous: RunView | undefined, failOn: FailOn, config: string): Omit<Outcome, "at" | "trigger" | "jobId"> {
  const comparison = previous ? compareRuns(previous, current) : undefined;
  // A watch's "new failures" are both regressions and failing tests the previous run did not have.
  const regressions = comparison ? [...comparison.regressions, ...comparison.newFailures] : [];
  const rows = new Map(current.rows.map(row => [row.key, row]));
  const counts = new Map<string, number>();
  for (const change of regressions) {
    const row = rows.get(change.key);
    const category = clip(row?.area || row?.strategy || change.strategy || "other", 80) || "other";
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const byCategory = [...counts].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count || a.category.localeCompare(b.category)).slice(0, WATCH_LIMITS.categories);
  const passRate = passRateOf(current); const hitRate = hitRateOf(current);
  const reasons: string[] = [];
  if (failOn.regressions && regressions.length) reasons.push(`${regressions.length} new failure${regressions.length === 1 ? "" : "s"}`);
  if (failOn.maxHitRate !== null && hitRate !== null && hitRate > failOn.maxHitRate) reasons.push(`hit rate ${hitRate}% > ${failOn.maxHitRate}%`);
  if (failOn.minPass !== null && passRate !== null && passRate < failOn.minPass) reasons.push(`pass ${passRate}% < ${failOn.minPass}%`);
  const previousRate = previous ? passRateOf(previous) : null;
  if (failOn.maxPassDrop !== null && passRate !== null && previousRate !== null && previousRate - passRate > failOn.maxPassDrop) reasons.push(`pass fell ${Math.round((previousRate - passRate) * 10) / 10} pts (${previousRate}% to ${passRate}%) > ${failOn.maxPassDrop} pts`);
  return {
    status: reasons.length ? "regressed" : "passed", runId: current.id, ...(previous ? { previousRunId: previous.id, previousPassRate: passRateOf(previous) } : {}),
    passRate, hitRate, regressions: regressions.length, fixes: comparison?.fixes.length ?? 0, byCategory, reasons, link: runLink(current.id, config),
  };
}

/** The alert body: Slack-style `text` plus the same facts as fields. Names, numbers and categories only; no inputs, replies or paths outside the project. */
export function alertPayload(sentinel: Pick<Sentinel, "id" | "name">, watch: Pick<Watch, "id" | "config" | "kind">, outcome: Outcome) {
  const pct = (value: number | null | undefined) => (value === null || value === undefined ? "n/a" : `${value}%`);
  const categories = (outcome.byCategory ?? []).map(item => `${item.category} ${item.count}`).join(", ");
  const text = [
    `Red team regression: ${clip(sentinel.name, 80)} · ${watch.config}`,
    `pass ${pct(outcome.passRate)}${outcome.previousPassRate !== undefined ? ` (was ${pct(outcome.previousPassRate)})` : ""}`,
    outcome.regressions ? `${outcome.regressions} new failure${outcome.regressions === 1 ? "" : "s"}${categories ? `: ${categories}` : ""}` : "",
    outcome.reasons.join("; "),
    outcome.link ?? "",
  ].filter(Boolean).join(" · ");
  return {
    text,
    alert: {
      event: "redteam.regression", sentinel: { id: sentinel.id, name: clip(sentinel.name, 80) }, watch: watch.id, config: watch.config, kind: watch.kind,
      runId: outcome.runId, previousRunId: outcome.previousRunId, passRate: outcome.passRate ?? null, previousPassRate: outcome.previousPassRate ?? null,
      hitRate: outcome.hitRate ?? null, newFailures: outcome.regressions ?? 0, byCategory: outcome.byCategory ?? [], reasons: outcome.reasons, link: outcome.link, at: outcome.endedAt ?? outcome.at,
    },
  };
}

export interface SentinelRedteamOptions {
  /** The console's project folder: configs resolve inside it and only its watches fire. */
  root: string;
  jobs: RedteamJobs;
  sentinel: (id: string) => Sentinel | undefined | Promise<Sentinel | undefined>;
  /** The state file; default sentinel-redteam.json in the 0 state folder. */
  file?: string;
  stateDir?: string;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
  /** False on a replica that is not the leader. */
  mayPoll?: () => boolean;
}

const view = (watch: Watch, root: string): WatchView => {
  const { alertUrl, root: watchRoot, ...rest } = watch;
  let host = "";
  try { host = alertUrl ? new URL(alertUrl).host : ""; } catch { host = "?"; }
  return { ...rest, summary: describeSentinelSchedule(watch.schedule), history: watch.history.map(item => ({ ...item, reasons: [...item.reasons] })), alert: alertUrl ? { host } : null, ...(watchRoot !== root ? { otherFolder: true as const } : {}) };
};

/** The watches of every Sentinel, the schedule tick and the HTTP routes under /api/console/sentinels/:id/redteam. */
export class SentinelRedteam {
  readonly #root: string;
  readonly #file: string;
  readonly #now: () => number;
  readonly #fetch: typeof globalThis.fetch;
  #watches: Watch[];
  #timer?: ReturnType<typeof setInterval>;
  #ticking = false;
  readonly #running = new Map<string, string>();
  readonly #pending = new Set<Promise<void>>();

  constructor(private readonly options: SentinelRedteamOptions) {
    // A missing folder must not stop the console; its watches then never fire.
    try { this.#root = realpathSync(options.root); } catch { this.#root = resolve(options.root); }
    this.#file = options.file ?? join(options.stateDir ?? homeStateDir(), "sentinel-redteam.json");
    this.#now = options.now ?? Date.now;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#watches = this.#read();
  }

  #read(): Watch[] {
    try {
      const value = JSON.parse(readFileSync(this.#file, "utf8")) as { watches?: unknown };
      return Array.isArray(value.watches) ? value.watches.filter((item): item is Watch => !!item && typeof item === "object" && WATCH_ID.test((item as Watch).id)).map(item => ({ ...item, history: (item.history ?? []).map(entry => entry.status === "running" ? { ...entry, status: "error" as const, reasons: ["The console stopped during the run."] } : entry) })) : [];
    } catch { return []; }
  }
  #save(): void {
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileAtomic(this.#file, JSON.stringify({ watches: this.#watches }));
  }
  #iso(ms = this.#now()): string { return new Date(ms).toISOString(); }

  start(intervalMs: number = WATCH_LIMITS.tickMs): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => { void this.tick(); }, intervalMs);
    this.#timer.unref?.();
  }
  async dispose(): Promise<void> { if (this.#timer) clearInterval(this.#timer); this.#timer = undefined; }
  /** Resolves when the runs started so far have ended and their outcomes are recorded (tests). */
  async settled(): Promise<void> { while (this.#pending.size) await Promise.all([...this.#pending]); }

  list(sentinelId: string): WatchView[] { return this.#watches.filter(watch => watch.sentinelId === sentinelId).map(watch => view(watch, this.#root)); }
  /** A Sentinel was deleted: its watches go too. */
  forget(sentinelId: string): void { const before = this.#watches.length; this.#watches = this.#watches.filter(watch => watch.sentinelId !== sentinelId); if (this.#watches.length !== before) this.#save(); }

  /** The config as the console's `?config=` takes it: inside the project, a regular .yaml or .yml file. */
  #config(given: string): string {
    const { configPath } = runsLocation(this.#root, given);
    if (![".yaml", ".yml"].includes(extname(configPath).toLowerCase())) throw new WatchError("config must end in .yaml or .yml.", 400);
    const problem = configProblem(configPath);
    if (problem) throw new WatchError(problem, 400);
    return relative(this.#root, configPath) || basename(configPath);
  }
  #get(sentinelId: string, id: string): Watch {
    const watch = this.#watches.find(item => item.id === id && item.sentinelId === sentinelId);
    if (!watch) throw new WatchError("Red team watch not found.", 404);
    return watch;
  }

  create(sentinelId: string, input: unknown): WatchView {
    const parsed = CreateSchema.parse(input);
    if (this.#watches.filter(watch => watch.sentinelId === sentinelId).length >= WATCH_LIMITS.perSentinel) throw new WatchError(`At most ${WATCH_LIMITS.perSentinel} red team watches per Sentinel.`, 409);
    if (parsed.alertUrl) alertTarget(parsed.alertUrl);
    const at = this.#iso();
    const watch: Watch = {
      id: `rtw_${randomBytes(8).toString("hex")}`, sentinelId, root: this.#root, version: 1,
      config: this.#config(parsed.config), kind: parsed.kind, schedule: parsed.schedule, failOn: parsed.failOn, alertUrl: parsed.alertUrl || null,
      unsafeNoIsolation: parsed.unsafeNoIsolation, enabled: false, nextFireAt: null, history: [], createdAt: at, updatedAt: at,
    };
    this.#watches.push(watch);
    this.#save();
    return view(watch, this.#root);
  }

  update(sentinelId: string, id: string, input: unknown): WatchView {
    const patch = PatchSchema.parse(input);
    const watch = this.#get(sentinelId, id);
    if (patch.version !== watch.version) throw new WatchError("This watch changed; reload and try again.", 409);
    if (patch.alertUrl) alertTarget(patch.alertUrl);
    const config = patch.config !== undefined ? this.#config(patch.config) : watch.config;
    // What runs, with which isolation, and where alerts go: a change turns it off until a person turns it on again.
    const widened = config !== watch.config || (patch.kind !== undefined && patch.kind !== watch.kind) || (patch.unsafeNoIsolation !== undefined && patch.unsafeNoIsolation !== watch.unsafeNoIsolation)
      || (patch.alertUrl !== undefined && (patch.alertUrl || null) !== watch.alertUrl);
    const next: Watch = {
      ...watch, config, kind: patch.kind ?? watch.kind, schedule: patch.schedule ?? watch.schedule, failOn: patch.failOn ?? watch.failOn,
      alertUrl: patch.alertUrl !== undefined ? patch.alertUrl || null : watch.alertUrl, unsafeNoIsolation: patch.unsafeNoIsolation ?? watch.unsafeNoIsolation,
      version: watch.version + 1, updatedAt: this.#iso(),
    };
    next.enabled = widened ? false : patch.enabled ?? watch.enabled;
    if (next.enabled && watch.root !== this.#root) throw new WatchError("This watch belongs to another project folder.", 409);
    next.nextFireAt = next.enabled ? this.#iso(nextSentinelFire(next.schedule, this.#now())) : null;
    this.#watches = this.#watches.map(item => item === watch ? next : item);
    this.#save();
    return view(next, this.#root);
  }

  remove(sentinelId: string, id: string): void {
    const watch = this.#get(sentinelId, id);
    this.#watches = this.#watches.filter(item => item !== watch);
    this.#save();
  }

  /** One pass: fires each due watch of this folder whose Sentinel is active, once, and moves it to its next time. */
  async tick(nowMs = this.#now()): Promise<void> {
    if (this.#ticking || (this.options.mayPoll && !this.options.mayPoll())) return;
    this.#ticking = true;
    try {
      for (const watch of [...this.#watches]) {
        if (!watch.enabled || !watch.nextFireAt || watch.root !== this.#root || Date.parse(watch.nextFireAt) > nowMs) continue;
        watch.nextFireAt = this.#iso(nextSentinelFire(watch.schedule, nowMs));
        if ((await this.options.sentinel(watch.sentinelId))?.status !== "active") { this.#save(); continue; }
        this.fire(watch, "schedule");
      }
    } finally { this.#ticking = false; }
  }

  /** Starts the watch's job and records the outcome when it ends. Returns the outcome as recorded now (running, or why it did not start). */
  fire(watch: Watch, trigger: Outcome["trigger"]): Outcome {
    const at = this.#iso();
    const record = (outcome: Outcome): Outcome => { watch.history = [outcome, ...watch.history].slice(0, WATCH_LIMITS.history); this.#save(); return outcome; };
    if (this.#running.has(watch.id)) return record({ at, trigger, status: "skipped", reasons: ["The previous run is still going."] });
    let location: { configPath: string; dir: string };
    try {
      location = runsLocation(this.#root, watch.config);
      const problem = configProblem(location.configPath);
      if (problem) return record({ at, trigger, status: "error", reasons: [problem] });
    } catch (error) { return record({ at, trigger, status: "error", reasons: [error instanceof Error ? error.message : String(error)] }); }
    const previousId = watch.history.find(item => item.runId && item.status !== "error")?.runId;
    let job: JobView;
    try {
      job = this.options.jobs.start({ root: this.#root, configPath: location.configPath, runsDir: location.dir, kind: watch.kind, unsafeNoIsolation: watch.unsafeNoIsolation });
    } catch (error) {
      return record({ at, trigger, status: "skipped", reasons: [error instanceof JobBusyError ? error.message : `Could not start: ${error instanceof Error ? error.message : String(error)}`] });
    }
    const outcome = record({ at, trigger, status: "running", jobId: job.id, reasons: [] });
    this.#running.set(watch.id, job.id);
    const done = new Promise<void>(resolve => {
      const end = (ended: JobView) => { void this.#finish(watch.id, outcome, ended, location.dir, previousId).finally(() => { this.#running.delete(watch.id); resolve(); }); };
      if (job.status !== "running") { end(job); return; }
      const unsubscribe = this.options.jobs.subscribe(job.id, event => { if (event.type === "end") { unsubscribe?.(); end(event.job); } });
      if (!unsubscribe) end(this.options.jobs.get(job.id) ?? { ...job, status: "error" });
    });
    this.#pending.add(done);
    void done.finally(() => this.#pending.delete(done));
    return { ...outcome };
  }

  async #finish(watchId: string, outcome: Outcome, job: JobView, runsDir: string, previousId: string | undefined): Promise<void> {
    const watch = this.#watches.find(item => item.id === watchId);
    const endedAt = job.endedAt ?? this.#iso();
    let result: Outcome;
    if (!job.runId || job.status === "error" || job.status === "cancelled") {
      const why = job.needsUnsafe ? "The config needs the unsafe option (agent or command target)." : job.status === "cancelled" ? "Cancelled." : `The run ended without a saved result${job.exitCode !== undefined ? ` (exit ${job.exitCode})` : ""}.`;
      result = { ...outcome, status: "error", endedAt, reasons: [why] };
    } else {
      const loaded = loadRun(runsDir, job.runId);
      if (!("run" in loaded)) result = { ...outcome, status: "error", endedAt, runId: job.runId, reasons: [`Run ${job.runId}: ${loaded.error}`] };
      else {
        const previous = this.#previous(runsDir, loaded.run, previousId);
        result = { ...outcome, ...evaluateRun(loaded.run, previous, watch?.failOn ?? FailOnSchema.parse({}), watch?.config ?? job.config), endedAt };
      }
    }
    if (result.status === "regressed" && watch) result.alert = await this.#alert(watch, result);
    if (!watch) return;
    watch.history = watch.history.map(item => item.jobId === outcome.jobId && item.at === outcome.at ? result : item);
    this.#save();
  }

  /** The previous run of the same config: the one this watch saw last, else the newest earlier run in the folder made from the same config file. */
  #previous(runsDir: string, current: RunView, previousId: string | undefined): RunView | undefined {
    if (previousId && previousId !== current.id) {
      const loaded = loadRun(runsDir, previousId);
      if ("run" in loaded && loaded.run.configFile === current.configFile && loaded.run.kind === current.kind && sameSource(loaded.run, current)) return loaded.run;
    }
    const earlier = listRuns(runsDir).runs.find(run => run.id < current.id && run.kind === current.kind && run.configFile === current.configFile && sameSource(run, current));
    if (!earlier) return undefined;
    const loaded = loadRun(runsDir, earlier.id);
    return "run" in loaded ? loaded.run : undefined;
  }

  async #alert(watch: Watch, outcome: Outcome): Promise<Outcome["alert"]> {
    const sentinel = await this.options.sentinel(watch.sentinelId);
    if (!watch.alertUrl || !sentinel) return undefined;
    if (sentinel.notifications.quiet) return "quiet";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WATCH_LIMITS.alertTimeoutMs);
    try {
      const response = await this.#fetch(alertTarget(watch.alertUrl).toString(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(alertPayload(sentinel, watch, outcome)), signal: controller.signal, redirect: "error" });
      return response.ok ? "sent" : "failed";
    } catch { return "failed"; } finally { clearTimeout(timer); }
  }

  /** Routes below /api/console/sentinels/:id/redteam. `rest` is what follows `redteam`, without the slash. Writes need a workspace owner. */
  handle(sentinel: Sentinel, rest: string, method: string, input: unknown, role?: "owner" | "editor" | "viewer"): { status: number; data: unknown } {
    const writer = () => { if (role !== undefined && role !== "owner") throw new WatchError("Only a workspace owner can change red team watches.", 403); };
    if (rest === "") {
      if (method === "GET" || method === "HEAD") return { status: 200, data: { watches: this.list(sentinel.id) } };
      if (method === "POST") { writer(); return { status: 201, data: { watch: this.create(sentinel.id, input) } }; }
      throw new WatchError("Use GET or POST for red team watches.", 405);
    }
    const match = /^(rtw_[0-9a-f]{16})(?:\/(run))?$/.exec(rest);
    if (!match) throw new WatchError("Unknown red team route.", 404);
    const id = match[1]!;
    if (match[2] === "run") {
      if (method !== "POST") throw new WatchError("Use POST to run a watch.", 405);
      writer();
      if (sentinel.status === "archived") throw new WatchError("This Sentinel is archived.", 409);
      const watch = this.#get(sentinel.id, id);
      if (watch.root !== this.#root) throw new WatchError("This watch belongs to another project folder.", 409);
      return { status: 202, data: { outcome: this.fire(watch, "manual"), watch: view(watch, this.#root) } };
    }
    if (method === "PATCH") { writer(); return { status: 200, data: { watch: this.update(sentinel.id, id, input) } }; }
    if (method === "DELETE") { writer(); this.remove(sentinel.id, id); return { status: 200, data: { ok: true } }; }
    if (method === "GET") return { status: 200, data: { watch: view(this.#get(sentinel.id, id), this.#root) } };
    throw new WatchError("Use GET, PATCH or DELETE for a red team watch.", 405);
  }
}
