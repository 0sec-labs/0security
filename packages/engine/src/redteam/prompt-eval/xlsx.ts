/**
 * Reads one sheet of an Excel workbook (.xlsx) into a table of text cells, with no dependency: an XLSX file is a ZIP archive of XML
 * parts, read here with node:zlib and a few bounded regular expressions. The file is untrusted, so the reader stays small and strict:
 *   - only the parts it needs are inflated (workbook, its relationships, shared strings, the chosen sheet), each with an output cap,
 *     and the total inflated size is capped too, so a ZIP bomb stops early;
 *   - encrypted entries and ZIP64 archives are refused; entry names are only looked up, never written to disk;
 *   - formulas are never evaluated (the value Excel cached when it saved the file is used), macros and external links are ignored;
 *   - a cell beyond the dataset column limit, or a sheet with more rows than the dataset row limit, is an error.
 * Cell text: shared and inline strings as written, numbers as JavaScript prints them (`0.1`, `42`), booleans as `true` / `false`,
 * errors as written (`#N/A`). A number in a cell formatted as a date or time becomes `2026-01-31`, `13:45:00` or `2026-01-31 13:45:00`.
 * The legacy binary .xls format is not read; save it as .xlsx or .csv.
 */
import { inflateRawSync } from "node:zlib";
import { DATASET_LIMITS, DatasetError } from "../history/dataset.js";

export const XLSX_LIMITS = { entries: 10_000, entryBytes: 16 * 1024 * 1024, totalBytes: 48 * 1024 * 1024 } as const;
export interface XlsxSheet { name: string; /** Excel row number (1-based) of each table row. */ rowNumbers: number[]; rows: string[][] }

const fail = (message: string): never => { throw new DatasetError(`dataset: ${message}`); };

interface ZipEntry { method: number; flags: number; compressed: number; size: number; offset: number }

/** Lists the entries of a ZIP archive from its central directory. */
function zipEntries(buf: Buffer): Map<string, ZipEntry> {
  const EOCD = 0x06054b50;
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) if (buf.readUInt32LE(i) === EOCD) { end = i; break; }
  if (end < 0) return fail("the .xlsx file is not a ZIP archive (save it from Excel as .xlsx)");
  const count = buf.readUInt16LE(end + 10), size = buf.readUInt32LE(end + 12), start = buf.readUInt32LE(end + 16);
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) return fail("ZIP64 workbooks are not supported");
  if (count > XLSX_LIMITS.entries) return fail(`the workbook has more than ${XLSX_LIMITS.entries} parts`);
  if (start + size > end) return fail("the workbook's ZIP directory is damaged");
  const entries = new Map<string, ZipEntry>();
  let at = start;
  for (let n = 0; n < count; n++) {
    if (at + 46 > end || buf.readUInt32LE(at) !== 0x02014b50) return fail("the workbook's ZIP directory is damaged");
    const nameLength = buf.readUInt16LE(at + 28), extra = buf.readUInt16LE(at + 30), comment = buf.readUInt16LE(at + 32);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
    entries.set(name, { flags: buf.readUInt16LE(at + 8), method: buf.readUInt16LE(at + 10), compressed: buf.readUInt32LE(at + 20), size: buf.readUInt32LE(at + 24), offset: buf.readUInt32LE(at + 42) });
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}

/** Returns a reader for named parts that enforces the per-part and total inflate caps. */
function partReader(buf: Buffer): (name: string) => string | undefined {
  const entries = zipEntries(buf);
  let total = 0;
  return name => {
    const entry = entries.get(name);
    if (!entry) return undefined;
    if (entry.flags & 1) return fail("encrypted workbooks are not supported");
    if (entry.size > XLSX_LIMITS.entryBytes) return fail(`a workbook part is larger than ${XLSX_LIMITS.entryBytes} bytes when unpacked`);
    const at = entry.offset;
    if (at + 30 > buf.length || buf.readUInt32LE(at) !== 0x04034b50) return fail("the workbook's ZIP data is damaged");
    const dataStart = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
    if (dataStart + entry.compressed > buf.length) return fail("the workbook's ZIP data is damaged");
    const raw = buf.subarray(dataStart, dataStart + entry.compressed);
    let out: Buffer;
    if (entry.method === 0) out = raw;
    else if (entry.method === 8) {
      try { out = inflateRawSync(raw, { maxOutputLength: XLSX_LIMITS.entryBytes }); } catch { return fail("a workbook part could not be unpacked (damaged, or larger than the limit)"); }
    } else return fail(`unsupported ZIP compression method ${entry.method}`);
    total += out.length;
    if (total > XLSX_LIMITS.totalBytes) return fail(`the workbook is larger than ${XLSX_LIMITS.totalBytes} bytes when unpacked`);
    return out.toString("utf8");
  };
}

