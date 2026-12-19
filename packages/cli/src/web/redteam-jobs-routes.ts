/**
 * Red team jobs routes of the web console (/api/redteam/jobs/...): start, list, watch and cancel `redteam run` and
 * `redteam evals` on a config inside the project folder. Starting and cancelling spawn or signal processes, so they sit
 * behind the same guards as every console write and the owner-only rows of the route permission table.
 *
 *   GET  /api/redteam/jobs[?config=]       jobs, newest first, plus the kind the config offers
 *   POST /api/redteam/jobs                 { config?, kind, unsafeNoIsolation?, onlyFailed?, resume? } -> 202 job, 409 when busy
 *                                          onlyFailed ("previous" or a run id) and resume (a run id) are for kind run only;
 *                                          kind traces (`redteam traces score --pull`) needs a config with tracing.pull
 *   GET  /api/redteam/jobs/:id             one job with its output tail
 *   GET  /api/redteam/jobs/:id/events      Server-Sent Events: snapshot, output, end
 *   POST /api/redteam/jobs/:id/cancel      SIGTERM, then SIGKILL after 5 s
 *
 * Kind proof runs `redteam proof reproduce|verify` for one red-team finding: { kind: "proof", proof: { action, id } } for an existing
 * proof, or { kind: "proof", proof: { action: "reproduce", run, result } } to start one (the id is worked out here and returned).
 *
 * The table is kept in `.redteam/jobs.json` of the project folder (see redteam-jobs.ts).
 */
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { WebRequestError, json, readJsonObject } from "./dashboard-http.js";
import { basename, join } from "node:path";
import { proofIdOf, proofsDirOf } from "@0/engine";
import { validSuggestionCount, checkProofJob, configKind, configProblem, configPulls, JobBusyError, ONLY_FAILED_PREVIOUS, RedteamJobs, type JobEvent, type ProofJob } from "./redteam-jobs.js";
import { resolveInProject, runsLocation, type RedteamRouteContext } from "./redteam-routes.js";
import { failedCheckCounts } from "../commands/eval-feedback.js";
import { RUN_ID, checkFile, parseRun } from "./redteam-store.js";
import { configTeam, configVisible, memberTeamsOf, teamVisible } from "./redteam-teams.js";

const JOB_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const BODY_KEYS = new Set(["config", "kind", "unsafeNoIsolation", "onlyFailed", "resume", "proof", "suggestPrompts", "suggestFromRun"]);
const MAX_BODY_BYTES = 4 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;
const HEARTBEAT_MS = 15_000;

/** The route context plus the test seams for the jobs: an own job table (with a fake spawner) and the heartbeat period. */
export interface RedteamJobsContext extends RedteamRouteContext { jobs?: RedteamJobs; heartbeatMs?: number }

/** The console's one job table. */
export const consoleJobs = new RedteamJobs();

/** The config's path, whether it exists, the kind it offers and whether it pulls production traces (`tracing.pull`, for kind traces). */
function offered(root: string, config: string | null): { path: string; exists: boolean; kind: "run" | "evals"; pull: boolean } {
  const { configPath } = runsLocation(root, config);
  if (configProblem(configPath)) return { path: configPath, exists: false, kind: "run", pull: false };
  let text = "";
  try { text = readFileSync(configPath, "utf8").slice(0, MAX_CONFIG_BYTES); } catch { /* unreadable: the run says why */ }
  return { path: configPath, exists: true, kind: configKind(text), pull: configPulls(text) };
}

function events(req: IncomingMessage, res: ServerResponse, jobs: RedteamJobs, id: string, heartbeatMs: number): void {
  const job = jobs.get(id);
  if (!job) { json(res, 404, { error: "No such job." }); return; }
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "Connection": "keep-alive", "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff" });
  res.flushHeaders?.();
  const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  const cleanup = (end: boolean) => {
    if (closed) return;
    closed = true; unsubscribe?.();
    if (timer) clearInterval(timer);
    req.removeListener("aborted", onDisconnect); res.removeListener("close", onDisconnect); res.removeListener("error", onDisconnect);
    if (end && !res.writableEnded && !res.destroyed) res.end();
  };
  const onDisconnect = () => cleanup(false);
  const write = (body: string) => { if (closed) return; try { res.write(body); } catch { cleanup(false); } };
  req.on("aborted", onDisconnect); res.on("close", onDisconnect); res.on("error", onDisconnect);
  write(frame("snapshot", job));
  if (job.status !== "running") { const { log: _log, truncated: _truncated, ...view } = job; write(frame("end", view)); cleanup(true); return; }
  unsubscribe = jobs.subscribe(id, (event: JobEvent) => {
    if (event.type === "output") write(frame("output", { lines: event.lines }));
    else { write(frame("end", event.job)); cleanup(true); }
  });
  timer = setInterval(() => write(": ping\n\n"), Math.max(10, heartbeatMs));
  timer.unref?.();
}

