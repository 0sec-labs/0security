/**
 * Model scan routes of the web console (/api/redteam/model-scans/...): run `0 sbom scan-models` on a path inside the
 * console's project folder, keep the result in the state dir, list the history, and send a scan's findings to Findings.
 * They live under /api/redteam so they sit behind the same guards as the rest of the security suite: reading is
 * workspace data, starting a scan, deleting one and sending it to Findings are writes (owner only on a licensed server).
 *
 *   GET    /api/redteam/model-scans                 { root, scans, skipped, running }, newest first
 *   POST   /api/redteam/model-scans                 { path, weightStats?, metadata?, blocklist? } -> 201 record, 409 when one is running
 *   GET    /api/redteam/model-scans/:id             one record with every file result
 *   DELETE /api/redteam/model-scans/:id             removes it from the history
 *   POST   /api/redteam/model-scans/:id/findings    imports its SARIF into the console's findings database
 *
 * The path is resolved against the project folder and refused when it, or the real path of what it names, leaves it.
 * The scan runs in a child process (this CLI again) so a large model never blocks the console; it reads files as bytes,
 * runs nothing, and never gets --remote, so it contacts no network service. One scan runs at a time.
 */
import { lstatSync, realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, posix, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { modelScanCounts, modelScanToSarif, type ModelFileResult } from "@0/engine";
import { homeStateDir, VERSION } from "@0/engine/shared";
import { resolveOsecDbPath } from "@0/engine/storage";
import { killTree, spawnOwned } from "../child-lifecycle.js";
import { WebRequestError, json, readJsonObject } from "./dashboard-http.js";
import { cliLaunch } from "./redteam-jobs.js";
import { resolveInProject, type RedteamRouteContext } from "./redteam-routes.js";
import { clip } from "./redteam-store.js";
import { cleanFiles, cleanSettings, deleteRecord, listRecords, loadRecord, MODEL_SCAN_LIMITS, MODEL_SCAN_SCHEMA, ModelScanFileError, newScanId, saveRecord, SCAN_ID, type ModelScanRecord, type ModelScanSettings } from "./model-scan-store.js";

const BODY_KEYS = new Set(["path", "weightStats", "metadata", "blocklist"]);
const MAX_BODY_BYTES = 16 * 1024;
/** Seconds the scan may open files for; files left after that are reported as not scanned. */
export const MODEL_SCAN_TIMEOUT_SECONDS = 300;
/** The child is stopped when it runs this long past the scan's own time limit. */
const HARD_STOP_GRACE_MS = 30_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const STDERR_TAIL = 4000;

export interface ModelScanJob { cwd: string; target: string; settings: ModelScanSettings; timeoutSeconds: number }
export interface ModelScanOutput { exitCode: number | null; stdout: string; stderr: string }
/** Runs one scan and resolves with what the CLI printed. The default spawns this CLI; tests pass an in-process runner. */
export type ModelScanRunner = (job: ModelScanJob) => Promise<ModelScanOutput>;

export interface ModelScanContext extends RedteamRouteContext {
  /** Test seam: runs a scan. */
  runModelScan?: ModelScanRunner;
  /** Test seam: the clock. */
  now?: () => Date;
}

/** The arguments after the CLI entry: JSON output, the time limit, the options, then the path after `--`. */
export function scanModelsArgs(job: ModelScanJob): string[] {
  return [
    "sbom", "scan-models", "--format", "json", "--timeout", String(job.timeoutSeconds),
    ...(job.settings.weightStats ? ["--weight-stats"] : []), ...(job.settings.metadata ? [] : ["--no-metadata"]),
    ...job.settings.blocklist.map(pattern => `--blocklist=${pattern}`), "--", job.target,
  ];
}

export const spawnModelScan: ModelScanRunner = job => new Promise((resolve, reject) => {
  const launch = cliLaunch();
  const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" };
  const child = spawnOwned(launch.command, [...launch.prefix, ...scanModelsArgs(job)], { cwd: job.cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const out: Buffer[] = []; let outBytes = 0; let stderr = ""; let failure: Error | undefined;
  const decoder = new StringDecoder("utf8");
  const stop = (error: Error) => { failure ??= error; killTree(child, "SIGKILL"); };
  const timer = setTimeout(() => stop(new WebRequestError("The model scan did not finish in time.", 504)), job.timeoutSeconds * 1000 + HARD_STOP_GRACE_MS);
  timer.unref?.();
  child.stdout?.on("data", (chunk: Buffer) => {
    outBytes += chunk.length;
    if (outBytes > MAX_OUTPUT_BYTES) { stop(new WebRequestError("The model scan result is too large to keep.", 413)); return; }
    out.push(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + decoder.write(chunk)).slice(-STDERR_TAIL); });
  child.once("error", error => { clearTimeout(timer); reject(error); });
  child.once("close", code => {
    clearTimeout(timer);
    if (failure) reject(failure);
    else resolve({ exitCode: code, stdout: Buffer.concat(out).toString("utf8"), stderr });
  });
});

let running: { id: string; path: string; startedAt: string } | undefined;

const historyDir = (context: ModelScanContext): string => join(context.stateDir ?? homeStateDir(), "model-scans");
const segment = (value: string): string => { try { return decodeURIComponent(value); } catch { throw new WebRequestError("Bad path.", 400); } };
const errorTail = (stderr: string): string => clip(stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" "), 600);

/** The browser's start body, checked. Unknown fields are refused so a typo never passes silently. */
function startInput(body: Record<string, unknown>): { path: string; settings: ModelScanSettings } {
  const unknown = Object.keys(body).filter(key => !BODY_KEYS.has(key));
  if (unknown.length) throw new WebRequestError(`Unknown field: ${unknown[0]!.slice(0, 40)}.`, 400);
  if (typeof body["path"] !== "string" || !body["path"].trim()) throw new WebRequestError("path must be a file or folder inside the project folder.", 400);
  for (const key of ["weightStats", "metadata"]) if (body[key] !== undefined && typeof body[key] !== "boolean") throw new WebRequestError(`${key} must be true or false.`, 400);
  const blocklist = body["blocklist"];
  if (blocklist !== undefined && (!Array.isArray(blocklist) || blocklist.length > MODEL_SCAN_LIMITS.blocklist || blocklist.some(item => typeof item !== "string" || item.length > MODEL_SCAN_LIMITS.pattern))) {
    throw new WebRequestError(`blocklist must be a list of at most ${MODEL_SCAN_LIMITS.blocklist} patterns of at most ${MODEL_SCAN_LIMITS.pattern} characters.`, 400);
  }
  const patterns = ((blocklist ?? []) as string[]).map(item => item.trim()).filter(Boolean);
  return { path: body["path"].trim(), settings: cleanSettings({ weightStats: body["weightStats"], metadata: body["metadata"], blocklist: patterns }) };
}

/** Where a file of the record is, relative to the project folder, as a SARIF URI. */
function fileUri(record: ModelScanRecord, file: ModelFileResult): string {
  const path = file.path.split("\\").join("/");
  return record.folder && record.path !== "." ? posix.join(record.path.split(sep).join("/"), path) : path;
}

async function sendToFindings(record: ModelScanRecord, dbPath: string): Promise<{ scanId: string; findings: number; alreadyImported: boolean }> {
  const sarif = JSON.stringify(modelScanToSarif(record.files, { toolVersion: VERSION, uri: file => fileUri(record, file) }));
  const { prepareSarifImport } = await import("../report-import.js");
  const prepared = prepareSarifImport(sarif, { tool: "0 sbom scan-models", sourceFile: `model-scan-${record.id}.json` });
  if (!prepared.findings.length) throw new WebRequestError("Nothing to send: this scan has no findings.", 400);
  const { osecDB } = await import("@0/engine/storage");
  const db = new osecDB(dbPath);
  try { return { ...db.importCiReport(prepared), findings: prepared.findings.length }; } finally { db.close(); }
}

async function startScan(req: IncomingMessage, res: ServerResponse, context: ModelScanContext): Promise<void> {
  const { path, settings } = startInput(await readJsonObject<Record<string, unknown>>(req, MAX_BODY_BYTES));
  const realRoot = realpathSync(context.root);
  const target = resolveInProject(context.root, path, "path", { followLeaf: true });
  let folder: boolean;
  try { const info = lstatSync(target); if (!info.isFile() && !info.isDirectory()) throw new Error(); folder = info.isDirectory(); }
  catch { throw new WebRequestError("path must be an existing file or folder inside the project folder.", 400); }
  if (running) { json(res, 409, { error: "A model scan is already running.", running }); return; }
  const now = context.now ?? (() => new Date());
  const startedAt = now();
  const id = newScanId(startedAt);
  const shown = relative(realRoot, target) || ".";
  running = { id, path: shown, startedAt: startedAt.toISOString() };
  let output: ModelScanOutput;
  try { output = await (context.runModelScan ?? spawnModelScan)({ cwd: realRoot, target: shown, settings, timeoutSeconds: MODEL_SCAN_TIMEOUT_SECONDS }); }
  finally { running = undefined; }
  if (output.exitCode !== 0 && output.exitCode !== 1) throw new WebRequestError(`The model scan failed${output.exitCode === null ? "" : ` (exit ${output.exitCode})`}${errorTail(output.stderr) ? `: ${errorTail(output.stderr)}` : "."}`, 502);
  let report: Record<string, unknown>;
  try { report = JSON.parse(output.stdout) as Record<string, unknown>; } catch { throw new WebRequestError("The model scan did not return a JSON report.", 502); }
  if (!report || typeof report !== "object" || !Array.isArray(report["files"])) throw new WebRequestError("The model scan did not return a JSON report.", 502);
  const files = cleanFiles(report["files"]);
  const record: ModelScanRecord = {
    schema: MODEL_SCAN_SCHEMA, id, createdAt: startedAt.toISOString(), root: realRoot, path: shown, folder, settings, exitCode: output.exitCode,
    counts: modelScanCounts(files), skippedSymlinks: typeof report["skippedSymlinks"] === "number" ? report["skippedSymlinks"] : 0, truncated: report["truncated"] === true,
    durationMs: Math.max(0, now().getTime() - startedAt.getTime()), files,
  };
  saveRecord(historyDir(context), record);
  json(res, 201, record);
}

/** Answers /api/redteam/model-scans... and returns true, or returns false for any other path. */
export async function handleModelScanRequest(req: IncomingMessage, res: ServerResponse, url: URL, context: ModelScanContext): Promise<boolean> {
  const match = /^\/api\/redteam\/model-scans(?:\/([^/]+)(?:\/(findings))?)?\/?$/.exec(url.pathname);
  if (!match) return false;
  const method = req.method ?? "GET";
  const reading = method === "GET" || method === "HEAD";
  const dir = historyDir(context);
  try {
    if (!match[1]) {
      if (reading) {
        const realRoot = realpathSync(context.root);
        json(res, 200, { root: realRoot, ...listRecords(dir, realRoot), ...(running ? { running } : {}) });
        return true;
      }
      if (method !== "POST") throw new WebRequestError("Use GET to list model scans or POST to start one.", 405);
      await startScan(req, res, context);
      return true;
    }
    const id = segment(match[1]);
    if (!SCAN_ID.test(id)) { json(res, 404, { error: "Not a scan id." }); return true; }
    const record = loadRecord(dir, id);
    // A record of another project folder is not shown here, as in the list.
    if (!record || record.root !== realpathSync(context.root)) { json(res, 404, { error: "No such model scan." }); return true; }
    if (match[2]) {
      if (method !== "POST") throw new WebRequestError("Use POST to send a scan to Findings.", 405);
      const sent = await sendToFindings(record, resolveOsecDbPath(context.dbPath));
      saveRecord(dir, { ...record, finding: { scanId: sent.scanId, findings: sent.findings, at: (context.now ?? (() => new Date()))().toISOString() } });
      json(res, 200, sent);
      return true;
    }
    if (method === "DELETE") { deleteRecord(dir, id); json(res, 200, { deleted: id }); return true; }
    if (!reading) throw new WebRequestError("Use GET to read a model scan or DELETE to remove it.", 405);
    json(res, 200, record);
    return true;
  } catch (error) {
    if (error instanceof ModelScanFileError) { json(res, 422, { error: error.message }); return true; }
    throw error;
  }
}
