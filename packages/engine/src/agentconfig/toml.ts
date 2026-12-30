import { isObject } from "./util.js";

/**
 * A small reader for the TOML a coding tool's config uses: tables, strings, booleans, numbers, arrays (on one line or several) and one-line inline tables.
 * Anything else on a line is skipped. It exists so Codex's config.toml can be checked; it is not a general TOML parser.
 */
const UNSAFE = new Set(["__proto__", "constructor", "prototype"]);

function value(raw: string): unknown {
  const text = raw.trim();
  if (text.startsWith("\"")) { try { return JSON.parse(text.slice(0, text.lastIndexOf("\"") + 1)); } catch { return text.slice(1, text.lastIndexOf("\"")); } }
  if (text.startsWith("'")) return text.slice(1, Math.max(1, text.lastIndexOf("'")));
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if (text.startsWith("[")) return [...text.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map(match => (match[1] !== undefined ? match[1].replace(/\\(.)/g, "$1") : match[2]!));
  if (text.startsWith("{")) {
    const table: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const match of text.slice(0, 4000).matchAll(/([A-Za-z0-9_.-]+|"[^"]+")\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^,}]+)/g)) if (!UNSAFE.has(match[1]!.replace(/^"|"$/g, ""))) table[match[1]!.replace(/^"|"$/g, "")] = value(match[2]!);
    return table;
  }
  return undefined;
}

function stripComment(raw: string): string {
  let quote = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === "\\" && quote === "\"") i++;
      else if (ch === quote) quote = "";
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return raw.slice(0, i);
    }
  }
  return raw;
}

/** How many square brackets the text leaves open, outside quoted strings. The text has no comment. */
function openBrackets(text: string): number {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote === "\"") i++;
      else if (ch === quote) quote = "";
    } else if (ch === "\"" || ch === "'") quote = ch;
    else if (ch === "[") depth++;
    else if (ch === "]") depth--;
  }
  return depth;
}

/** The most lines and characters, line breaks included, one array may span. */
const MAX_ARRAY_LINES = 500;
const MAX_ARRAY_CHARS = 20000;

const path = (header: string): string[] => [...header.matchAll(/"([^"]*)"|'([^']*)'|([A-Za-z0-9_-]+)/g)].map(match => match[1] ?? match[2] ?? match[3]!);

const TABLE_HEADER = /^\[\[?([^\]]+)\]\]?\s*(?:#.*)?$/;
const ASSIGNMENT = /^("[^"]+"|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/;

export function parseSimpleToml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let table = root;
  const lines = text.split(/\r\n|\r|\n/).slice(0, 20000);
  const brackets: Array<number | null | undefined> = [];
  const lineBrackets = (line: number): number | null => {
    const cached = brackets[line];
    if (cached !== undefined) return cached;
    const text = stripComment(lines[line]!).trimStart();
    const depth = TABLE_HEADER.test(text) || ASSIGNMENT.test(text) ? null : openBrackets(text);
    brackets[line] = depth;
    return depth;
  };
  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!;
    if (rawLine.length > 4000) continue;
    const line = rawLine.replace(/^\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const header = TABLE_HEADER.exec(line);
    if (header) {
      table = root;
      for (const part of path(header[1]!).slice(0, 8)) { if (UNSAFE.has(part)) { table = Object.create(null) as Record<string, unknown>; break; } const next = table[part]; table = isObject(next) ? next : (table[part] = Object.create(null)) as Record<string, unknown>; }
      continue;
    }
    const pair = ASSIGNMENT.exec(line);
    if (!pair) continue;
    let raw = stripComment(pair[2]!);
    // A new table or assignment ends recovery from an incomplete array.
    let depth = raw.trimStart().startsWith("[") ? openBrackets(raw) : 0;
    if (depth > 0) {
      const last = Math.min(lines.length, index + MAX_ARRAY_LINES);
      let end = index;
      let chars = raw.length;
      // This reader takes each string to end on its own line, so each line is counted on its own, once per file.
      while (depth > 0 && end + 1 < last && lines[end + 1]!.length <= 4000 && chars + 1 + lines[end + 1]!.length <= MAX_ARRAY_CHARS) {
        const continuation = lineBrackets(end + 1);
        if (continuation === null) break;
        end++;
        depth += continuation;
        chars += 1 + lines[end]!.length;
      }
      if (depth <= 0) { raw = [raw, ...lines.slice(index + 1, end + 1).map(stripComment)].join("\n"); index = end; }
    }
    const parsed = value(raw);
    if (parsed !== undefined && !UNSAFE.has(pair[1]!.replace(/^"|"$/g, ""))) table[pair[1]!.replace(/^"|"$/g, "")] = parsed;
  }
  return root;
}
