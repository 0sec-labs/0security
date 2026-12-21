/**
 * Datasets edited in the console: `.redteam/datasets/<name>.jsonl` next to the config, one case per line in the row form the dataset
 * loader already reads (`{ vars, expected, description, tags, metadata, assert }`), so a config case with
 * `dataset: .redteam/datasets/<name>.jsonl` runs the same file from CI with `redteam evals`.
 *
 * Every save records the file's sha256 and keeps the last versions in `.redteam/datasets/.history/<name>.jsonl` (one JSON line per
 * version, with the file text), so the console can show what changed. Both files are plain text meant to be committed. A file edited
 * by hand is recorded as its own version before the next console save, so the diff never hides an outside change.
 *
 * Names are lower-case words; files are only written inside the store's folder, never through a symbolic link, and every write is a
 * temporary file renamed into place. Nothing here talks to a network.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../../shared/atomic-file.js";
import { diffLines, type DiffLine } from "../../shared/line-diff.js";
import { DATASET_LIMITS } from "../history/dataset.js";
import { validateAssertion } from "./assertions/validate.js";
import { parseDatasetText, rowFromRecord, type EvalDatasetRow } from "./dataset-load.js";
import { TEMPLATE_KEY } from "./templates.js";

export const DATASET_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** The store's folder, relative to the config's folder; a config case names `${DATASETS_DIR}/<name>.jsonl`. */
export const DATASETS_DIR = ".redteam/datasets";
export const DATASET_HISTORY_DIR = ".history";
export const DATASET_STORE_LIMITS = { versions: 20, historyBytes: 8 * 1024 * 1024, note: 200, by: 120 } as const;
export const DATASET_IMPORT_FORMATS = ["csv", "tsv", "json", "jsonl", "ndjson", "yaml", "yml"] as const;
export const DATASET_EXPORT_FORMATS = ["jsonl", "json", "csv"] as const;
export type DatasetExportFormat = (typeof DATASET_EXPORT_FORMATS)[number];

/** One case as stored and as the console edits it. `assert` holds raw assertion objects, validated on save. */
export interface DatasetCase {
  vars: Record<string, string>;
  expected?: string;
  description?: string;
  tags?: string[];
  metadata?: Record<string, string>;
  assert?: Record<string, unknown>[];
}
export interface DatasetSummary { name: string; path: string; hash: string; cases: number; bytes: number; versions: number; problem?: string }
export interface DatasetDocument { name: string; path: string; hash: string; cases: DatasetCase[]; text: string }
export interface DatasetVersion { hash: string; at: string; by?: string; note?: string; cases: number }
export interface DatasetDiff { before: { hash: string; label: string }; after: { hash: string; label: string }; lines: DiffLine[]; added: number; removed: number; changed: boolean }
export interface SaveOptions { by?: string; note?: string; /** The hash the edit started from; a different current hash is a conflict (409). */ baseHash?: string; /** Refuse when the dataset exists already. */ create?: boolean }

export class DatasetStoreError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) { super(message); this.name = "DatasetStoreError"; }
}

interface HistoryEntry { hash: string; at: string; by?: string; note?: string; text: string }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const clean = (text: string | undefined, max: number): string | undefined => text?.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, max) || undefined;
export const datasetHash = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** The path a config case names for a stored dataset, relative to the config's folder. */
export const datasetConfigPath = (name: string): string => `${DATASETS_DIR}/${name}.jsonl`;

export function checkDatasetName(name: unknown): string {
  if (typeof name !== "string" || !DATASET_NAME.test(name)) throw new DatasetStoreError("a dataset name is 1 to 64 lower-case letters, digits, '-' and '_', starting with a letter or digit");
  return name;
}

const fromRow = (row: EvalDatasetRow): DatasetCase => {
  const vars = { ...row.vars };
  // The loader also reads `expected` from a variable of that name; keep it in one place only.
  const expected = row.expected !== undefined && vars["expected"] !== row.expected ? row.expected : undefined;
  return { vars, ...(expected !== undefined ? { expected } : {}), ...(row.description ? { description: row.description } : {}), ...(row.tags?.length ? { tags: row.tags } : {}), ...(row.metadata && Object.keys(row.metadata).length ? { metadata: row.metadata } : {}), ...(row.assertions?.length ? { assert: row.assertions } : {}) };
};

