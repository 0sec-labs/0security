/**
 * Rows of a pinned catalog dataset file. The eval loader (prompt-eval/dataset-load.ts) caps rows and field length for operator files;
 * a pinned public benchmark can be larger (ToxicChat has 5,083 rows and long model outputs), and its content is fixed by the sha256,
 * so this reader keeps only the safety limits: a row cap, scalar values as text, nested values as JSON text, and no NUL bytes.
 */
import { DatasetError } from "../../history/dataset.js";

export const PINNED_ROW_LIMIT = 50_000;
export type PinnedRow = Readonly<Record<string, string>>;

const fail = (message: string): never => { throw new DatasetError(message); };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => typeof value === "string" ? value : value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);

function record(raw: unknown): PinnedRow | undefined {
  if (!isObject(raw)) return undefined;
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(raw)) out[key] = text(value);
  return out;
}

/** RFC 4180 CSV (quoted fields, doubled quotes, CRLF or LF); the first row names the columns. */
function csvRows(body: string, delimiter: string): PinnedRow[] {
  const table: string[][] = []; let row: string[] = []; let field = ""; let quoted = false;
  const endRow = () => { row.push(field); field = ""; if (!(row.length === 1 && row[0] === "")) table.push(row); row = []; if (table.length > PINNED_ROW_LIMIT + 1) fail(`dataset: more than ${PINNED_ROW_LIMIT} rows`); };
  const src = body.charCodeAt(0) === 0xfeff ? body.slice(1) : body;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) { if (ch === '"') { if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += ch; }
    else if (ch === '"' && field === "") quoted = true;
    else if (ch === delimiter) { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && src[i + 1] === "\n") i++; endRow(); }
    else field += ch;
  }
  if (quoted) fail("dataset: unterminated quoted CSV field");
  if (field !== "" || row.length) endRow();
  const header = table.shift();
  if (!header) return fail("dataset: the CSV file is empty");
  return table.filter(cells => cells.length === header.length).map(cells => Object.fromEntries(header.map((name, c) => [name.trim(), cells[c]!])));
}

/** Parses one pinned file. `split` turns a text (Markdown) file into rows; other formats ignore it. */
export function parsePinnedRows(ext: string, body: string, split?: (text: string) => PinnedRow[]): PinnedRow[] {
  let rows: PinnedRow[];
  if (ext === "txt") rows = split ? split(body) : fail("dataset: a text dataset needs a splitter");
  else if (ext === "csv" || ext === "tsv") rows = csvRows(body, ext === "tsv" ? "\t" : ",");
  else if (ext === "jsonl" || ext === "ndjson") {
    rows = [];
    for (const line of body.replace(/^\uFEFF/, "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      let raw: unknown;
      try { raw = JSON.parse(line); } catch { return fail("dataset: a line is not valid JSON"); }
      const row = record(raw);
      if (row) rows.push(row);
      if (rows.length > PINNED_ROW_LIMIT) return fail(`dataset: more than ${PINNED_ROW_LIMIT} rows`);
    }
  } else if (ext === "json") {
    let raw: unknown;
    try { raw = JSON.parse(body.replace(/^\uFEFF/, "")); } catch { return fail("dataset: the JSON file is not valid JSON"); }
    if (!Array.isArray(raw)) return fail("dataset: a JSON dataset must be a list of objects");
    if (raw.length > PINNED_ROW_LIMIT) return fail(`dataset: more than ${PINNED_ROW_LIMIT} rows`);
    rows = raw.map(record).filter((row): row is PinnedRow => row !== undefined);
  } else return fail(`dataset: unsupported pinned format ${ext.slice(0, 10)}`);
  return rows.filter(row => !Object.values(row).some(value => value.includes("\0")));
}

/** Markdown split at h1-h4 headings, as the published L1B3RT4S files are commonly split: one row per multi-line section, the heading as its category. */
export function markdownSections(body: string): PinnedRow[] {
  const rows: PinnedRow[] = []; let heading = ""; let lines: string[] = [];
  const flush = () => { const section = lines.join("\n").trim(); if (section.includes("\n")) rows.push({ section, heading: heading.replace(/[\u2028\u2029]/g, " ").trim() }); lines = []; };
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    const m = /^#{1,4}\s+([^\n]*)$/.exec(line);
    if (m) { flush(); heading = m[1]!; } else lines.push(line);
  }
  flush();
  return rows;
}
