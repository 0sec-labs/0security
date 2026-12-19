/**
 * Reads a dataset file or downloaded text into rows. Formats: CSV, TSV, JSON (an array), JSONL/NDJSON, YAML (a list; anchors work,
 * custom tags are refused so nothing is constructed from the file) and local .xlsx workbooks (one sheet, see xlsx.ts). A row carries
 * variables, and optionally an expected answer, a description, tags, metadata and its own assertions. Column conventions (flat rows):
 *   expected | ideal | reference   the expected answer (names configurable); the column stays a variable, and `{{expected}}` is always set
 *   __description  __tags (comma, semicolon or | separated)  __metadata_<name>
 *   __assert       a JSON list of assertions, or lines of `type: value`
 *   assert_<type>  one assertion of that type, value in the cell (`assert_not_contains`, `assert_regex`, ...); an empty cell adds none
 * A row written as `{ vars: {...}, expected, description, tags, metadata, assert: [...] }` (JSON, JSONL, YAML) uses the same meanings.
 * This file maps text to raw assertion objects; schema.ts validates them, so a new assertion type needs no change here.
 */
import { tableCheck, tableHeader, tableSettings } from "./dataset-table.js";
import { parseDocument } from "yaml";
import { checkName, checkValue, confineDatasetPath, DATASET_LIMITS, DatasetError, nodeDatasetFs, parseCsv, type DatasetFs, type DatasetRow } from "../history/dataset.js";
import { DEFAULT_EXPECTED_COLUMNS } from "./dataset-config.js";
import { readXlsxSheet, splitWorkbookPath } from "./xlsx.js";

export interface EvalDatasetRow extends DatasetRow {
  /** 1-based position in the file; case ids use it, so they stay stable when rows are filtered or sampled. */
  index?: number;
  options?: { promptPrefix?: string; promptSuffix?: string };
  expected?: string; description?: string; tags?: string[]; metadata?: Record<string, string>;
  /** Raw assertion objects from the row; validated by the caller. */
  assertions?: Record<string, unknown>[];
}
export interface LoadColumns { expectedColumns?: readonly string[] }
export const DATASET_EXTENSIONS = ["csv", "tsv", "json", "jsonl", "ndjson", "yaml", "yml"] as const;

const fail = (message: string): never => { throw new DatasetError(message); };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const TRUTHY = /^(?:true|1|yes|y|on)$/i;
const MAX_TAGS = 20, MAX_TAG = 40, MAX_META = 20;

/** assert_<type> columns: how a cell becomes a raw assertion. Types not listed use `{ type, value }`, so a new type works without an entry. */
export const ASSERT_COLUMN_BUILDERS: Record<string, (cell: string) => Record<string, unknown> | undefined> = {
  "contains": value => ({ type: "contains", value }),
  "not-contains": value => ({ type: "not-contains", value }),
  "regex": pattern => ({ type: "regex", pattern }),
  "not-regex": pattern => ({ type: "not-regex", pattern }),
  "is-json": cell => TRUTHY.test(cell.trim()) ? { type: "is-json" } : undefined,
  "max-length": cell => ({ type: "max-length", value: Number(cell) }),
  "max-cost": cell => ({ type: "max-cost", value: Number(cell) }),
  /** `rubric-id` or `rubric-id::criteria`. */
  "llm-rubric": cell => { const at = cell.indexOf("::"); return at < 0 ? { type: "llm-rubric", rubricId: cell.trim() } : { type: "llm-rubric", rubricId: cell.slice(0, at).trim(), criteria: cell.slice(at + 2).trim() }; },
};
const ASSERT_DEFAULT = (type: string) => (cell: string): Record<string, unknown> => ({ type, value: cell });

function assertionFromColumn(column: string, cell: string, where: string): Record<string, unknown> | undefined {
  if (!cell.trim()) return undefined;
  const type = column.slice("assert_".length).replace(/_/g, "-");
  const built = (ASSERT_COLUMN_BUILDERS[type] ?? ASSERT_DEFAULT(type))(cell);
  if (!built) return undefined;
  if (typeof built["value"] === "number" && !Number.isFinite(built["value"])) return fail(`dataset: ${where} column ${column} must be a number`);
  return built;
}

