/**
 * Share links for saved red-team runs: `POST /api/redteam/runs/publish` stores a run sent by `redteam history publish` in this
 * console's run store, and `GET /api/redteam/sharing` tells the run page whether to show its Share button.
 *
 * Nothing here contacts another host. The console only receives runs from a caller that already passed its guards (the control
 * token or the engine token, and team roles); the link it answers with opens the run page, which needs the same sign-in.
 * Sharing is on unless the console's environment sets ZERO_REDTEAM_SHARING=off; then the route refuses and the button is hidden.
 *
 * The uploaded run is untrusted: it must parse as a stored run, its summary is recomputed, every string is redacted again, and
 * it is written only under its own run id (the run-id pattern), never over another run; publishing a run the console already holds changes nothing.
 */
import { join } from "node:path";
import { HistoryError, maskSecretValues, MAX_RUN_BYTES, nodeHistoryFs, parseRun, redactDeep, RUN_SCHEMA, runContext, summarizeRun, type HistoryFs, type StoredRun } from "@0/engine";
import { redact } from "../commands/redteam-run.js";

export const SHARING_ENV = "ZERO_REDTEAM_SHARING";
/** The request body may hold one run of at most MAX_RUN_BYTES, sent compact, plus the wrapper. */
export const MAX_PUBLISH_BYTES = MAX_RUN_BYTES + 4096;

/** Sharing is on unless ZERO_REDTEAM_SHARING is off, false, 0 or no. */
export function sharingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[SHARING_ENV]?.trim().toLowerCase();
  return !value || !["off", "false", "0", "no", "disabled"].includes(value);
}

/** The run page of one run, relative to the console's base path. */
export const runPagePath = (id: string, config?: string | null): string => `/redteam/runs/${encodeURIComponent(id)}${config ? `?config=${encodeURIComponent(config)}` : ""}`;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const scrub = (text: string): string => redact(text, "");

export interface PublishResult { status: 200 | 201; id: string }
export class PublishError extends Error { constructor(message: string, readonly status: number) { super(message); } }

/**
 * Stores `body.run` (a `0.redteam.run.v1` object) in `dir` under its own id. Publishing the same run again is a no-op (200); a
 * different run with an id that is already taken is refused (409). `team` is the team of the config the run is published to
 * (team mode): the stored run takes it, and a team in the upload is kept only when it is the same.
 */
export function publishRun(dir: string, body: Record<string, unknown>, fs: HistoryFs = nodeHistoryFs, team?: string): PublishResult {
  const sent = body["run"];
  if (!isObject(sent) || sent["schema"] !== RUN_SCHEMA) throw new PublishError(`run must be a saved run (${RUN_SCHEMA}), as \`redteam history export\` writes it.`, 400);
  let parsed: StoredRun;
  try { parsed = parseRun(JSON.stringify(sent)); } catch (error) { throw new PublishError(`run is not a valid saved run: ${error instanceof Error ? error.message : String(error)}`, 400); }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(parsed.createdAt)) throw new PublishError("run.createdAt must be an ISO time in UTC.", 400);
  let results: unknown; let config: unknown;
  try {
    results = redactDeep(parsed.results, scrub);
    config = parsed.config ? redactDeep(maskSecretValues(parsed.config), scrub) : undefined;
  } catch (error) { throw new PublishError(error instanceof HistoryError ? `run is not a valid saved run: ${error.message}` : "run could not be read.", 400); }
  const record: StoredRun = {
    schema: RUN_SCHEMA, id: parsed.id, kind: parsed.kind, createdAt: parsed.createdAt, configHash: scrub(parsed.configHash).slice(0, 128),
    configFile: scrub(parsed.configFile).replace(/[\\/]/g, "_").slice(0, 200), ...(team ? { team } : {}), summary: summarizeRun(parsed.kind, results), results, ...(isObject(config) ? { config } : {}),
  };
  // The context is recomputed from the cleaned config and results, never taken from the upload.
  const context = runContext(record.config, results);
  if (context) record.context = context;
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_RUN_BYTES) throw new PublishError(`run is larger than ${MAX_RUN_BYTES} bytes.`, 413);
  const path = join(dir, `${record.id}.json`);
  if (fs.exists(path)) {
    // The same run (a console that already holds it, or a second publish) is kept as it is; it is never replaced.
    let existing: StoredRun;
    try { existing = parseRun(fs.readText(path, MAX_RUN_BYTES), record.id); } catch { throw new PublishError(`run ${record.id} already exists here and cannot be read.`, 409); }
    if (existing.kind === record.kind && existing.createdAt === record.createdAt && existing.configHash === record.configHash) return { status: 200, id: record.id };
    throw new PublishError(`A different run with the id ${record.id} already exists in this console.`, 409);
  }
  const temp = join(dir, `.${record.id}.publish.tmp`);
  try {
    if (!fs.exists(dir)) fs.mkdirp(dir, 0o700);
    fs.writeFile(temp, text, 0o600);
    fs.rename(temp, path);
  } catch (error) {
    try { fs.remove(temp); } catch { /* nothing to clean */ }
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PublishError(`run ${record.id} is being published already; try again.`, 409);
    throw error;
  }
  return { status: 201, id: record.id };
}