/**
 * Checks one case from the browser or an import and returns it in its stored shape. Uses the dataset loader's own row rules (names,
 * lengths, tags, metadata), then validates each assertion against the schema; an assertion template reference (`$template`) is kept
 * as written, since the templates live in the config. Throws DatasetStoreError.
 */
export function normalizeCase(raw: unknown, where = "case"): DatasetCase {
  if (!isObject(raw)) throw new DatasetStoreError(`${where} must be an object`);
  for (const key of Object.keys(raw)) if (!["vars", "expected", "description", "tags", "metadata", "assert"].includes(key)) throw new DatasetStoreError(`${where}: unknown field ${JSON.stringify(key.slice(0, 40))}`);
  const vars = raw["vars"] === undefined ? {} : raw["vars"];
  if (!isObject(vars)) throw new DatasetStoreError(`${where}: vars must be an object of names to text`);
  const record: Record<string, unknown> = { vars };
  if (raw["expected"] !== undefined && raw["expected"] !== "") record["expected"] = raw["expected"];
  for (const key of ["description", "tags", "metadata", "assert"] as const) if (raw[key] !== undefined) record[key] = raw[key];
  let row: EvalDatasetRow;
  try { row = rowFromRecord(record, where, { expectedColumns: ["expected"] }); }
  catch (error) { throw new DatasetStoreError(error instanceof Error ? error.message.replace(/^dataset: /, "") : `${where} is not valid`); }
  const problems: string[] = [];
  (row.assertions ?? []).forEach((entry, i) => { if (!(TEMPLATE_KEY in entry)) validateAssertion(problems, entry, `${where} assert[${i}]`); });
  if (problems.length) throw new DatasetStoreError(problems[0]!.slice(0, 300));
  return fromRow(row);
}

/** The JSONL text of a list of cases: one `{ vars, ... }` line each, or empty for no cases. */
export function serializeCases(cases: readonly DatasetCase[]): string {
  return cases.map(item => JSON.stringify({ vars: item.vars, ...(item.expected !== undefined ? { expected: item.expected } : {}), ...(item.description ? { description: item.description } : {}), ...(item.tags?.length ? { tags: item.tags } : {}), ...(item.metadata && Object.keys(item.metadata).length ? { metadata: item.metadata } : {}), ...(item.assert?.length ? { assert: item.assert } : {}) })).map(line => `${line}\n`).join("");
}

/** Cases from stored JSONL text; an empty file has none. Throws DatasetStoreError for text the loader refuses. */
export function parseCases(text: string): DatasetCase[] {
  if (!text.trim()) return [];
  try { return parseDatasetText("jsonl", text, { expectedColumns: ["expected"] }).map(fromRow); }
  catch (error) { throw new DatasetStoreError(error instanceof Error ? error.message.replace(/^dataset: /, "") : "the file is not valid"); }
}

/** Cases from an imported file (CSV, TSV, JSON, JSONL, YAML), read with the loader's parsers and limits, then normalized. */
export function importCases(format: string, text: string): DatasetCase[] {
  const ext = format.toLowerCase().replace(/^\./, "");
  if (!(DATASET_IMPORT_FORMATS as readonly string[]).includes(ext)) throw new DatasetStoreError(`import format must be one of: ${DATASET_IMPORT_FORMATS.join(", ")}`);
  if (Buffer.byteLength(text) > DATASET_LIMITS.bytes) throw new DatasetStoreError(`the file is larger than ${DATASET_LIMITS.bytes} bytes`);
  let rows: EvalDatasetRow[];
  try { rows = parseDatasetText(ext, text); }
  catch (error) { throw new DatasetStoreError(error instanceof Error ? error.message.replace(/^dataset: /, "") : "the file is not valid"); }
  return rows.map((row, i) => normalizeCase(serializedRecord(fromRow(row)), `row ${i + 1}`));
}
const serializedRecord = (item: DatasetCase): Record<string, unknown> => JSON.parse(serializeCases([item])) as Record<string, unknown>;

