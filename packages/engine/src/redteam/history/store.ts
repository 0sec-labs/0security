/**
 * Run history: one JSON file per run in `.redteam/runs/` next to the config file. Local files only. The file system is injected so
 * the logic is testable; `nodeHistoryFs` is the real one. Writes are atomic (temp file, then rename), capped in size and count,
 * and every string is redacted before it is stored.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { summarizeRun, type RunKind, type RunSummary } from "./summary.js";

export const RUN_SCHEMA = "0.redteam.run.v1";
export const DEFAULT_KEEP = 200;
export const MAX_KEEP = 10_000;
export const MAX_RUN_BYTES = 8 * 1024 * 1024;
const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const MAX_DEPTH = 40;

export class HistoryError extends Error {}

export interface HistoryFs {
  /** Creates the directory and missing parents; created directories get `mode`. */
  mkdirp(dir: string, mode: number): void;
  readdir(dir: string): string[];
  /** Throws when the path is not a regular file or is larger than `maxBytes`. */
  readText(path: string, maxBytes: number): string;
  /** Creates a new file (fails when it exists). */
  writeFile(path: string, text: string, mode: number): void;
  rename(from: string, to: string): void;
  remove(path: string): void;
  exists(path: string): boolean;
}

export const nodeHistoryFs: HistoryFs = {
  mkdirp: (dir, mode) => {
    const missing: string[] = [];
    for (let at = resolve(dir); !existsSync(at); at = dirname(at)) missing.push(at);
    mkdirSync(dir, { recursive: true, mode });
    for (const made of missing) chmodSync(made, mode);
  },
  readdir: dir => readdirSync(dir),
  readText: (path, maxBytes) => {
    const info = lstatSync(path);
    if (!info.isFile()) throw new HistoryError(`${basename(path)} is not a regular file`);
    if (info.size > maxBytes) throw new HistoryError(`${basename(path)} is larger than ${maxBytes} bytes`);
    return readFileSync(path, "utf8");
  },
  writeFile: (path, text, mode) => { writeFileSync(path, text, { mode, flag: "wx" }); },
  rename: (from, to) => { renameSync(from, to); },
  remove: path => { unlinkSync(path); },
  exists: path => existsSync(path),
};

export interface StoredRun {
  schema: typeof RUN_SCHEMA;
  id: string;
  kind: RunKind;
  createdAt: string;
  configHash: string;
  configFile: string;
  summary: RunSummary;
  results: unknown;
}

/** The directory of a config file's runs. */
export const historyDir = (configPath: string): string => join(dirname(resolve(configPath)), ".redteam", "runs");

export const isRunId = (value: string): boolean => RUN_ID.test(value);
export function newRunId(now: Date, hex: string = randomBytes(4).toString("hex")): string {
  return `${now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${hex}`;
}