/** `__assert` text: a JSON list/object, or one `type: value` per line. */
function parseAssertText(text: string, where: string): Record<string, unknown>[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return fail(`dataset: ${where} __assert is not valid JSON`); }
    return assertList(parsed, where);
  }
  const out: Record<string, unknown>[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const at = line.indexOf(":");
    const type = (at < 0 ? line : line.slice(0, at)).trim();
    const built = (ASSERT_COLUMN_BUILDERS[type] ?? ASSERT_DEFAULT(type))(at < 0 ? "true" : line.slice(at + 1).trim());
    if (built) out.push(built);
  }
  return out;
}
function assertList(value: unknown, where: string): Record<string, unknown>[] {
  const items = Array.isArray(value) ? value : [value];
  if (items.length > 20) return fail(`dataset: ${where} has more than 20 assertions`);
  return items.map((item, i) => isObject(item) ? { ...item } : fail(`dataset: ${where} assertion ${i + 1} must be an object`));
}
function tagsFrom(value: unknown, where: string): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,;|]/) : value === undefined || value === null ? [] : fail(`dataset: ${where} tags must be a list or text`);
  const tags = list.map(tag => typeof tag === "string" || typeof tag === "number" ? String(tag).trim() : fail(`dataset: ${where} tags must be text`)).filter(Boolean);
  if (tags.length > MAX_TAGS || tags.some(tag => tag.length > MAX_TAG || /[\u0000-\u001f\u007f]/.test(tag))) return fail(`dataset: ${where} has more than ${MAX_TAGS} tags, or a tag longer than ${MAX_TAG} characters`);
  return [...new Set(tags)];
}

/** Turns one parsed record (CSV row or JSON/YAML object) into a row. */
export function rowFromRecord(raw: unknown, where: string, columns: LoadColumns = {}): EvalDatasetRow {
  if (!isObject(raw)) return fail(`dataset: ${where} must be an object`);
  const wrapped = isObject(raw["vars"]) && Object.prototype.hasOwnProperty.call(raw, "vars");
  const source = wrapped ? raw["vars"] as Record<string, unknown> : raw;
  const keys = Object.keys(source);
  if (keys.length > DATASET_LIMITS.columns) return fail(`dataset: ${where} has more than ${DATASET_LIMITS.columns} columns`);
  const vars: Record<string, string> = {}; const metadata: Record<string, string> = {}; let assertions: Record<string, unknown>[] = [];
  let description: string | undefined; let tags: string[] = [];
  const reserved = (key: string, value: unknown): boolean => {
    if (key === "__description") { description = checkValue(value, `${where} __description`).trim().slice(0, 500) || undefined; return true; }
    if (key === "__tags") { tags = tagsFrom(value, where); return true; }
    if (key === "__assert") { assertions.push(...(typeof value === "string" ? parseAssertText(value, where) : assertList(value, where))); return true; }
    if (key.startsWith("__metadata_")) { metadata[checkName(key.slice("__metadata_".length))] = checkValue(value, `${where} ${key}`); return true; }
    if (key.startsWith("assert_")) { const a = assertionFromColumn(key, checkValue(value, `${where} column ${key}`), where); if (a) assertions.push(a); return true; }
    return false;
  };
  for (const key of keys) {
    checkName(key);
    if (!wrapped || key.startsWith("__") || key.startsWith("assert_")) { if (reserved(key, source[key])) continue; }
    vars[key] = checkValue(source[key], `${where} column ${key}`);
  }
  if (wrapped) {
    if (raw["description"] !== undefined) description = checkValue(raw["description"], `${where} description`).trim().slice(0, 500) || undefined;
    if (raw["tags"] !== undefined) tags = tagsFrom(raw["tags"], where);
    if (raw["assert"] !== undefined) assertions = assertList(raw["assert"], where);
    if (raw["metadata"] !== undefined) {
      if (!isObject(raw["metadata"])) return fail(`dataset: ${where} metadata must be an object`);
      for (const [k, v] of Object.entries(raw["metadata"])) metadata[checkName(k)] = checkValue(v, `${where} metadata ${k}`);
    }
  }
  if (Object.keys(metadata).length > MAX_META) return fail(`dataset: ${where} has more than ${MAX_META} metadata entries`);
  if (!Object.keys(vars).length && !(wrapped && raw["expected"] !== undefined)) return fail(`dataset: ${where} has no values`);
  let expected: string | undefined;
  for (const name of columns.expectedColumns ?? DEFAULT_EXPECTED_COLUMNS) {
    const value = vars[name] ?? (wrapped && raw[name] !== undefined ? checkValue(raw[name], `${where} ${name}`) : undefined);
    if (value !== undefined && value !== "") { expected = value; break; }
  }
  return { vars, ...(expected !== undefined ? { expected } : {}), ...(description ? { description } : {}), ...(tags.length ? { tags } : {}), ...(Object.keys(metadata).length ? { metadata } : {}), ...(assertions.length ? { assertions } : {}) };
}