/** Points the table at `.redteam/jobs.json` of the project folder. Skipped when that path leaves the folder (a linked .redteam). */
function persistJobs(jobs: RedteamJobs, root: string): void {
  let file: string;
  try { file = resolveInProject(root, join(".redteam", "jobs.json"), "jobs file"); } catch { return; }
  jobs.persist(file);
}

/** `onlyFailed` and `resume` of a start body: checked, and a named run must exist next to the config. */
function rerunOf(body: Record<string, unknown>, kind: string, dir: string): { onlyFailed?: string; resume?: string } {
  const onlyFailed = body["onlyFailed"], resume = body["resume"];
  if (onlyFailed === undefined && resume === undefined) return {};
  if (kind !== "run") throw new WebRequestError("onlyFailed and resume are for kind run.", 400);
  if (onlyFailed !== undefined && resume !== undefined) throw new WebRequestError("onlyFailed and resume are alternatives: send one.", 400);
  if (onlyFailed !== undefined && (typeof onlyFailed !== "string" || (onlyFailed !== ONLY_FAILED_PREVIOUS && !RUN_ID.test(onlyFailed)))) throw new WebRequestError("onlyFailed must be previous or a run id.", 400);
  if (resume !== undefined && (typeof resume !== "string" || !RUN_ID.test(resume))) throw new WebRequestError("resume must be a run id.", 400);
  const id = (resume ?? onlyFailed) as string;
  if (RUN_ID.test(id) && !existsSync(join(dir, `${id}.json`))) throw new WebRequestError(`No run ${id} next to this config.`, 400);
  return onlyFailed !== undefined ? { onlyFailed: onlyFailed as string } : { resume: resume as string };
}

/** `proof` of a start body: checked; a new proof's run must exist, an existing proof's file must. */
function proofOf(body: Record<string, unknown>, kind: string, dir: string, root: string): ProofJob | undefined {
  const raw = body["proof"];
  if (kind !== "proof") { if (raw !== undefined) throw new WebRequestError("proof is for kind proof.", 400); return undefined; }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new WebRequestError("proof must be { action, id } or { action: reproduce, run, result }.", 400);
  const given = raw as Record<string, unknown>;
  const unknown = Object.keys(given).filter(key => !["action", "id", "run", "result", "control"].includes(key));
  if (unknown.length) throw new WebRequestError(`Unknown proof field: ${unknown[0]!.slice(0, 40)}.`, 400);
  const start = given["run"] !== undefined || given["result"] !== undefined;
  const id = start && typeof given["run"] === "string" && typeof given["result"] === "string" ? proofIdOf(given["run"], given["result"]) : given["id"];
  const proof = { action: given["action"], id, ...(start ? { run: given["run"], result: given["result"] } : {}), ...(given["control"] !== undefined ? { control: given["control"] } : {}) } as ProofJob;
  try { checkProofJob(proof); } catch (error) { throw new WebRequestError(error instanceof Error ? error.message : String(error), 400); }
  // The job writes the proof under `.redteam/proofs`: refused when that folder leads out of the project (a linked folder).
  const proofs = resolveInProject(root, proofsDirOf(dir), "proofs directory", { followLeaf: true });
  if (proof.run !== undefined && !existsSync(join(dir, `${proof.run}.json`))) throw new WebRequestError(`No run ${proof.run} next to this config.`, 400);
  if (proof.run === undefined && !existsSync(join(proofs, `${proof.id}.json`))) throw new WebRequestError(`No proof ${proof.id} next to this config.`, 400);
  return proof;
}