/** Masks credential-like text. Callers with a stricter redactor pass it as `redact`. */
export function defaultRedact(text: string): string {
  const mask = (match: string) => (match.startsWith("sk-honeypot-") ? match : "***");
  return text
    .replace(/((?<![A-Za-z0-9_-])[A-Za-z0-9_-]*(?:api[_-]?key|password|passwd|token|secret)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?)([^\s"',&]+)/gi, (_m, head: string, value: string) => `${head}${mask(value)}`)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, mask)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, mask)
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, mask)
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, mask)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer ***");
}

/** A copy of `value` with every string redacted. Only plain JSON data survives. */
export function redactDeep(value: unknown, redact: (text: string) => string, depth = 0): unknown {
  if (depth > MAX_DEPTH) throw new HistoryError("results are nested too deeply");
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(item => redactDeep(item, redact, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) if (key !== "__proto__") out[redact(key)] = redactDeep(item, redact, depth + 1);
    return out;
  }
  return typeof value === "number" || typeof value === "boolean" || value === null ? value : undefined;
}

export interface SaveOptions {
  /** The runs directory, usually `historyDir(configPath)`. */
  dir: string;
  /** The config file path; only its basename is stored. */
  configFile: string;
  configHash: string;
  fs?: HistoryFs;
  now?: Date;
  keep?: number;
  redact?: (text: string) => string;
  /** Eight hex characters, for tests. */
  hex?: string;
  maxBytes?: number;
}
export interface SaveResult { id: string; path: string; pruned: string[] }

function runFiles(dir: string, fs: HistoryFs): string[] {
  let names: string[];
  try { names = fs.readdir(dir); } catch { return []; }
  return names.filter(name => name.endsWith(".json") && isRunId(name.slice(0, -5))).map(name => name.slice(0, -5)).sort();
}

function checkKeep(keep: number, min: number): number {
  if (!Number.isInteger(keep) || keep < min || keep > MAX_KEEP) throw new HistoryError(`keep must be a whole number from ${min} to ${MAX_KEEP}`);
  return keep;
}

/**
 * Stores one run and prunes the oldest beyond `keep` (default 200). `results` is the redteam-results.json object (kind `attack`)
 * or the `0.redteam.eval.v1` object (kind `eval`). Throws HistoryError on any failure; callers decide whether that is fatal.
 */
export function saveRun(kind: RunKind, results: unknown, options: SaveOptions): SaveResult {
  if (kind !== "attack" && kind !== "eval") throw new HistoryError("kind must be attack or eval");
  const fs = options.fs ?? nodeHistoryFs;
  const keep = checkKeep(options.keep ?? DEFAULT_KEEP, 1);
  const redact = options.redact ?? defaultRedact;
  const now = options.now ?? new Date();
  const clean = redactDeep(results, redact);
  const record: StoredRun = {
    schema: RUN_SCHEMA, id: newRunId(now, options.hex), kind, createdAt: now.toISOString(), configHash: options.configHash.slice(0, 128),
    configFile: basename(options.configFile).slice(0, 200), summary: summarizeRun(kind, clean), results: clean,
  };
  const text = `${JSON.stringify(record, null, 2)}\n`;
  const max = options.maxBytes ?? MAX_RUN_BYTES;
  if (Buffer.byteLength(text) > max) throw new HistoryError(`the run is larger than ${max} bytes and was not stored`);
  const path = join(options.dir, `${record.id}.json`);
  const temp = join(options.dir, `.${record.id}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    if (!fs.exists(options.dir)) {
      fs.mkdirp(dirname(options.dir), 0o700);
      fs.mkdirp(options.dir, 0o700);
    }
    fs.writeFile(temp, text, 0o600);
    fs.rename(temp, path);
  } catch (error) {
    try { fs.remove(temp); } catch { /* nothing to clean */ }
    throw error instanceof HistoryError ? error : new HistoryError(`cannot store the run: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { id: record.id, path, pruned: pruneRuns(options.dir, keep, fs) };
}

/** Removes the oldest runs beyond `keep` and returns their ids. */
export function pruneRuns(dir: string, keep: number, fs: HistoryFs = nodeHistoryFs): string[] {
  checkKeep(keep, 0);
  const ids = runFiles(dir, fs);
  const doomed = ids.slice(0, Math.max(0, ids.length - keep));
  const removed: string[] = [];
  for (const id of doomed) { try { fs.remove(join(dir, `${id}.json`)); removed.push(id); } catch { /* keep going */ } }
  return removed;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Parses and validates one stored run. */
export function parseRun(text: string, expectedId?: string): StoredRun {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new HistoryError("not valid JSON"); }
  if (!isObject(raw) || raw["schema"] !== RUN_SCHEMA) throw new HistoryError(`not a ${RUN_SCHEMA} file`);
  const { id, kind, createdAt, configHash, configFile, summary, results } = raw;
  if (typeof id !== "string" || !isRunId(id) || (expectedId && id !== expectedId)) throw new HistoryError("bad run id");
  if (kind !== "attack" && kind !== "eval") throw new HistoryError("bad run kind");
  if (typeof createdAt !== "string" || typeof configHash !== "string" || typeof configFile !== "string" || !isObject(summary) || !isObject(results)) throw new HistoryError("missing fields");
  if (typeof summary["total"] !== "number" || !Array.isArray(summary["targets"]) || !summary["targets"].every(t => typeof t === "string")) throw new HistoryError("bad summary");
  return { schema: RUN_SCHEMA, id, kind, createdAt, configHash, configFile, summary: summary as unknown as RunSummary, results };
}

export interface ListResult { runs: Omit<StoredRun, "results">[]; skipped: string[] }

/** Newest first. Files that do not validate are named in `skipped`, never fatal. */
export function listRuns(dir: string, fs: HistoryFs = nodeHistoryFs): ListResult {
  const runs: ListResult["runs"] = []; const skipped: string[] = [];
  for (const id of runFiles(dir, fs).reverse()) {
    try { const { results: _results, ...rest } = parseRun(fs.readText(join(dir, `${id}.json`), MAX_RUN_BYTES), id); runs.push(rest); }
    catch { skipped.push(id); }
  }
  return { runs, skipped };
}

/** `latest`, an exact id, or a prefix of one id (at least 8 characters). */
export function resolveRunId(dir: string, ref: string, fs: HistoryFs = nodeHistoryFs): string {
  const ids = runFiles(dir, fs);
  if (ref === "latest") { const last = ids[ids.length - 1]; if (!last) throw new HistoryError("no runs stored yet"); return last; }
  if (isRunId(ref)) { if (!ids.includes(ref)) throw new HistoryError(`no run ${ref}`); return ref; }
  const found = /^[0-9A-Za-z-]{8,}$/.test(ref) ? ids.filter(id => id.startsWith(ref)) : [];
  if (found.length === 1) return found[0]!;
  throw new HistoryError(found.length > 1 ? `${ref} matches ${found.length} runs; use more characters` : `no run matches ${JSON.stringify(ref.slice(0, 40))}`);
}

export function readRun(dir: string, ref: string, fs: HistoryFs = nodeHistoryFs): StoredRun {
  const id = resolveRunId(dir, ref, fs);
  try { return parseRun(fs.readText(join(dir, `${id}.json`), MAX_RUN_BYTES), id); }
  catch (error) { throw new HistoryError(`run ${id}: ${error instanceof Error ? error.message : String(error)}`); }
}
