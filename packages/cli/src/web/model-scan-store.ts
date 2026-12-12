/**
 * Model scan history of the web console (model-scan-routes.ts): one `<id>.json` per scan in `<state dir>/model-scans/`.
 * A record keeps what was scanned (a path inside the console's project folder), the options, the per-file results of
 * `0 sbom scan-models --format json`, the counts a list shows, and whether it was sent to Findings.
 *
 * The results describe untrusted model files, and the record file itself could be edited by anyone with access to the
 * state dir, so both are read the same way: a regular file under a size cap, every field checked, strings clipped with
 * control and bidirectional characters removed and credentials masked, unknown fields dropped. Records are written
 * atomically (temp file, then rename) with mode 0600, and only the newest MODEL_SCAN_LIMITS.kept are kept.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { modelScanCounts, type ModelFileResult, type ModelImportFinding, type ModelScanCounts, type ModelVerdict, type ModelWeightHint } from "@0/engine";
import { redact } from "../commands/redteam-run.js";
import { clip } from "./redteam-store.js";

export const MODEL_SCAN_SCHEMA = "0.model-scans.v1";
export const MODEL_SCAN_LIMITS = { kept: 100, fileBytes: 16 * 1024 * 1024, files: 5000, findings: 200, warnings: 50, hints: 20, outliers: 10, text: 2000, path: 1024, blocklist: 20, pattern: 200 } as const;
export const SCAN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;

const VERDICTS: readonly ModelVerdict[] = ["dangerous", "unrecognised", "none-found", "not-pickle", "not-scanned"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface ModelScanSettings { weightStats: boolean; metadata: boolean; blocklist: string[] }
export interface SentToFindings { scanId: string; findings: number; at: string }
export interface ModelScanSummary {
  id: string;
  createdAt: string;
  /** The console's project folder when the scan ran (real path). */
  root: string;
  /** What was scanned, relative to `root` (`.` for the folder itself). */
  path: string;
  /** True when `path` is a folder (file paths in the results are relative to it). */
  folder: boolean;
  settings: ModelScanSettings;
  /** The scan-models exit code: 0 nothing dangerous, 1 something dangerous. */
  exitCode: number;
  counts: ModelScanCounts;
  skippedSymlinks: number;
  truncated: boolean;
  durationMs: number;
  finding?: SentToFindings;
}
export interface ModelScanRecord extends ModelScanSummary { schema: typeof MODEL_SCAN_SCHEMA; files: ModelFileResult[] }

/** The record file is unusable (not a regular file, too large, not a record). The message is shown to the operator. */
export class ModelScanFileError extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number = MODEL_SCAN_LIMITS.text): string => redact(clip(value, max), "");
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const strings = (value: unknown, items: number, max: number = MODEL_SCAN_LIMITS.text): string[] => (Array.isArray(value) ? value.slice(0, items).map(item => text(item, max)).filter(Boolean) : []);

/** A scan id from the time and random bytes, sortable by time: `20261210T101500Z-1a2b3c4d`. */
export function newScanId(now: Date = new Date()): string {
  return `${now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${randomBytes(4).toString("hex")}`;
}

function finding(raw: unknown): ModelImportFinding | undefined {
  if (!isObject(raw)) return undefined;
  const risk = raw["risk"] === "dangerous" ? "dangerous" : raw["risk"] === "unrecognised" ? "unrecognised" : undefined;
  if (!risk) return undefined;
  const item: ModelImportFinding = {
    risk, module: text(raw["module"], 300), name: text(raw["name"], 300), qualified: text(raw["qualified"], 600), reason: text(raw["reason"]),
    opcodes: strings(raw["opcodes"], 20, 40), called: raw["called"] === true,
  };
  if (typeof raw["member"] === "string") item.member = text(raw["member"], MODEL_SCAN_LIMITS.path);
  if (typeof raw["kind"] === "string") item.kind = text(raw["kind"], 40) as NonNullable<ModelImportFinding["kind"]>;
  const cves = strings(raw["cves"], 20, 40);
  if (cves.length) item.cves = cves;
  return item;
}

function hint(raw: unknown): ModelWeightHint | undefined {
  if (!isObject(raw)) return undefined;
  const outliers = (Array.isArray(raw["outliers"]) ? raw["outliers"] : []).slice(0, MODEL_SCAN_LIMITS.outliers).filter(isObject).map(item => ({ row: count(item["row"]), norm: num(item["norm"]), z: num(item["z"]) }));
  return {
    ...(typeof raw["member"] === "string" ? { member: text(raw["member"], MODEL_SCAN_LIMITS.path) } : {}),
    tensor: text(raw["tensor"], 300), rows: count(raw["rows"]), columns: count(raw["columns"]), medianNorm: num(raw["medianNorm"]),
    outliers, outlierCount: count(raw["outlierCount"]), message: text(raw["message"]),
  };
}

/** One file result, checked field by field. Undefined when it is not a file result at all. */
export function cleanFileResult(raw: unknown): ModelFileResult | undefined {
  if (!isObject(raw) || typeof raw["path"] !== "string") return undefined;
  const verdict = VERDICTS.includes(raw["verdict"] as ModelVerdict) ? raw["verdict"] as ModelVerdict : "not-scanned";
  const hints = (Array.isArray(raw["hints"]) ? raw["hints"] : []).slice(0, MODEL_SCAN_LIMITS.hints).map(hint).filter((item): item is ModelWeightHint => Boolean(item));
  return {
    path: text(raw["path"], MODEL_SCAN_LIMITS.path), size: count(raw["size"]), format: text(raw["format"], 60) || "unknown", verdict, summary: text(raw["summary"]),
    findings: (Array.isArray(raw["findings"]) ? raw["findings"] : []).slice(0, MODEL_SCAN_LIMITS.findings).map(finding).filter((item): item is ModelImportFinding => Boolean(item)),
    expectedImports: count(raw["expectedImports"]), warnings: strings(raw["warnings"], MODEL_SCAN_LIMITS.warnings),
    ...(hints.length ? { hints } : {}),
    complete: raw["complete"] !== false,
    ...(typeof raw["protocol"] === "number" && Number.isInteger(raw["protocol"]) ? { protocol: raw["protocol"] } : {}),
  };
}

