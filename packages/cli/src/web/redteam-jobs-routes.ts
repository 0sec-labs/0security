/**
 * Red team jobs routes of the web console (/api/redteam/jobs/...): start, list, watch and cancel `redteam run` and
 * `redteam evals` on a config inside the project folder. Starting and cancelling spawn or signal processes, so they sit
 * behind the same guards as every console write and the owner-only rows of the route permission table.
 *
 *   GET  /api/redteam/jobs[?config=]       jobs, newest first, plus the kind the config offers
 *   POST /api/redteam/jobs                 { config?, kind, unsafeNoIsolation? } -> 202 job, 409 when busy
 *   GET  /api/redteam/jobs/:id             one job with its output tail
 *   GET  /api/redteam/jobs/:id/events      Server-Sent Events: snapshot, output, end
 *   POST /api/redteam/jobs/:id/cancel      SIGTERM, then SIGKILL after 5 s
 */
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { WebRequestError, json, readJsonObject } from "./dashboard-http.js";
import { configKind, configProblem, JobBusyError, RedteamJobs, type JobEvent } from "./redteam-jobs.js";
import { runsLocation, type RedteamRouteContext } from "./redteam-routes.js";

const JOB_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const BODY_KEYS = new Set(["config", "kind", "unsafeNoIsolation"]);
const MAX_BODY_BYTES = 4 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;
const HEARTBEAT_MS = 15_000;

/** The route context plus the test seams for the jobs: an own job table (with a fake spawner) and the heartbeat period. */
export interface RedteamJobsContext extends RedteamRouteContext { jobs?: RedteamJobs; heartbeatMs?: number }

/** The console's one job table. */
export const consoleJobs = new RedteamJobs();

function offered(root: string, config: string | null): { path: string; exists: boolean; kind: "run" | "evals" } {
  const { configPath } = runsLocation(root, config);
  if (configProblem(configPath)) return { path: configPath, exists: false, kind: "run" };
  let text = "";
  try { text = readFileSync(configPath, "utf8").slice(0, MAX_CONFIG_BYTES); } catch { /* unreadable: the run says why */ }
  return { path: configPath, exists: true, kind: configKind(text) };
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

/** Answers its own paths and returns true, or returns false for any other path. */
export async function handleRedteamJobsRequest(req: IncomingMessage, res: ServerResponse, url: URL, context: RedteamRouteContext): Promise<boolean> {
  const route = url.pathname.slice("/api/redteam/".length);
  if (route !== "jobs" && !route.startsWith("jobs/")) return false;
  const { jobs = consoleJobs, heartbeatMs = HEARTBEAT_MS } = context as RedteamJobsContext;
  const method = req.method ?? "GET";
  const reading = method === "GET" || method === "HEAD";

  if (route === "jobs") {
    if (reading) { json(res, 200, { jobs: jobs.list(), config: offered(context.root, url.searchParams.get("config")) }); return true; }
    if (method !== "POST") throw new WebRequestError("Use GET to list jobs or POST to start one.", 405);
    const body = await readJsonObject<Record<string, unknown>>(req, MAX_BODY_BYTES);
    const unknown = Object.keys(body).filter(key => !BODY_KEYS.has(key));
    if (unknown.length) throw new WebRequestError(`Unknown field: ${unknown[0]!.slice(0, 40)}.`, 400);
    if (body["config"] !== undefined && typeof body["config"] !== "string") throw new WebRequestError("config must be a file path.", 400);
    if (body["kind"] !== "run" && body["kind"] !== "evals") throw new WebRequestError("kind must be run or evals.", 400);
    if (body["unsafeNoIsolation"] !== undefined && typeof body["unsafeNoIsolation"] !== "boolean") throw new WebRequestError("unsafeNoIsolation must be true or false.", 400);
    const { configPath, dir } = runsLocation(context.root, (body["config"] as string | undefined) || null);
    const problem = configProblem(configPath);
    if (problem) throw new WebRequestError(problem, 400);
    try {
      const job = jobs.start({ root: context.root, configPath, runsDir: dir, kind: body["kind"], unsafeNoIsolation: body["unsafeNoIsolation"] === true });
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
    const job = jobs.cancel(id);
    if (!job) { json(res, 404, { error: "No such job." }); return true; }
    json(res, 200, job);
    return true;
  }
  if (!reading) throw new WebRequestError("Use GET to read a job.", 405);
  if (action === "events") { events(req, res, jobs, id, heartbeatMs); return true; }
  const job = jobs.get(id);
  if (!job) { json(res, 404, { error: "No such job." }); return true; }
  json(res, 200, job);
  return true;
}