/** Answers its own paths and returns true, or returns false for any other path. */
export async function handleRedteamJobsRequest(req: IncomingMessage, res: ServerResponse, url: URL, context: RedteamRouteContext): Promise<boolean> {
  const route = url.pathname.slice("/api/redteam/".length);
  if (route !== "jobs" && !route.startsWith("jobs/")) return false;
  const { jobs = consoleJobs, heartbeatMs = HEARTBEAT_MS } = context as RedteamJobsContext;
  const method = req.method ?? "GET";
  const reading = method === "GET" || method === "HEAD";
  persistJobs(jobs, context.root);
  const teams = memberTeamsOf(context, req);
  // Jobs of another team answer like jobs that do not exist.
  const visibleJob = (id: string) => { const job = jobs.get(id); return job && teamVisible(job.team, teams) ? job : undefined; };

  if (route === "jobs") {
    if (reading) {
      const config = offered(context.root, url.searchParams.get("config"));
      const shown = config.exists && !configVisible(config.path, teams) ? { ...config, exists: false } : config;
      json(res, 200, { jobs: jobs.list().filter(job => teamVisible(job.team, teams)), config: shown });
      return true;
    }
    if (method !== "POST") throw new WebRequestError("Use GET to list jobs or POST to start one.", 405);
    const body = await readJsonObject<Record<string, unknown>>(req, MAX_BODY_BYTES);
    const unknown = Object.keys(body).filter(key => !BODY_KEYS.has(key));
    if (unknown.length) throw new WebRequestError(`Unknown field: ${unknown[0]!.slice(0, 40)}.`, 400);
    if (body["config"] !== undefined && typeof body["config"] !== "string") throw new WebRequestError("config must be a file path.", 400);
    if (body["kind"] !== "run" && body["kind"] !== "evals" && body["kind"] !== "proof" && body["kind"] !== "traces") throw new WebRequestError("kind must be run, evals, proof or traces.", 400);
    const suggestPrompts = body["suggestPrompts"];
    if (suggestPrompts !== undefined && !validSuggestionCount(body["kind"], suggestPrompts)) throw new WebRequestError("suggestPrompts requires an evals job and a whole number from 1 to 10.", 400);
    if (body["unsafeNoIsolation"] !== undefined && typeof body["unsafeNoIsolation"] !== "boolean") throw new WebRequestError("unsafeNoIsolation must be true or false.", 400);
    const { configPath, dir } = runsLocation(context.root, (body["config"] as string | undefined) || null);
    const problem = configProblem(configPath);
    if (problem) throw new WebRequestError(problem, 400);
    const owner = configTeam(configPath);
    if (!configVisible(configPath, teams)) throw new WebRequestError(`${basename(configPath)} does not exist.`, 400);
    // Kind traces re-scores production traces from the store the config pulls from; a config without tracing.pull has nothing to pull.
    if (body["kind"] === "traces" && !offered(context.root, (body["config"] as string | undefined) || null).pull) throw new WebRequestError(`${basename(configPath)} has no tracing.pull block, so there are no production traces to pull; score an export with redteam traces score --file.`, 400);
    let checkCounts: string | undefined;
    if (body["suggestFromRun"] !== undefined) {
      const id = body["suggestFromRun"];
      if (!suggestPrompts || typeof id !== "string" || !RUN_ID.test(id)) throw new WebRequestError("Failure guidance requires an evaluation run ID and a variant count.", 400);
      const unavailable = new WebRequestError("Evaluation unavailable for this config.", 404);
      const file = checkFile(dir, id);
      if (!file.ok) throw unavailable;
      // Check ownership and count from the very same snapshot. No second file read after authorization.
      let text: string, source: ReturnType<typeof parseRun>;
      try { text = readFileSync(file.path, "utf8"); source = parseRun(text, id); } catch { throw unavailable; }
      if (source.kind !== "eval" || !teamVisible(source.team, teams) || !("team" in owner)
        || owner.team !== source.team || source.configFile !== basename(configPath)) throw unavailable;
      checkCounts = failedCheckCounts(JSON.parse(text).results.cells);
      if (!checkCounts) throw new WebRequestError("Guidance needs stable case IDs without dataset row numbers, at least one holdout case and a failed development check.", 400);
    }
    const rerun = rerunOf(body, body["kind"], dir);
    const proof = proofOf(body, body["kind"], dir, context.root);
    try {
      const job = jobs.start({ root: context.root, configPath, runsDir: dir, kind: body["kind"], unsafeNoIsolation: body["unsafeNoIsolation"] === true, ...rerun, ...(checkCounts ? { checkCounts } : {}), ...(suggestPrompts !== undefined ? { suggestPrompts } : {}), ...(proof ? { proof } : {}), ...("team" in owner && owner.team ? { team: owner.team } : {}) });
      json(res, 202, job);
    } catch (error) {
      if (!(error instanceof JobBusyError)) throw error;
      json(res, 409, { error: error.message, ...(error.job ? { job: error.job } : {}) });
    }
    return true;
  }

  const one = /^jobs\/([^/]+)(?:\/(events|cancel))?$/.exec(route);
  if (!one || !JOB_ID.test(one[1]!)) { json(res, 404, { error: "Not found" }); return true; }
  const [, id, action] = one as unknown as [string, string, string | undefined];
  if (action === "cancel") {
    if (method !== "POST") throw new WebRequestError("Use POST to cancel a job.", 405);
    const job = visibleJob(id) ? jobs.cancel(id) : undefined;
    if (!job) { json(res, 404, { error: "No such job." }); return true; }
    json(res, 200, job);
    return true;
  }
  if (!reading) throw new WebRequestError("Use GET to read a job.", 405);
  if (action === "events") { if (!visibleJob(id)) { json(res, 404, { error: "No such job." }); return true; } events(req, res, jobs, id, heartbeatMs); return true; }
  const job = visibleJob(id);
  if (!job) { json(res, 404, { error: "No such job." }); return true; }
  json(res, 200, job);
  return true;
}