/** The file list of a scan-models JSON report (or a stored record), cleaned. */
export function cleanFiles(raw: unknown): ModelFileResult[] {
  return (Array.isArray(raw) ? raw : []).slice(0, MODEL_SCAN_LIMITS.files).map(cleanFileResult).filter((item): item is ModelFileResult => Boolean(item));
}

export function cleanSettings(raw: unknown): ModelScanSettings {
  const value = isObject(raw) ? raw : {};
  return { weightStats: value["weightStats"] === true, metadata: value["metadata"] !== false, blocklist: strings(value["blocklist"], MODEL_SCAN_LIMITS.blocklist, MODEL_SCAN_LIMITS.pattern) };
}

/** A record from its JSON text, for the id it is stored under. */
export function parseRecord(json: string, id: string): ModelScanRecord {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { throw new ModelScanFileError("not JSON"); }
  if (!isObject(raw) || raw["schema"] !== MODEL_SCAN_SCHEMA) throw new ModelScanFileError("not a model scan record");
  if (raw["id"] !== id) throw new ModelScanFileError("the id inside does not match the file name");
  if (typeof raw["createdAt"] !== "string" || !ISO.test(raw["createdAt"])) throw new ModelScanFileError("createdAt is missing");
  const files = cleanFiles(raw["files"]);
  const sent = isObject(raw["finding"]) && typeof raw["finding"]["scanId"] === "string" && typeof raw["finding"]["at"] === "string" && ISO.test(raw["finding"]["at"])
    ? { scanId: clip(raw["finding"]["scanId"], 200), findings: count(raw["finding"]["findings"]), at: raw["finding"]["at"] } : undefined;
  return {
    schema: MODEL_SCAN_SCHEMA, id, createdAt: raw["createdAt"], root: clip(raw["root"], 4096), path: text(raw["path"], MODEL_SCAN_LIMITS.path) || ".", folder: raw["folder"] === true,
    settings: cleanSettings(raw["settings"]), exitCode: count(raw["exitCode"]), counts: modelScanCounts(files),
    skippedSymlinks: count(raw["skippedSymlinks"]), truncated: raw["truncated"] === true, durationMs: count(raw["durationMs"]),
    ...(sent ? { finding: sent } : {}), files,
  };
}

const recordPath = (dir: string, id: string): string => {
  if (!SCAN_ID.test(id)) throw new ModelScanFileError("not a scan id");
  return join(dir, `${id}.json`);
};

/** One stored scan, or undefined when there is none under that id. */
export function loadRecord(dir: string, id: string): ModelScanRecord | undefined {
  const path = recordPath(dir, id);
  let info;
  try { info = lstatSync(path); } catch { return undefined; }
  if (!info.isFile()) throw new ModelScanFileError("the record is not a regular file");
  if (info.size > MODEL_SCAN_LIMITS.fileBytes) throw new ModelScanFileError("the record is too large");
  return parseRecord(readFileSync(path, "utf8"), id);
}

export const summaryOf = ({ schema: _schema, files: _files, ...summary }: ModelScanRecord): ModelScanSummary => summary;

/** Stored scans of one project folder, newest first, and the files that could not be read. */
export function listRecords(dir: string, root: string): { scans: ModelScanSummary[]; skipped: { id: string; reason: string }[] } {
  let names: string[];
  try { names = readdirSync(dir); } catch { return { scans: [], skipped: [] }; }
  const ids = names.filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)).filter(id => SCAN_ID.test(id)).sort().reverse().slice(0, MODEL_SCAN_LIMITS.kept);
  const scans: ModelScanSummary[] = []; const skipped: { id: string; reason: string }[] = [];
  for (const id of ids) {
    try {
      const record = loadRecord(dir, id);
      if (record && record.root === root) scans.push(summaryOf(record));
    } catch (error) { skipped.push({ id, reason: error instanceof Error ? error.message : "unreadable" }); }
  }
  // Ids sort by the second; createdAt keeps milliseconds, so scans of the same second stay in order.
  scans.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return { scans, skipped };
}

/** Writes a record atomically with mode 0600, then removes the oldest records beyond MODEL_SCAN_LIMITS.kept. */
export function saveRecord(dir: string, record: ModelScanRecord): void {
  const path = recordPath(dir, record.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new ModelScanFileError("the model scans folder is a symbolic link");
  const body = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(body, "utf8") > MODEL_SCAN_LIMITS.fileBytes) throw new ModelScanFileError("the scan result is too large to keep");
  const temp = join(dir, `.${record.id}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try { writeFileSync(temp, body, { mode: 0o600, flag: "wx" }); renameSync(temp, path); } catch (error) { rmSync(temp, { force: true }); throw error; }
  prune(dir);
}

export function deleteRecord(dir: string, id: string): boolean {
  const path = recordPath(dir, id);
  try { if (!lstatSync(path).isFile()) return false; } catch { return false; }
  rmSync(path, { force: true });
  return true;
}

function prune(dir: string): void {
  const ids = readdirSync(dir).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)).filter(id => SCAN_ID.test(id)).sort();
  for (const id of ids.slice(0, Math.max(0, ids.length - MODEL_SCAN_LIMITS.kept))) rmSync(join(dir, `${id}.json`), { force: true });
}
