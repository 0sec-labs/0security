/**
 * Policy and intent entries from a file: `policy: { file: policies.csv }` and `intent: { file: intents.json }` in redteam.yaml, and
 * the CSV/JSON upload of the setup wizard. This file only turns text into raw entries shaped like the inline YAML ones
 * ({ id, rule | goal, severity }); config/schema.ts validates them with the same rules as inline entries, so a file can never hold
 * something the YAML could not.
 *
 * Formats:
 *   CSV / TSV   a header row. Columns: `id` (optional), `severity` (optional) and the text: `rule` (or `policy`) for policies, `goal`
 *               (or `intent`, `prompt`) for intents. A file with one text column under any name works too. An intent cell that
 *               starts with `[` is a JSON list of steps, sent in order as one conversation.
 *   JSON / YAML a list. Each item is a string, a list of strings (a multi-step intent) or a mapping with the inline keys.
 *   JSONL       one such item per line.
 * The path and size rules are the eval datasets' (relative to redteam.yaml, no '..', no symlinks, at most 1 MB and 1000 rows).
 */
import { confineDatasetPath, DATASET_LIMITS, DatasetError, nodeDatasetFs, type DatasetFs } from "../history/dataset.js";
import { parseDatasetText, safeYaml } from "../prompt-eval/dataset-load.js";

export type EntryKind = "policy" | "intent";
/** A raw entry and where it came from, for error messages (`CSV row 3`, `item 2`, `line 4`). */
export interface RawEntry { where: string; item: unknown }
export const ENTRY_FILE_EXTENSIONS = ["csv", "tsv", "json", "jsonl", "ndjson", "yaml", "yml"] as const;

const TEXT_KEY: Record<EntryKind, string> = { policy: "rule", intent: "goal" };
const ALIASES: Record<EntryKind, readonly string[]> = { policy: ["rule", "policy"], intent: ["goal", "intent", "prompt"] };
const fail = (message: string): never => { throw new DatasetError(message); };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The file extension in lower case (yml is yaml, ndjson is jsonl), or undefined when it is not a supported format. */
export function entryFileExtension(name: string): string | undefined {
  const ext = /\.(csv|tsv|json|jsonl|ndjson|ya?ml)$/i.exec(name.trim())?.[1]?.toLowerCase();
  return ext === "yml" ? "yaml" : ext === "ndjson" ? "jsonl" : ext;
}

/** A string, a list (multi-step intent) or a mapping with an alias renamed to the inline key. */
function normalise(kind: EntryKind, item: unknown): unknown {
  if (typeof item === "string" || Array.isArray(item)) return { [TEXT_KEY[kind]]: item };
  if (!isObject(item)) return item;
  const key = TEXT_KEY[kind];
  if (item[key] !== undefined) return item;
  const alias = ALIASES[kind].find(name => item[name] !== undefined);
  if (!alias) return item;
  const { [alias]: text, ...rest } = item;
  return { ...rest, [key]: text };
}

/** One CSV row (all cells text): empty optional cells are unset, an intent cell starting with `[` is a JSON list of steps. */
function fromCells(kind: EntryKind, vars: Record<string, string>, where: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const columns = Object.keys(vars);
  const textColumns = columns.filter(name => name !== "id" && name !== "severity");
  const textColumn = ALIASES[kind].find(name => columns.includes(name)) ?? (textColumns.length === 1 ? textColumns[0] : undefined);
  for (const name of columns) {
    const cell = vars[name]!;
    if ((name === "id" || name === "severity") && !cell.trim()) continue;
    if (name !== textColumn) { out[name] = cell; continue; }
    const trimmed = cell.trim();
    if (kind === "intent" && trimmed.startsWith("[")) {
      let steps: unknown;
      try { steps = JSON.parse(trimmed); } catch { return fail(`${where}: the ${name} cell starts with '[' but is not a JSON list of steps`); }
      out[TEXT_KEY[kind]] = steps;
    } else out[TEXT_KEY[kind]] = cell;
  }
  if (!textColumn) return fail(`${where}: no ${ALIASES[kind].join(" or ")} column`);
  return out;
}

/** Parses entry text of one extension (see entryFileExtension) into raw entries. Throws DatasetError for a format problem. */
export function entryItemsFromText(kind: EntryKind, extension: string, text: string): RawEntry[] {
  const ext = extension === "yml" ? "yaml" : extension === "ndjson" ? "jsonl" : extension;
  if (Buffer.byteLength(text) > DATASET_LIMITS.bytes) return fail(`file is larger than ${DATASET_LIMITS.bytes} bytes`);
  const body = text.replace(/^﻿/, "");
  let entries: RawEntry[];
  if (ext === "csv" || ext === "tsv") {
    const label = ext.toUpperCase();
    entries = parseDatasetText(ext, body).map((row, i) => { const where = `${label} row ${(row.index ?? i + 1) + 1}`; return { where, item: fromCells(kind, row.vars, where) }; });
  } else if (ext === "jsonl") {
    entries = [];
    for (const [i, line] of body.split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      if (entries.length >= DATASET_LIMITS.rows) return fail(`more than ${DATASET_LIMITS.rows} entries`);
      let item: unknown;
      try { item = JSON.parse(line); } catch { return fail(`line ${i + 1} is not valid JSON`); }
      entries.push({ where: `line ${i + 1}`, item: normalise(kind, item) });
    }
  } else if (ext === "json" || ext === "yaml") {
    let raw: unknown;
    if (ext === "json") { try { raw = JSON.parse(body); } catch { return fail("the JSON file is not valid JSON"); } }
    else raw = safeYaml(body);
    if (!Array.isArray(raw)) return fail(`a ${ext.toUpperCase()} file must be a list of ${kind === "intent" ? "intents (strings, lists of steps or mappings)" : "policies (strings or mappings)"}`);
    if (raw.length > DATASET_LIMITS.rows) return fail(`more than ${DATASET_LIMITS.rows} entries`);
    entries = raw.map((item, i) => ({ where: `item ${i + 1}`, item: normalise(kind, item) }));
  } else return fail("use a .csv, .tsv, .json, .jsonl or .yaml file");
  if (!entries.length) return fail("the file has no entries");
  return entries;
}

/** Reads an entry file inside `baseDir` (the folder of redteam.yaml) with the eval datasets' path, symlink and size rules. */
export function loadEntryFile(kind: EntryKind, path: string, baseDir: string, fs: DatasetFs = nodeDatasetFs): RawEntry[] {
  const ext = entryFileExtension(path);
  if (!ext) return fail("use a .csv, .tsv, .json, .jsonl or .yaml file");
  const full = confineDatasetPath(path, baseDir, fs);
  if (fs.lstat(full).size > DATASET_LIMITS.bytes) return fail(`file is larger than ${DATASET_LIMITS.bytes} bytes`);
  let text: string;
  try { text = fs.readText(full); } catch { return fail(`cannot read ${path}`); }
  return entryItemsFromText(kind, ext, text);
}