const ENTITY = /&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/g;
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function decode(text: string): string {
  const unescaped = text.replace(ENTITY, (whole, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name) return NAMED[name]!;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
  // Excel escapes some characters in strings as _xHHHH_ (a literal "_x" is written as _x005F_x).
  return unescaped.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}
function attributes(text: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const m of text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]!] = decode(m[2] ?? m[3] ?? "");
  return out;
}
/** The text of every `<t>` run in a fragment, phonetic hints left out. */
function runText(xml: string): string {
  const body = xml.replace(/<(?:\w+:)?rPh\b[^>]*>[\s\S]*?<\/(?:\w+:)?rPh>/g, "");
  let out = "";
  for (const m of body.matchAll(/<(?:\w+:)?t\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?t>)/g)) out += decode(m[1] ?? "");
  return out;
}

/** A workbook part path from a relationship target, relative to the folder of the part that names it. */
function resolveTarget(target: string, from: string): string {
  const parts = target.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of target.replace(/^\/+/, "").split("/")) {
    if (part === "..") parts.pop(); else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}
function relationships(read: (name: string) => string | undefined, part: string): Map<string, { target: string; type: string }> {
  const slash = part.lastIndexOf("/");
  const xml = read(`${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`) ?? "";
  const out = new Map<string, { target: string; type: string }>();
  for (const m of xml.matchAll(/<(?:\w+:)?Relationship\b([^>]*)>/g)) {
    const a = attributes(m[1]!);
    if (a["Id"] && a["Target"] && a["TargetMode"] !== "External") out.set(a["Id"], { target: resolveTarget(a["Target"], part), type: a["Type"] ?? "" });
  }
  return out;
}