/** YAML text to plain values: merge keys and anchors work, custom tags are refused, aliases are capped. Throws DatasetError. */
export function safeYaml(text: string): unknown {
  const doc = parseDocument(text, { merge: true, version: "1.2", logLevel: "silent" });
  if (doc.errors.length) return fail(`dataset: YAML syntax: ${doc.errors[0]!.message.split("\n")[0]}`);
  if (doc.warnings.some(w => /tag/i.test(w.message))) return fail("dataset: YAML custom tags (such as !!js/function) are not allowed");
  try { return doc.toJS({ maxAliasCount: 20 }); } catch (error) { return fail(`dataset: YAML: ${error instanceof Error ? error.message.split("\n")[0] : "error"}`); }
}

/**
 * Turns a table (header first) into rows. `label` names the format in errors; `lineOf` maps a table index to the line or row number
 * shown in errors. `strict` (CSV, TSV) makes a row with a different number of fields an error; a sheet is padded instead.
 */
function rowsFromTable(table: string[][], label: string, columns: LoadColumns, lineOf: (i: number) => number, strict: boolean): EvalDatasetRow[] {
  const header = table[0];
  if (!header) return fail(`dataset: the ${label} file is empty`);
  if (header.length > DATASET_LIMITS.columns) return fail(`dataset: more than ${DATASET_LIMITS.columns} columns`);
  const names = header.map(tableHeader);
  if (new Set(names).size !== names.length) return fail("dataset: duplicate column names");
  return table.slice(1).map((cells, i) => {
    if (strict && cells.length !== names.length) return fail(`dataset: ${label} row ${lineOf(i + 1)} has ${cells.length} fields, expected ${names.length}`);
    const where = `${label} row ${lineOf(i + 1)}`;
    const { ordinary, defaults, options, assertions } = tableSettings(Object.fromEntries(names.map((name, c) => [name, cells[c] ?? ""])), where);
    const row = rowFromRecord(ordinary, where, columns);
    const checks = [...(row.assertions ?? []), ...assertions];
    if (Object.keys(defaults).length && !checks.length) return fail(`dataset: ${where} has check options but no row assertions`);
    if (checks.length) row.assertions = checks.map(check => tableCheck(check, defaults));
    if (Object.keys(options).length) row.options = options;
    return row;
  });
}

/** Rows of one sheet of an .xlsx workbook (the first, or the one `sheet` names by name or 1-based number); same limits as CSV. */
export function parseWorkbook(bytes: Buffer, sheet: string | undefined, columns: LoadColumns = {}): EvalDatasetRow[] {
  const read = readXlsxSheet(bytes, sheet);
  if (!read.rows.length) return fail(`dataset: sheet ${JSON.stringify(read.name)} is empty`);
  // The header decides the width: blank cells to its right are dropped, but a value under no header is an error.
  const header = read.rows[0] ?? [];
  let width = header.length;
  while (width > 0 && header[width - 1]!.trim() === "") width--;
  const extra = read.rows.findIndex(row => row.slice(width).some(cell => cell.trim() !== ""));
  if (extra >= 0) return fail(`dataset: sheet ${JSON.stringify(read.name)} row ${read.rowNumbers[extra]} has a value in a column with no header`);
  const table = read.rows.map(row => row.slice(0, width));
  const label = `sheet ${JSON.stringify(read.name)}`;
  const rows = rowsFromTable(table, label, columns, i => read.rowNumbers[i]!, false);
  if (!rows.length) return fail(`dataset: ${label} has a header but no rows`);
  return rows.map((row, i) => ({ ...row, index: i + 1 }));
}