const csvCell = (text: string): string => /[",\r\n]/.test(text) || /^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
/** Formula-looking cells are prefixed with `'` so a spreadsheet does not run them (matching report/tabular.ts); the loader then reads the `'` as part of the text. */
const safeCell = (text: string): string => csvCell(/^[=+\-@\t\r]/.test(text) || /^[\s\u00a0]+[=+\-@]/.test(text) ? `'${text}` : text);

/**
 * The cases as JSONL (the stored file), a JSON array, or CSV in the loader's column conventions (`__assert` holds a JSON list). CSV cells
 * that start like a spreadsheet formula get a leading `'`, as in the other CSV exports; JSONL is the lossless format.
 */
export function exportCases(cases: readonly DatasetCase[], format: DatasetExportFormat): string {
  if (format === "jsonl") return serializeCases(cases);
  if (format === "json") return `${JSON.stringify(cases.map(serializedRecord), null, 2)}\n`;
  const varNames = [...new Set(cases.flatMap(item => Object.keys(item.vars)))];
  const metaNames = [...new Set(cases.flatMap(item => Object.keys(item.metadata ?? {})))];
  const hasExpected = cases.some(item => item.expected !== undefined) && !varNames.includes("expected");
  const header = [...varNames, ...(hasExpected ? ["expected"] : []), "__description", "__tags", ...metaNames.map(name => `__metadata_${name}`), "__assert"];
  const lines = [header.join(",")];
  for (const item of cases) {
    const cells = [...varNames.map(name => item.vars[name] ?? ""), ...(hasExpected ? [item.expected ?? ""] : []), item.description ?? "", (item.tags ?? []).join(";"), ...metaNames.map(name => item.metadata?.[name] ?? ""), item.assert?.length ? JSON.stringify(item.assert) : ""];
    lines.push(cells.map(safeCell).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

export class DatasetStore {
  constructor(readonly dir: string, private readonly now: () => Date = () => new Date()) {}

  private file(name: string): string { return join(this.dir, `${checkDatasetName(name)}.jsonl`); }
  private log(name: string): string { return join(this.dir, DATASET_HISTORY_DIR, `${checkDatasetName(name)}.jsonl`); }
  private regular(path: string, label: string): boolean {
    let stat;
    try { stat = lstatSync(path); } catch { return false; }
    if (stat.isSymbolicLink() || !stat.isFile()) throw new DatasetStoreError(`${label} is not a regular file`);
    return true;
  }
  private ensureDir(path: string): void {
    let stat;
    try { stat = lstatSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) throw new DatasetStoreError("the datasets folder must be a folder, not a symbolic link");
    mkdirSync(path, { recursive: true });
  }
  private write(path: string, text: string): void { writeFileAtomic(path, text, 0o644); }
  private readText(name: string): string | undefined {
    const path = this.file(name);
    if (!this.regular(path, `${name}.jsonl`)) return undefined;
    if (lstatSync(path).size > DATASET_LIMITS.bytes) throw new DatasetStoreError(`${name}.jsonl is larger than ${DATASET_LIMITS.bytes} bytes`);
    return readFileSync(path, "utf8");
  }

  exists(name: string): boolean { return this.readText(name) !== undefined; }

  /** Every `<name>.jsonl` in the folder, sorted; a file the loader refuses is listed with its problem. */
  list(): DatasetSummary[] {
    if (!existsSync(this.dir)) return [];
    const out: DatasetSummary[] = [];
    const names = readdirSync(this.dir).filter(entry => entry.endsWith(".jsonl") && DATASET_NAME.test(entry.slice(0, -6))).map(entry => entry.slice(0, -6)).sort();
    for (const name of names) {
      try {
        const text = this.readText(name);
        if (text === undefined) continue;
        const summary = { name, path: datasetConfigPath(name), hash: datasetHash(text), bytes: Buffer.byteLength(text), versions: this.entries(name).length };
        try { out.push({ ...summary, cases: parseCases(text).length }); } catch (error) { out.push({ ...summary, cases: 0, problem: error instanceof Error ? error.message : "invalid" }); }
      } catch (error) {
        out.push({ name, path: datasetConfigPath(name), hash: "", cases: 0, bytes: 0, versions: 0, problem: error instanceof Error ? error.message : "unreadable" });
      }
    }
    return out;
  }

  read(name: string): DatasetDocument {
    const text = this.readText(name);
    if (text === undefined) throw new DatasetStoreError(`dataset '${name}' does not exist`, 404);
    return { name, path: datasetConfigPath(name), hash: datasetHash(text), cases: parseCases(text), text };
  }

  private entries(name: string): HistoryEntry[] {
    const path = this.log(name);
    if (!this.regular(path, `${DATASET_HISTORY_DIR}/${name}.jsonl`)) return [];
    if (lstatSync(path).size > DATASET_STORE_LIMITS.historyBytes * 2) throw new DatasetStoreError(`the history of '${name}' is too large`);
    const out: HistoryEntry[] = [];
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let value: unknown; try { value = JSON.parse(line); } catch { continue; }
      if (isObject(value) && typeof value["hash"] === "string" && /^[0-9a-f]{64}$/.test(value["hash"]) && typeof value["at"] === "string" && typeof value["text"] === "string") {
        out.push({ hash: value["hash"], at: value["at"], text: value["text"], ...(typeof value["by"] === "string" ? { by: value["by"] } : {}), ...(typeof value["note"] === "string" ? { note: value["note"] } : {}) });
      }
    }
    return out;
  }

  /** Appends a version, keeping the newest DATASET_STORE_LIMITS.versions entries within the byte cap. */
  private record(name: string, entry: HistoryEntry): void {
    const entries = [...this.entries(name), entry];
    let kept = entries.slice(-DATASET_STORE_LIMITS.versions);
    const size = (list: HistoryEntry[]) => list.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)) + 1, 0);
    while (kept.length > 1 && size(kept) > DATASET_STORE_LIMITS.historyBytes) kept = kept.slice(1);
    this.ensureDir(join(this.dir, DATASET_HISTORY_DIR));
    this.write(this.log(name), kept.map(item => `${JSON.stringify(item)}\n`).join(""));
  }

  /** Writes the cases (normalized first) and records the version. Returns the new hash and whether the file changed. */
  save(name: string, rawCases: readonly unknown[], options: SaveOptions = {}): { hash: string; changed: boolean; cases: number } {
    checkDatasetName(name);
    if (!Array.isArray(rawCases)) throw new DatasetStoreError("cases must be a list");
    if (rawCases.length > DATASET_LIMITS.rows) throw new DatasetStoreError(`a dataset holds at most ${DATASET_LIMITS.rows} cases`);
    const cases = rawCases.map((item, i) => normalizeCase(item, `case ${i + 1}`));
    const text = serializeCases(cases);
    if (Buffer.byteLength(text) > DATASET_LIMITS.bytes) throw new DatasetStoreError(`the dataset would be larger than ${DATASET_LIMITS.bytes} bytes`);
    const current = this.readText(name);
    if (current !== undefined && options.create) throw new DatasetStoreError(`dataset '${name}' exists already`, 409);
    if (current !== undefined && options.baseHash !== undefined && datasetHash(current) !== options.baseHash) throw new DatasetStoreError(`dataset '${name}' changed since it was opened; reload it and apply the edit again`, 409);
    if (current === undefined && options.baseHash) throw new DatasetStoreError(`dataset '${name}' does not exist`, 404);
    const hash = datasetHash(text);
    const by = clean(options.by, DATASET_STORE_LIMITS.by); const note = clean(options.note, DATASET_STORE_LIMITS.note);
    const at = this.now().toISOString();
    const last = this.entries(name).at(-1);
    if (current !== undefined && datasetHash(current) === hash) return { hash, changed: false, cases: cases.length };
    // A file edited outside the console is kept as its own version first.
    if (current !== undefined && last?.hash !== datasetHash(current)) this.record(name, { hash: datasetHash(current), at, note: last ? "edited outside the console" : "before the first console edit", text: current });
    this.ensureDir(this.dir);
    this.write(this.file(name), text);
    this.record(name, { hash, at, ...(by ? { by } : {}), ...(note ? { note } : {}), text });
    return { hash, changed: true, cases: cases.length };
  }

  /** Appends cases to a dataset, creating it when `create` is set and it does not exist. */
  append(name: string, rawCases: readonly unknown[], options: Omit<SaveOptions, "create"> & { create?: boolean } = {}): { hash: string; changed: boolean; cases: number; created: boolean } {
    const existing = this.readText(name);
    if (existing === undefined && !options.create) throw new DatasetStoreError(`dataset '${name}' does not exist`, 404);
    const before = existing === undefined ? [] : parseCases(existing);
    const { create: _create, ...rest } = options;
    return { ...this.save(name, [...before, ...rawCases], rest), created: existing === undefined };
  }

  duplicate(from: string, to: string, by?: string): { hash: string } {
    const source = this.read(from);
    if (this.exists(checkDatasetName(to))) throw new DatasetStoreError(`dataset '${to}' exists already`, 409);
    const saved = this.save(to, source.cases, { create: true, note: `copied from ${from}`, ...(by ? { by } : {}) });
    return { hash: saved.hash };
  }

  /** Deletes the file and its history. */
  remove(name: string): void {
    if (!this.exists(name)) throw new DatasetStoreError(`dataset '${name}' does not exist`, 404);
    rmSync(this.file(name));
    if (this.regular(this.log(name), "history")) rmSync(this.log(name));
  }

  /** Recorded versions, newest first, without their text. */
  history(name: string): DatasetVersion[] {
    checkDatasetName(name);
    return this.entries(name).map(entry => ({ hash: entry.hash, at: entry.at, ...(entry.by ? { by: entry.by } : {}), ...(entry.note ? { note: entry.note } : {}), cases: entry.text.split("\n").filter(line => line.trim()).length })).reverse();
  }

  /** The text of `current` (the file) or of a recorded version named by a hash prefix of 4 or more characters. */
  private textOf(name: string, ref: string): { hash: string; label: string; text: string } {
    if (ref === "current") { const doc = this.read(name); return { hash: doc.hash, label: "current", text: doc.text }; }
    if (!/^[0-9a-f]{4,64}$/.test(ref)) throw new DatasetStoreError("a version is 4 to 64 hex characters, or 'current'");
    const matches = [...new Map(this.entries(name).filter(entry => entry.hash.startsWith(ref)).map(entry => [entry.hash, entry])).values()];
    if (matches.length > 1) throw new DatasetStoreError(`version '${ref}' of '${name}' is ambiguous; give more characters`, 409);
    if (!matches.length) throw new DatasetStoreError(`'${name}' has no version ${ref}`, 404);
    return { hash: matches[0]!.hash, label: matches[0]!.hash.slice(0, 12), text: matches[0]!.text };
  }

  version(name: string, ref: string): DatasetDocument {
    const found = this.textOf(name, ref);
    return { name, path: datasetConfigPath(name), hash: found.hash, cases: parseCases(found.text), text: found.text };
  }

  /** A line diff of two versions (one case per line), with the number of added and removed lines. */
  diff(name: string, a: string, b: string): DatasetDiff {
    const before = this.textOf(name, a); const after = this.textOf(name, b);
    const strip = (text: string) => text.replace(/\n$/, "");
    const lines = diffLines(strip(before.text), strip(after.text)).filter(line => !(line.text === "" && line.op !== "same"));
    const added = lines.filter(line => line.op === "add").length; const removed = lines.filter(line => line.op === "remove").length;
    return { before: { hash: before.hash, label: before.label }, after: { hash: after.hash, label: after.label }, lines, added, removed, changed: added + removed > 0 };
  }
}