/** Column index (0-based) from a cell reference such as `B7`; undefined when the reference has no letters. */
function columnOf(ref: string | undefined): number | undefined {
  const letters = /^([A-Za-z]{1,3})\d*$/.exec(ref ?? "")?.[1];
  if (!letters) return undefined;
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Built-in number formats that show a date or time (ECMA-376 18.8.30, including the CJK ones). */
const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
/** For each cell style index, whether its number format shows a date or time. */
function dateStyles(xml: string): boolean[] {
  const custom = new Map<number, string>();
  for (const m of xml.matchAll(/<(?:\w+:)?numFmt\b([^>]*)>/g)) { const a = attributes(m[1]!); custom.set(Number(a["numFmtId"]), a["formatCode"] ?? ""); }
  const isDate = (id: number): boolean => {
    if (DATE_FORMAT_IDS.has(id)) return true;
    const code = custom.get(id);
    // Quoted text, escaped characters and [colour]/[condition] parts are not date codes; [h] [m] [s] elapsed times are.
    return code !== undefined && /[dmyhs]/i.test(code.replace(/"[^"]*"|\\.|\[(?![hms]+\])[^\]]*\]/gi, ""));
  };
  const xfs = /<(?:\w+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:\w+:)?cellXfs>/.exec(xml)?.[1] ?? "";
  return [...xfs.matchAll(/<(?:\w+:)?xf\b([^>]*)>/g)].map(m => isDate(Number(attributes(m[1]!)["numFmtId"] ?? 0)));
}
/** An Excel serial date as text; 1900 system unless the workbook uses the 1904 one. */
function serialDate(serial: number, base1904: boolean): string {
  // 2958465 is 9999-12-31, the last date Excel shows; anything outside 0..that stays a number.
  if (!(serial >= 0 && serial <= 2_958_465)) return String(serial);
  const iso = new Date(Math.round(((base1904 ? serial + 1462 : serial) - 25569) * 86_400) * 1000).toISOString();
  if (serial > 0 && serial < 1) return iso.slice(11, 19);
  return Number.isInteger(serial) ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

function cellText(type: string | undefined, inner: string, shared: readonly string[], date?: (n: number) => string): string {
  if (type === "inlineStr") { const is = /<(?:\w+:)?is\b[^>]*>([\s\S]*?)<\/(?:\w+:)?is>/.exec(inner); return is ? runText(is[1]!) : ""; }
  const v = /<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/.exec(inner);
  if (!v) return "";
  const raw = decode(v[1]!);
  if (type === "s") { const i = Number(raw); return Number.isInteger(i) && i >= 0 && i < shared.length ? shared[i]! : fail(`a cell names shared string ${raw.slice(0, 20)}, which does not exist`); }
  if (type === "b") return raw.trim() === "1" ? "true" : "false";
  if (type === "str" || type === "e" || type === "d") return raw;
  const n = Number(raw);
  return raw.trim() !== "" && Number.isFinite(n) ? date ? date(n) : String(n) : raw;
}

/** Picks a sheet by 1-based number or exact name; the first sheet when the selector is empty. */
function pickSheet(sheets: { name: string; rid: string }[], selector: string | undefined): { name: string; rid: string } {
  if (!sheets.length) return fail("the workbook has no sheets");
  if (selector === undefined || selector === "") return sheets[0]!;
  if (/^\d+$/.test(selector.trim())) {
    const n = Number(selector.trim());
    return n >= 1 && n <= sheets.length ? sheets[n - 1]! : fail(`sheet ${n} does not exist; the workbook has ${sheets.length} sheet${sheets.length === 1 ? "" : "s"}`);
  }
  return sheets.find(s => s.name === selector) ?? fail(`sheet ${JSON.stringify(selector.slice(0, 60))} not found; sheets: ${sheets.map(s => s.name).join(", ").slice(0, 300)}`);
}

/**
 * Reads one sheet of an .xlsx workbook. `selector` is a sheet name or a 1-based sheet number (the part after `#` in `data.xlsx#Sheet2`).
 * Returns the non-empty rows as text cells, each padded to the widest row; empty rows are left out, and `rowNumbers` keeps the Excel row
 * number of each so errors can point at it.
 */
export function readXlsxSheet(bytes: Buffer, selector?: string): XlsxSheet {
  const read = partReader(bytes);
  const workbookPart = "xl/workbook.xml";
  const workbook = read(workbookPart) ?? fail("the file is not an Excel .xlsx workbook (no xl/workbook.xml)");
  const sheets = [...workbook.matchAll(/<(?:\w+:)?sheet\b([^>]*)>/g)].map(m => { const a = attributes(m[1]!); return { name: a["name"] ?? "", rid: a["r:id"] ?? Object.entries(a).find(([k]) => /(?:^|:)id$/.test(k) && k !== "sheetId")?.[1] ?? "" }; });
  const chosen = pickSheet(sheets, selector);
  const rels = relationships(read, workbookPart);
  const sheetPart = rels.get(chosen.rid)?.target ?? `xl/worksheets/sheet${sheets.indexOf(chosen) + 1}.xml`;
  const sharedPart = [...rels.values()].find(r => /\/sharedStrings$/.test(r.type))?.target ?? "xl/sharedStrings.xml";
  const stylesPart = [...rels.values()].find(r => /\/styles$/.test(r.type))?.target ?? "xl/styles.xml";
  const dates = dateStyles(read(stylesPart) ?? "");
  const base1904 = /<(?:\w+:)?workbookPr\b[^>]*\bdate1904\s*=\s*["'](?:1|true)["']/.test(workbook);
  const asDate = (n: number) => serialDate(n, base1904);
  const shared: string[] = [];
  for (const m of (read(sharedPart) ?? "").matchAll(/<(?:\w+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?si>)/g)) shared.push(runText(m[1] ?? ""));
  const sheetXml = read(sheetPart) ?? fail(`sheet ${JSON.stringify(chosen.name)} has no data part in the workbook`);
  const rows: string[][] = []; const rowNumbers: number[] = [];
  let width = 0; let lastRow = 0;
  for (const rm of sheetXml.matchAll(/<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)) {
    const rowAttrs = attributes(rm[1]!);
    const rowNumber = Number(rowAttrs["r"]) || lastRow + 1;
    lastRow = rowNumber;
    const cells: string[] = [];
    let next = 0;
    for (const cm of (rm[2] ?? "").matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const a = attributes(cm[1]!);
      const col = columnOf(a["r"]) ?? next;
      next = col + 1;
      const text = cellText(a["t"], cm[2] ?? "", shared, dates[Number(a["s"] ?? 0)] ? asDate : undefined);
      if (text === "") continue;
      if (col >= DATASET_LIMITS.columns) return fail(`sheet ${JSON.stringify(chosen.name)} has a value in row ${rowNumber} beyond column ${DATASET_LIMITS.columns}; datasets have at most ${DATASET_LIMITS.columns} columns`);
      while (cells.length < col) cells.push("");
      cells[col] = text;
    }
    if (!cells.some(c => c.trim() !== "")) continue;
    if (rows.length > DATASET_LIMITS.rows) return fail(`more than ${DATASET_LIMITS.rows} rows`);
    rows.push(cells); rowNumbers.push(rowNumber);
    width = Math.max(width, cells.length);
  }
  for (const row of rows) while (row.length < width) row.push("");
  return { name: chosen.name, rowNumbers, rows };
}

/** Splits `data.xlsx#Sheet2` into the file path and the sheet selector. Only a `#` after the .xlsx/.xls extension starts a selector. */
export function splitWorkbookPath(reference: string): { path: string; sheet?: string } | undefined {
  const m = /\.xlsx?(#[\s\S]*)?$/i.exec(reference);
  if (!m || /[\\/]/.test(m[1] ?? "")) return undefined;
  return m[1] ? { path: reference.slice(0, -m[1].length), sheet: m[1].slice(1) } : { path: reference };
}
