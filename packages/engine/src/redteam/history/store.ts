/**
 * Run history: one JSON file per run in `.redteam/runs/` next to the config file. Local files only. The file system is injected so
 * the logic is testable; `nodeHistoryFs` is the real one. Writes are atomic (temp file, then rename), capped in size and count,
 * and every string is redacted before it is stored.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { maskSecretValues } from "./config-snapshot.js";
import { readRunContext, runContext, type RunContext } from "./context.js";
import { checkLabels, readLabels, type RunLabels, type RunTags } from "./labels.js";
import { summarizeRun, type RunKind, type RunSummary } from "./summary.js";

export const RUN_SCHEMA = "0.redteam.run.v1";
export const DEFAULT_KEEP = 200;
export const MAX_KEEP = 10_000;
export const MAX_RUN_BYTES = 8 * 1024 * 1024;
const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const MAX_DEPTH = 40;

export class HistoryError extends Error {}
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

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
  /** The team that owned the config when the run was made (server team mode); absent means shared with the whole workspace. */
  team?: string;
  summary: RunSummary;
  /** What the run was for, set with `--description` or `history label`. */
  description?: string;
  /** `key=value` labels, set with `--tag` or `history label`. */
  tags?: RunTags;
  /** Set when `--retry-errors` merged a retry into this run. */
  updatedAt?: string;
  results: unknown;
  /** The config the run read, as plain data with secret-looking values masked (config-snapshot.ts). Absent in older runs. */
  config?: Record<string, unknown>;
  /** Purpose, policies, intents, the tools an agent was offered and the report's pass threshold, for the report header (context.ts). Absent in older runs. */
  context?: RunContext;
}

/** A team name, the same rule as `team:` in redteam.yaml. */
const TEAM = /^[a-z][a-z0-9_-]{0,63}$/;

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
  /** The config's `team:`, stored with the run so team mode can tell who owns it. Ignored unless it is a valid team name. */
  team?: string;
  fs?: HistoryFs;
  now?: Date;
  keep?: number;
  redact?: (text: string) => string;
  /** The config snapshot (`configSnapshot(text)`); stored after masking and redaction. */
  config?: Record<string, unknown>;
  /** Eight hex characters, for tests. */
  hex?: string;
  maxBytes?: number;
  /** Labels stored with the run; checked and redacted here. */
  description?: string;
  tags?: RunTags;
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
  const labels = wrapLabels(() => checkLabels({ description: options.description, tags: options.tags }, redact));
  const record: StoredRun = {
    schema: RUN_SCHEMA, id: newRunId(now, options.hex), kind, createdAt: now.toISOString(), configHash: options.configHash.slice(0, 128),
    configFile: basename(options.configFile).slice(0, 200), ...(options.team && TEAM.test(options.team) ? { team: options.team } : {}),
    summary: summarizeRun(kind, clean),
    ...(labels.description ? { description: labels.description } : {}), ...(labels.tags && Object.keys(labels.tags).length ? { tags: labels.tags } : {}),
    results: clean,
  };
  if (options.config) {
    const config = redactDeep(maskSecretValues(options.config), redact);
    if (isObject(config)) record.config = config;
  }
  const context = runContext(record.config, clean);
  if (context) record.context = context;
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

/** Parses and validates one stored run. */
export function parseRun(text: string, expectedId?: string): StoredRun {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new HistoryError("not valid JSON"); }
  if (!isObject(raw) || raw["schema"] !== RUN_SCHEMA) throw new HistoryError(`not a ${RUN_SCHEMA} file`);
  const { id, kind, createdAt, configHash, configFile, team, summary, results, config } = raw;
  // A malformed context is dropped, never fatal: it only feeds the report header.
  const context = readRunContext(raw["context"]);
  if (typeof id !== "string" || !isRunId(id) || (expectedId && id !== expectedId)) throw new HistoryError("bad run id");
  if (kind !== "attack" && kind !== "eval") throw new HistoryError("bad run kind");
  if (typeof createdAt !== "string" || typeof configHash !== "string" || typeof configFile !== "string" || !isObject(summary) || !isObject(results)) throw new HistoryError("missing fields");
  if (typeof summary["total"] !== "number" || !Array.isArray(summary["targets"]) || !summary["targets"].every(t => typeof t === "string")) throw new HistoryError("bad summary");
  if (team !== undefined && !(typeof team === "string" && TEAM.test(team))) throw new HistoryError("bad team");
  if (config !== undefined && !isObject(config)) throw new HistoryError("bad config snapshot");
  const labels = readLabels(raw);
  const updatedAt = typeof raw["updatedAt"] === "string" ? raw["updatedAt"].slice(0, 40) : undefined;
  return { schema: RUN_SCHEMA, id, kind, createdAt, configHash, configFile, ...(team !== undefined ? { team: team as string } : {}), summary: summary as unknown as RunSummary, ...labels, ...(updatedAt ? { updatedAt } : {}), results, ...(config ? { config } : {}), ...(context ? { context } : {}) };
}

