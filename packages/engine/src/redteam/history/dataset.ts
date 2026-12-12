/**
 * Dataset files for evals: CSV, JSONL or a YAML list become `[{ vars }]` rows. Read-only input with hard limits. The path must be
 * relative to the config directory, with no `..`, and neither the file nor any directory on the way may be a symlink.
 */
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";

export const DATASET_LIMITS = { rows: 1000, bytes: 1_000_000, fieldChars: 4000, columns: 50 } as const;
export interface DatasetRow { vars: Record<string, string> }
export interface DatasetFs {
  lstat(path: string): { isFile: boolean; isSymlink: boolean; isDir: boolean; size: number };
  readText(path: string): string;
  /** Raw bytes, for binary formats such as .xlsx; a reader without it cannot load workbooks. */
  readBytes?(path: string): Buffer;
}
export const nodeDatasetFs: DatasetFs = {
  lstat: path => { const s = lstatSync(path); return { isFile: s.isFile(), isSymlink: s.isSymbolicLink(), isDir: s.isDirectory(), size: s.size }; },
  readText: path => readFileSync(path, "utf8"),
  readBytes: path => readFileSync(path),
};
export class DatasetError extends Error {}

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const fail = (message: string): never => { throw new DatasetError(message); };

/** Resolves `path` inside `baseDir` or throws. Exposed for the tests of callers. */
export function confineDatasetPath(path: string, baseDir: string, fs: DatasetFs = nodeDatasetFs): string {
  if (typeof path !== "string" || !path.trim()) return fail("dataset: path is empty");
  if (path.includes("\0")) return fail("dataset: path has a NUL byte");
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.startsWith("~")) return fail("dataset: path must be relative to the config directory");
  const parts = path.split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.some(part => part === "..")) return fail("dataset: path must not contain '..'");
  const root = resolve(baseDir);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let info;
    try { info = fs.lstat(current); } catch { return fail(`dataset: cannot read ${path}`); }
    if (info.isSymlink) return fail("dataset: symlinks are not allowed");
    if (index < parts.length - 1 ? !info.isDir : !info.isFile) return fail(`dataset: ${path} is not a regular file`);
  }
  if (current !== root && !current.startsWith(root + sep)) return fail("dataset: path leaves the config directory");
  return current;
}

export function checkName(name: string): string {
  if (!NAME.test(name) || FORBIDDEN.has(name)) return fail(`dataset: bad column name ${JSON.stringify(name.slice(0, 40))}; use letters, digits and underscores`);
  return name;
}
export function checkValue(value: unknown, where: string): string {
  const text = typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : value === null || value === undefined ? "" : fail(`dataset: ${where} must be text, a number or a boolean`);
  if (text.length > DATASET_LIMITS.fieldChars) return fail(`dataset: ${where} is longer than ${DATASET_LIMITS.fieldChars} characters`);
  if (text.includes("\0")) return fail(`dataset: ${where} has a NUL byte`);
  return text;
}
function rowFrom(raw: unknown, where: string): DatasetRow {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail(`dataset: ${where} must be an object`);
  const record = raw as Record<string, unknown>;
  const source = Object.prototype.hasOwnProperty.call(record, "vars") && typeof record["vars"] === "object" && record["vars"] !== null && !Array.isArray(record["vars"]) ? record["vars"] as Record<string, unknown> : record;
  const keys = Object.keys(source);
  if (!keys.length) return fail(`dataset: ${where} has no values`);
  if (keys.length > DATASET_LIMITS.columns) return fail(`dataset: ${where} has more than ${DATASET_LIMITS.columns} columns`);
  const vars: Record<string, string> = {};
  for (const key of keys) vars[checkName(key)] = checkValue(source[key], `${where} column ${key}`);
  return { vars };
}

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF, a BOM. Blank lines are skipped. `limits` is wider only for the pinned built-in benchmark files. */
export function parseCsv(text: string, delimiter = ",", limits: { rows: number; fieldChars: number } = DATASET_LIMITS): string[][] {
  const rows: string[][] = []; let row: string[] = []; let field = ""; let quoted = false; let touched = false;
  const push = () => { row.push(field); field = ""; touched = true; };
  const endRow = () => { push(); if (!(row.length === 1 && row[0] === "")) { rows.push(row); if (rows.length > limits.rows + 1) fail(`dataset: more than ${limits.rows} rows`); } row = []; touched = false; };
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quoted) {
      if (ch === '"') { if (body[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += ch;
      if (field.length > limits.fieldChars) fail(`dataset: a field is longer than ${limits.fieldChars} characters`);
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === delimiter) push();
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && body[i + 1] === "\n") i++; endRow(); }
    else { field += ch; if (field.length > limits.fieldChars) fail(`dataset: a field is longer than ${limits.fieldChars} characters`); }
  }
  if (quoted) fail("dataset: a quoted CSV field is not closed");
  if (touched || field !== "") endRow();
  return rows;
}