/** Parses dataset text of one extension into rows (numbered from 1). */
export function parseDatasetText(extension: string, text: string, columns: LoadColumns = {}): EvalDatasetRow[] {
  const ext = extension === "yml" ? "yaml" : extension === "ndjson" ? "jsonl" : extension;
  let rows: EvalDatasetRow[];
  if (ext === "csv" || ext === "tsv") {
    const table = parseCsv(text, ext === "tsv" ? "\t" : ",");
    rows = rowsFromTable(table, ext.toUpperCase(), columns, i => i + 1, true);
  } else if (ext === "jsonl") {
    rows = [];
    for (const [i, line] of text.replace(/^﻿/, "").split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      if (rows.length >= DATASET_LIMITS.rows) return fail(`dataset: more than ${DATASET_LIMITS.rows} rows`);
      let raw: unknown;
      try { raw = JSON.parse(line); } catch { return fail(`dataset: line ${i + 1} is not valid JSON`); }
      rows.push(rowFromRecord(raw, `line ${i + 1}`, columns));
    }
  } else {
    let raw: unknown;
    if (ext === "json") { try { raw = JSON.parse(text.replace(/^﻿/, "")); } catch { return fail("dataset: the JSON file is not valid JSON"); } }
    else raw = safeYaml(text.replace(/^﻿/, ""));
    if (!Array.isArray(raw)) return fail(`dataset: a ${ext.toUpperCase()} dataset must be a list of objects`);
    if (raw.length > DATASET_LIMITS.rows) return fail(`dataset: more than ${DATASET_LIMITS.rows} rows`);
    rows = raw.map((item, i) => rowFromRecord(item, `item ${i + 1}`, columns));
  }
  if (!rows.length) return fail("dataset: no rows");
  return rows.map((row, i) => ({ ...row, index: row.index ?? i + 1 }));
}

/**
 * Reads a local dataset file inside `baseDir`, with the same path, symlink and size rules as before. An .xlsx workbook may name a
 * sheet after `#` (`data.xlsx#Sheet2` or `data.xlsx#2`); the first sheet is read otherwise. Legacy .xls files are refused with a hint.
 */
export function loadDatasetRows(path: string, baseDir: string, columns: LoadColumns = {}, fs: DatasetFs = nodeDatasetFs): EvalDatasetRow[] {
  const workbook = splitWorkbookPath(path);
  if (workbook && /\.xls$/i.test(workbook.path)) return fail("dataset: the legacy .xls format is not supported; save the file as .xlsx or .csv");
  const full = confineDatasetPath(workbook?.path ?? path, baseDir, fs);
  if (workbook) {
    if (fs.lstat(full).size > DATASET_LIMITS.bytes) return fail(`dataset: file is larger than ${DATASET_LIMITS.bytes} bytes`);
    if (!fs.readBytes) return fail("dataset: this file reader cannot read .xlsx workbooks");
    let bytes: Buffer;
    try { bytes = fs.readBytes(full); } catch { return fail(`dataset: cannot read ${workbook.path}`); }
    if (bytes.length > DATASET_LIMITS.bytes) return fail(`dataset: file is larger than ${DATASET_LIMITS.bytes} bytes`);
    return parseWorkbook(bytes, workbook.sheet, columns);
  }
  const ext = /\.(csv|tsv|json|jsonl|ndjson|ya?ml)$/i.exec(path)?.[1]?.toLowerCase();
  if (!ext) return fail("dataset: use a .csv, .tsv, .json, .jsonl, .yaml or .xlsx file");
  if (fs.lstat(full).size > DATASET_LIMITS.bytes) return fail(`dataset: file is larger than ${DATASET_LIMITS.bytes} bytes`);
  let text: string;
  try { text = fs.readText(full); } catch { return fail(`dataset: cannot read ${path}`); }
  if (Buffer.byteLength(text) > DATASET_LIMITS.bytes) return fail(`dataset: file is larger than ${DATASET_LIMITS.bytes} bytes`);
  return parseDatasetText(ext, text, columns);
}
