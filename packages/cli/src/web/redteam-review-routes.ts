/**
 * Red team review routes of the web console (/api/redteam/reviews/...): triage of one run's results (status, verdict override,
 * rating, highlight, comments) and sending failing results to Findings. Reviews live in `.redteam/reviews/<runId>.json` next to
 * `.redteam/runs/`, inside the project folder; a key is only stored when it is a result of the run. Sending to Findings writes
 * SARIF for the chosen results and imports it through the same path as `0 findings import` into the console's database.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { resolveOsecDbPath } from "@0/engine/storage";
import { WebRequestError, json, readJsonObject } from "./dashboard-http.js";
import { resolveInProject, runsLocation, type RedteamRouteContext } from "./redteam-routes.js";
import { loadRun, rawResults, RUN_ID } from "./redteam-store.js";
import { addComment, applyPatch, authorName, checkKey, checkPatch, findingsSarif, importFindings, loadReviews, ReviewFileError, ReviewInputError, REVIEW_LIMITS, saveReviews, selectForFindings } from "./redteam-reviews.js";

const MAX_BODY = 16 * 1024;
const MAX_FINDINGS_BODY = 512 * 1024;

/** `.redteam/reviews` beside the runs folder, inside the project folder. */
export function reviewsLocation(root: string, config: string | null): { runsDir: string; dir: string } {
  const { configPath, dir: runsDir } = runsLocation(root, config);
  return { runsDir, dir: resolveInProject(root, join(dirname(configPath), ".redteam", "reviews"), "reviews directory", { followLeaf: true }) };
}

const segment = (value: string): string => { try { return decodeURIComponent(value); } catch { throw new WebRequestError("Bad path.", 400); } };

/** Answers its own paths and returns true, or returns false for any other path. */
export async function handleRedteamReviewRequest(req: IncomingMessage, res: ServerResponse, url: URL, context: RedteamRouteContext): Promise<boolean> {
  const match = /^\/api\/redteam\/reviews\/([^/]+)(?:\/(findings)|\/([^/]+)(\/comments)?)?$/.exec(url.pathname);
  if (!match) return false;
  const runId = segment(match[1]!);
  if (!RUN_ID.test(runId)) { json(res, 404, { error: "not a run id" }); return true; }
  const method = req.method ?? "GET";
  const { runsDir, dir } = reviewsLocation(context.root, url.searchParams.get("config"));
  const author = authorName(context.actor?.(req));
  try {
    if (!match[2] && match[3] === undefined) {
      if (method !== "GET" && method !== "HEAD") throw new WebRequestError("Use GET to read the reviews.", 405);
      json(res, 200, loadReviews(dir, runId));
      return true;
    }
    const loaded = loadRun(runsDir, runId);
    if (!("run" in loaded)) { json(res, loaded.status, { error: loaded.error }); return true; }
    const run = loaded.run;

    if (match[2]) {
      if (method !== "POST") throw new WebRequestError("Use POST to send results to Findings.", 405);
      const body = await readJsonObject<{ keys: unknown }>(req, MAX_FINDINGS_BODY);
      let keys: string[] | undefined;
      if (body.keys !== undefined) {
        if (!Array.isArray(body.keys) || body.keys.length > REVIEW_LIMITS.entries) throw new ReviewInputError(`keys must be a list of at most ${REVIEW_LIMITS.entries} result keys`);
        keys = body.keys.map(checkKey);
      }
      const file = loadReviews(dir, runId);
      const { rows, skipped } = selectForFindings(run, file, keys);
      if (!rows.length) {
        // Everything asked for is already in Findings: answer like a repeated import instead of an error.
        const sent = skipped.filter(item => item.reason === "already in Findings");
        const previous = sent.length ? file.reviews[sent.at(-1)!.key]?.finding?.scanId : undefined;
        if (previous) { json(res, 200, { scanId: previous, findings: 0, alreadyImported: true, sent: [], skipped }); return true; }
        json(res, 400, { error: "No failing results to send.", skipped }); return true;
      }
      const sarif = await findingsSarif(run, rawResults(runsDir, runId), file, rows);
      const imported = await importFindings(sarif, resolveOsecDbPath(context.dbPath), runId, rows.map(row => row.key));
      const at = new Date();
      for (const row of rows) {
        const review = file.reviews[row.key];
        applyPatch(file, row.key, review?.status && review.status !== "open" ? {} : { status: "confirmed" }, author, at);
        file.reviews[row.key]!.finding = { scanId: imported.scanId, at: at.toISOString() };
      }
      saveReviews(dir, file);
      json(res, 200, { scanId: imported.scanId, findings: imported.findings, alreadyImported: imported.alreadyImported, sent: rows.map(row => row.key), skipped });
      return true;
    }

    const key = checkKey(segment(match[3]!));
    if (!run.rows.some(row => row.key === key)) { json(res, 404, { error: "not a result of this run" }); return true; }
    const file = loadReviews(dir, runId);
    if (match[4]) {
      if (method !== "POST") throw new WebRequestError("Use POST to add a comment.", 405);
      const body = await readJsonObject<{ text: unknown }>(req, MAX_BODY);
      const review = addComment(file, key, body.text, author);
      saveReviews(dir, file);
      json(res, 200, { key, review });
      return true;
    }
    if (method !== "PUT") throw new WebRequestError("Use PUT to change a review.", 405);
    const review = applyPatch(file, key, checkPatch(await readJsonObject<Record<string, unknown>>(req, MAX_BODY)), author);
    saveReviews(dir, file);
    json(res, 200, { key, review });
    return true;
  } catch (error) {
    if (error instanceof ReviewInputError) { json(res, 400, { error: error.message }); return true; }
    if (error instanceof ReviewFileError) { json(res, 422, { error: error.message }); return true; }
    throw error;
  }
}