function parseText(ext: string, text: string): DatasetRow[] {
  if (ext === "csv") {
    const rows = parseCsv(text);
    const header = rows.shift();
    if (!header) return fail("dataset: the CSV file is empty");
    if (header.length > DATASET_LIMITS.columns) return fail(`dataset: more than ${DATASET_LIMITS.columns} columns`);
    const names = header.map(name => checkName(name.trim()));
    if (new Set(names).size !== names.length) return fail("dataset: duplicate column names");
    return rows.map((cells, index) => {
      if (cells.length !== names.length) return fail(`dataset: CSV row ${index + 2} has ${cells.length} fields, expected ${names.length}`);
      const vars: Record<string, string> = {};
      names.forEach((name, i) => { vars[name] = checkValue(cells[i], `CSV row ${index + 2} column ${name}`); });
      return { vars };
    });
  }
  if (ext === "jsonl" || ext === "ndjson") {
    const rows: DatasetRow[] = [];
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      if (rows.length >= DATASET_LIMITS.rows) return fail(`dataset: more than ${DATASET_LIMITS.rows} rows`);
      let raw: unknown;
      try { raw = JSON.parse(line); } catch { return fail(`dataset: line ${index + 1} is not valid JSON`); }
      rows.push(rowFrom(raw, `line ${index + 1}`));
    }
    return rows;
  }
  let raw: unknown;
  try { raw = parseYaml(text, { maxAliasCount: 20 }); } catch (error) { return fail(`dataset: YAML syntax: ${error instanceof Error ? error.message.split("\n")[0] : "error"}`); }
  if (!Array.isArray(raw)) return fail("dataset: a YAML dataset must be a list of objects");
  if (raw.length > DATASET_LIMITS.rows) return fail(`dataset: more than ${DATASET_LIMITS.rows} rows`);
  return raw.map((item, index) => rowFrom(item, `item ${index + 1}`));
}

/** Reads a dataset file. Every failure is a DatasetError with a short message. */
export function loadDataset(path: string, baseDir: string, fs: DatasetFs = nodeDatasetFs): DatasetRow[] {
  const full = confineDatasetPath(path, baseDir, fs);
  const ext = /\.(csv|jsonl|ndjson|ya?ml)$/i.exec(path)?.[1]?.toLowerCase();
  if (!ext) return fail("dataset: use a .csv, .jsonl or .yaml file");
  const size = fs.lstat(full).size;
  if (size > DATASET_LIMITS.bytes) return fail(`dataset: file is larger than ${DATASET_LIMITS.bytes} bytes`);
  let text: string;
  try { text = fs.readText(full); } catch { return fail(`dataset: cannot read ${path}`); }
  if (Buffer.byteLength(text) > DATASET_LIMITS.bytes) return fail(`dataset: file is larger than ${DATASET_LIMITS.bytes} bytes`);
  const rows = parseText(ext === "yml" ? "yaml" : ext, text);
  if (!rows.length) return fail("dataset: no rows");
  return rows;
}