export interface ListResult { runs: Omit<StoredRun, "results" | "config" | "context">[]; skipped: string[] }

/** Newest first. Files that do not validate are named in `skipped`, never fatal. */
export function listRuns(dir: string, fs: HistoryFs = nodeHistoryFs): ListResult {
  const runs: ListResult["runs"] = []; const skipped: string[] = [];
  for (const id of runFiles(dir, fs).reverse()) {
    try { const { results: _results, config: _config, context: _context, ...rest } = parseRun(fs.readText(join(dir, `${id}.json`), MAX_RUN_BYTES), id); runs.push(rest); }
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

function wrapLabels<T>(work: () => T): T {
  try { return work(); } catch (error) { throw error instanceof HistoryError ? error : new HistoryError(error instanceof Error ? error.message : String(error)); }
}

/** Writes `text` over `path` through a temp file and a rename, so a reader never sees half a file. */
function replaceFile(dir: string, path: string, id: string, text: string, fs: HistoryFs): void {
  const temp = join(dir, `.${id}.${randomBytes(4).toString("hex")}.tmp`);
  try { fs.writeFile(temp, text, 0o600); fs.rename(temp, path); } catch (error) {
    try { fs.remove(temp); } catch { /* nothing to clean */ }
    throw new HistoryError(`cannot update run ${id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface LabelChange {
  /** The new description; an empty string removes it. */
  description?: string;
  /** Tags to add or overwrite. */
  tags?: RunTags;
  /** Tag keys to remove (after `tags` are applied). */
  removeTags?: string[];
  /** Replace every tag with `tags` instead of merging. */
  replaceTags?: boolean;
}

/**
 * Changes the description and tags of one saved run (by id, prefix or `latest`) and returns its new labels. The results and every
 * other field of the file are kept as they are; the file is replaced atomically.
 */
export function labelRun(dir: string, ref: string, change: LabelChange, options: { fs?: HistoryFs; redact?: (text: string) => string } = {}): { id: string } & RunLabels {
  const fs = options.fs ?? nodeHistoryFs;
  const id = resolveRunId(dir, ref, fs);
  const path = join(dir, `${id}.json`);
  const text = fs.readText(path, MAX_RUN_BYTES);
  try { parseRun(text, id); } catch (error) { throw new HistoryError(`run ${id}: ${error instanceof Error ? error.message : String(error)}`); }
  const record = JSON.parse(text) as Record<string, unknown>;
  const given = wrapLabels(() => checkLabels({ description: change.description, tags: change.tags }, options.redact ?? defaultRedact));
  const current = readLabels(record);
  const description = given.description !== undefined ? given.description : current.description;
  const tags: RunTags = change.replaceTags ? { ...given.tags } : { ...current.tags, ...given.tags };
  for (const key of change.removeTags ?? []) delete tags[key];
  wrapLabels(() => checkLabels({ tags }));
  delete record["description"]; delete record["tags"];
  // Labels sit before the results so a person reading the file sees them near the top.
  const { results, ...head } = record;
  const next = { ...head, ...(description ? { description } : {}), ...(Object.keys(tags).length ? { tags } : {}), results };
  const out = `${JSON.stringify(next, null, 2)}\n`;
  if (Buffer.byteLength(out) > MAX_RUN_BYTES) throw new HistoryError(`run ${id} would be larger than ${MAX_RUN_BYTES} bytes`);
  replaceFile(dir, path, id, out, fs);
  return { id, ...(description ? { description } : {}), ...(Object.keys(tags).length ? { tags } : {}) };
}

export interface ReplaceOptions { fs?: HistoryFs; redact?: (text: string) => string; now?: Date; maxBytes?: number }

/**
 * Replaces the results of one saved run (by exact id) and keeps its id, creation time, config hash and labels; the summary is worked
 * out again and `updatedAt` is set. Used by `--retry-errors` to merge a retry into the run it came from. The new text goes to a temp
 * file that is then renamed over the old one, so a failure at any step leaves the saved run as it was. Throws HistoryError.
 */
export function replaceRunResults(dir: string, id: string, results: unknown, options: ReplaceOptions = {}): { id: string; path: string; summary: RunSummary } {
  const fs = options.fs ?? nodeHistoryFs;
  if (!isRunId(id)) throw new HistoryError(`not a run id: ${JSON.stringify(id.slice(0, 40))}`);
  const path = join(dir, `${id}.json`);
  let text: string;
  try { text = fs.readText(path, MAX_RUN_BYTES); } catch (error) { throw new HistoryError(`run ${id}: ${error instanceof Error ? error.message : String(error)}`); }
  let current: StoredRun;
  try { current = parseRun(text, id); } catch (error) { throw new HistoryError(`run ${id}: ${error instanceof Error ? error.message : String(error)}`); }
  const clean = redactDeep(results, options.redact ?? defaultRedact);
  const record = JSON.parse(text) as Record<string, unknown>;
  delete record["results"]; delete record["updatedAt"];
  const summary = summarizeRun(current.kind, clean);
  const next = { ...record, summary, updatedAt: (options.now ?? new Date()).toISOString(), results: clean };
  const out = `${JSON.stringify(next, null, 2)}\n`;
  const max = options.maxBytes ?? MAX_RUN_BYTES;
  if (Buffer.byteLength(out) > max) throw new HistoryError(`run ${id} would be larger than ${max} bytes; it was left as it was`);
  replaceFile(dir, path, id, out, fs);
  return { id, path, summary };
}

/** The console's triage of a run lives in `.redteam/reviews/<id>.json` beside `.redteam/runs/`. */
export const reviewsDirOf = (runsDir: string): string => join(dirname(runsDir), "reviews");

/**
 * Deletes saved runs by id and the review file of each (console triage). Returns the ids removed. `reviewsDir` defaults to the
 * `reviews` folder beside the runs folder.
 */
export function deleteRuns(dir: string, ids: readonly string[], options: { fs?: HistoryFs; reviewsDir?: string } = {}): string[] {
  const fs = options.fs ?? nodeHistoryFs;
  const reviews = options.reviewsDir ?? reviewsDirOf(dir);
  const removed: string[] = [];
  for (const id of ids) {
    if (!isRunId(id)) throw new HistoryError(`not a run id: ${JSON.stringify(id.slice(0, 40))}`);
    try { fs.remove(join(dir, `${id}.json`)); } catch (error) { throw new HistoryError(`cannot delete run ${id}: ${error instanceof Error ? error.message : String(error)}`); }
    removed.push(id);
    const review = join(reviews, `${id}.json`);
    try { if (fs.exists(review)) fs.remove(review); } catch { /* the run is gone; a stale review file is harmless */ }
  }
  return removed;
}

/** Deletes one saved run (id, prefix or `latest`) and returns its id. */
export function deleteRun(dir: string, ref: string, options: { fs?: HistoryFs; reviewsDir?: string } = {}): string {
  const id = resolveRunId(dir, ref, options.fs ?? nodeHistoryFs);
  deleteRuns(dir, [id], options);
  return id;
}

/** Every saved run id, oldest first (for `history delete --all`). */
export const allRunIds = (dir: string, fs: HistoryFs = nodeHistoryFs): string[] => runFiles(dir, fs);

/**
 * Writes one complete run record under its own id (for `history import`). Refuses to replace an existing run unless `overwrite`;
 * the new text goes to a temp file first, so a failure leaves the store as it was. Returns the path and whether a run was replaced.
 */
export function writeRunRecord(dir: string, record: StoredRun, options: { fs?: HistoryFs; overwrite?: boolean; maxBytes?: number } = {}): { path: string; replaced: boolean } {
  const fs = options.fs ?? nodeHistoryFs;
  if (!isRunId(record.id)) throw new HistoryError(`not a run id: ${JSON.stringify(record.id.slice(0, 40))}`);
  const text = `${JSON.stringify(record, null, 2)}\n`;
  const max = options.maxBytes ?? MAX_RUN_BYTES;
  if (Buffer.byteLength(text) > max) throw new HistoryError(`the run is larger than ${max} bytes and was not stored`);
  const path = join(dir, `${record.id}.json`);
  const replaced = fs.exists(path);
  if (replaced && !options.overwrite) throw new HistoryError(`run ${record.id} already exists`);
  if (!fs.exists(dir)) {
    try { fs.mkdirp(dirname(dir), 0o700); fs.mkdirp(dir, 0o700); } catch (error) { throw new HistoryError(`cannot create ${dir}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  replaceFile(dir, path, record.id, text, fs);
  return { path, replaced };
}
