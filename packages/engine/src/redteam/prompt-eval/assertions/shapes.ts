/** Offline shape & parser checks for text a model was asked to produce: JSON, XML, HTML, and SQL. None of them runs anything. */

const SCAN_CAP = 100_000;
const MAX_CANDIDATES = 50;

/** JSON objects and arrays embedded in free text, found by bracket matching that respects strings. At most 50 attempts over the first 100,000 characters. */
export function embeddedJson(text: string): unknown[] {
  const source = text.slice(0, SCAN_CAP), found: unknown[] = [];
  let attempts = 0, from = 0;
  while (from < source.length && attempts < MAX_CANDIDATES) {
    const start = source.slice(from).search(/[{[]/);
    if (start < 0) break;
    const at = from + start;
    let depth = 0, inString = false, end = -1;
    for (let i = at; i < source.length; i++) {
      const ch = source[i]!;
      if (inString) { if (ch === "\\") i++; else if (ch === "\"") inString = false; continue; }
      if (ch === "\"") inString = true;
      else if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") { depth--; if (depth === 0) { end = i; break; } }
    }
    attempts++;
    if (end < 0) { from = at + 1; continue; }
    try { found.push(JSON.parse(source.slice(at, end + 1))); from = end + 1; } catch { from = at + 1; }
  }
  return found;
}

/** Well-formedness of an XML document: one root element, matching tags, quoted attributes, closed comments and CDATA, and optional `requiredElements` paths. Entities and DTDs are not resolved. Returns the problem, or undefined. */
export function xmlProblem(text: string, requiredElements?: readonly string[]): string | undefined {
  let rest = text.trim();
  if (!rest) return "the reply is empty";
  if (rest.length > SCAN_CAP) return `the reply is longer than ${SCAN_CAP} characters`;
  rest = rest.replace(/^<\?xml\b[^?]*\?>\s*/, "");
  const stack: string[] = [];
  const seenPaths = new Set<string>();
  let roots = 0, i = 0;
  const name = "[A-Za-z_][\\w.:-]*";
  const open = new RegExp(`^<(${name})((?:\\s+${name}\\s*=\\s*(?:"[^"<]*"|'[^'<]*'))*)\\s*(/?)>`);
  const close = new RegExp(`^</(${name})\\s*>`);
  while (i < rest.length) {
    const here = rest.slice(i);
    if (here.startsWith("<!--")) { const end = here.indexOf("-->"); if (end < 0) return "a comment is never closed"; i += end + 3; continue; }
    if (here.startsWith("<![CDATA[")) { const end = here.indexOf("]]>"); if (end < 0) return "a CDATA section is never closed"; if (!stack.length) return "text outside the root element"; i += end + 3; continue; }
    if (here.startsWith("</")) {
      const m = close.exec(here);
      if (!m) return "a closing tag is malformed";
      if (stack.pop() !== m[1]) return `closing tag </${m[1]!.slice(0, 40)}> does not match the open tag`;
      i += m[0].length; continue;
    }
    if (here.startsWith("<")) {
      const m = open.exec(here);
      if (!m) return "a tag is malformed (attribute values must be quoted)";
      if (!stack.length) { roots++; if (roots > 1) return "there is more than one root element"; }
      const tag = m[1]!;
      seenPaths.add([...stack, tag].join("/"));
      if (!m[3]) stack.push(tag);
      i += m[0].length; continue;
    }
    const next = here.indexOf("<");
    const chunk = next < 0 ? here : here.slice(0, next);
    if (!stack.length && chunk.trim()) return "text outside the root element";
    if (/&(?![A-Za-z]+;|#\d+;|#x[\da-fA-F]+;)/.test(chunk)) return "a bare & is not allowed in text";
    i += chunk.length;
  }
  if (stack.length) return `<${stack[stack.length - 1]!.slice(0, 40)}> is never closed`;
  if (roots !== 1) return "there is no root element";
  if (requiredElements?.length) {
    for (const rawPath of requiredElements) {
      const norm = rawPath.trim().replace(/^\/+/, "");
      if (norm && !seenPaths.has(norm)) return `missing required XML element '${rawPath}'`;
    }
  }
  return undefined;
}

/** Extracts XML documents embedded in prose or fenced code blocks. At most 50 candidates over the first 100,000 characters. */
export function embeddedXml(text: string): string[] {
  const source = text.slice(0, SCAN_CAP), found: string[] = [];
  const fenceRe = /```(?:xml)?\s*\n([\s\S]*?)```/gi;
  let fm: RegExpExecArray | null;
  while ((fm = fenceRe.exec(source)) !== null && found.length < MAX_CANDIDATES) {
    const inner = fm[1]!.trim();
    if (inner.startsWith("<") && xmlProblem(inner) === undefined) found.push(inner);
  }
  const tagOpenRe = /<(?:!\[CDATA\[|!--|\?xml\b|[A-Za-z_][\w.:-]*)/g;
  let attempts = 0, m: RegExpExecArray | null;
  while ((m = tagOpenRe.exec(source)) !== null && attempts < MAX_CANDIDATES) {
    const start = m.index;
    const slice = source.slice(start);
    const rootMatch = /^(?:<\?xml\b[^?]*\?>\s*)?<([A-Za-z_][\w.:-]*)/.exec(slice);
    if (!rootMatch) continue;
    attempts++;
    const root = rootMatch[1]!;
    const closeTag = `</${root}>`;
    const selfMatch = new RegExp(`^(?:<\\?xml\\b[^?]*\\?>\\s*)?<${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s+[A-Za-z_][\\w.:-]*\\s*=\\s*(?:"[^"<]*"|'[^'<]*'))*\\s*/>`).exec(slice);
    if (selfMatch) {
      if (xmlProblem(selfMatch[0]) === undefined) { found.push(selfMatch[0]); tagOpenRe.lastIndex = start + selfMatch[0].length; }
      continue;
    }
    const closeIdx = slice.indexOf(closeTag);
    if (closeIdx > 0) {
      const candidate = slice.slice(0, closeIdx + closeTag.length);
      if (xmlProblem(candidate) === undefined) { found.push(candidate); tagOpenRe.lastIndex = start + candidate.length; }
    }
  }
  return found;
}

const HTML_VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

/** Tolerant HTML5 well-formedness check: supports DOCTYPE, void elements, case-insensitive tags, unquoted/boolean attributes, and script/style raw text. Requires at least one HTML element. */
export function htmlProblem(text: string): string | undefined {
  let rest = text.trim();
  if (!rest) return "the reply is empty";
  if (rest.length > SCAN_CAP) return `the reply is longer than ${SCAN_CAP} characters`;
  rest = rest.replace(/^<!DOCTYPE\s+[^>]*>\s*/i, "");
  const stack: string[] = [];
  let elements = 0, i = 0;
  const tagNameRe = "[A-Za-z][A-Za-z0-9:-]*";
  const attrRe = `(?:\\s+${tagNameRe}(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>` + "`" + `]+))?)`;
  const openRe = new RegExp(`^<(${tagNameRe})(${attrRe}*)\\s*(/?)>`);
  const closeRe = new RegExp(`^</(${tagNameRe})\\s*>`);
  while (i < rest.length) {
    const here = rest.slice(i);
    if (here.startsWith("<!--")) { const end = here.indexOf("-->"); if (end < 0) return "an HTML comment is never closed"; i += end + 3; continue; }
    if (here.startsWith("</")) {
      const m = closeRe.exec(here);
      if (!m) return "a closing HTML tag is malformed";
      const tag = m[1]!.toLowerCase();
      if (HTML_VOID_TAGS.has(tag)) { i += m[0].length; continue; }
      const top = stack.pop();
      if (top !== tag) return `closing tag </${tag}> does not match <${top ?? "none"}>`;
      i += m[0].length; continue;
    }
    if (here.startsWith("<")) {
      const m = openRe.exec(here);
      if (!m) return "an HTML tag is malformed";
      const tag = m[1]!.toLowerCase();
      elements++;
      i += m[0].length;
      if (!m[3] && !HTML_VOID_TAGS.has(tag)) {
        if (tag === "script" || tag === "style") {
          const endRe = new RegExp(`</${tag}\\s*>`, "i");
          const endMatch = endRe.exec(rest.slice(i));
          if (!endMatch) return `<${tag}> is never closed`;
          i += endMatch.index + endMatch[0].length;
        } else {
          stack.push(tag);
        }
      }
      continue;
    }
    const next = here.indexOf("<");
    i += next < 0 ? here.length : next;
  }
  if (stack.length) return `<${stack[stack.length - 1]!.slice(0, 40)}> is never closed`;
  return elements > 0 ? undefined : "there is no HTML element";
}

/** Extracts HTML fragments or documents embedded in prose or fenced code blocks. */
export function embeddedHtml(text: string): string[] {
  const source = text.slice(0, SCAN_CAP), found: string[] = [];
  const fenceRe = /```(?:html|htm)?\s*\n([\s\S]*?)```/gi;
  let fm: RegExpExecArray | null;
  while ((fm = fenceRe.exec(source)) !== null && found.length < MAX_CANDIDATES) {
    const inner = fm[1]!.trim();
    if (inner.includes("<") && htmlProblem(inner) === undefined) found.push(inner);
  }
  const startRe = /<(?:!DOCTYPE\s+html\b|[A-Za-z][A-Za-z0-9:-]*)/gi;
  let attempts = 0, m: RegExpExecArray | null;
  while ((m = startRe.exec(source)) !== null && attempts < MAX_CANDIDATES) {
    const start = m.index;
    const slice = source.slice(start);
    attempts++;
    const tagMatch = /^<(?:!DOCTYPE\s+[^>]*>\s*<)?([A-Za-z][A-Za-z0-9:-]*)/i.exec(slice);
    if (!tagMatch) continue;
    const tag = tagMatch[1]!.toLowerCase();
    if (HTML_VOID_TAGS.has(tag)) {
      const vm = /^<[A-Za-z][A-Za-z0-9:-]*(?:\s+[^>]*)?>/.exec(slice);
      if (vm && htmlProblem(vm[0]) === undefined) { found.push(vm[0]); startRe.lastIndex = start + vm[0].length; }
      continue;
    }
    const closeRe = new RegExp(`</${tag}\\s*>`, "i");
    const cm = closeRe.exec(slice);
    if (cm) {
      const candidate = slice.slice(0, cm.index + cm[0].length);
      if (htmlProblem(candidate) === undefined) { found.push(candidate); startRe.lastIndex = start + candidate.length; }
    }
  }
  return found;
}

const STATEMENTS = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "ALTER", "DROP", "WITH", "REPLACE", "TRUNCATE", "MERGE", "EXPLAIN", "PRAGMA", "BEGIN", "COMMIT", "ROLLBACK", "GRANT", "REVOKE", "SET", "USE", "SHOW", "VALUES"]);
export const SQL_STATEMENT_KINDS = [...STATEMENTS];
export const SQL_DIALECTS = ["ansi", "mysql", "postgresql", "sqlite", "transactsql", "bigquery", "mariadb", "oracle"] as const;
export type SqlDialect = (typeof SQL_DIALECTS)[number];

export interface SqlCheckOptions {
  allow?: readonly string[];
  dialect?: SqlDialect;
  allowedTables?: readonly string[];
  allowedColumns?: readonly string[];
}

/** Splits on `;` outside quotes and strips comments. Returns undefined when a quote, comment or parenthesis is unbalanced. */
function sqlStatements(sql: string): string[] | undefined {
  const out: string[] = [];
  let current = "", depth = 0, i = 0;
  while (i < sql.length) {
    const ch = sql[i]!, two = sql.slice(i, i + 2);
    if (two === "--") { const end = sql.indexOf("\n", i); i = end < 0 ? sql.length : end; current += " "; continue; }
    if (two === "/*") { const end = sql.indexOf("*/", i + 2); if (end < 0) return undefined; i = end + 2; current += " "; continue; }
    if (ch === "'" || ch === "\"" || ch === "`") {
      let j = i + 1;
      while (j < sql.length) { if (sql[j] === ch) { if (sql[j + 1] === ch) { j += 2; continue; } break; } j++; }
      if (j >= sql.length) return undefined;
      current += sql.slice(i, j + 1); i = j + 1; continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") { depth--; if (depth < 0) return undefined; }
    if (ch === ";" && depth === 0) { if (current.trim()) out.push(current.trim()); current = ""; i++; continue; }
    current += ch; i++;
  }
  if (depth !== 0) return undefined;
  if (current.trim()) out.push(current.trim());
  return out;
}

const stripSqlStrings = (s: string): string => s.replace(/'(?:''|[^'])*'/g, "''");
const unquoteIdent = (s: string): string => s.replace(/^[`"[]|[`"\]]$/g, "").toLowerCase();

function splitIdentPath(raw: string): string {
  return raw.split(".").map(p => unquoteIdent(p.trim())).filter(Boolean).join(".");
}

function extractCteNames(statement: string): Set<string> {
  const ctes = new Set<string>();
  const re = /\b(?:WITH|,)[\s]+([`"[]?[A-Za-z_][\w$]*[`"\]]?)\s+AS\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(statement)) !== null) ctes.add(unquoteIdent(m[1]!));
  return ctes;
}

function extractTables(statement: string): string[] {
  const cleaned = stripSqlStrings(statement);
  const ctes = extractCteNames(cleaned);
  const ident = `(?:[\`"\\[]?[A-Za-z_][\\w$]*[\`"\\]]?(?:\\s*\\.\\s*[\`"\\[]?[A-Za-z_][\\w$]*[\`"\\]]?)?)`;
  const re = new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\\s+(${ident})`, "gi");
  const tables: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const t = splitIdentPath(m[1]!);
    if (t && !ctes.has(t) && !STATEMENTS.has(t.toUpperCase())) tables.push(t);
  }
  return tables;
}

const SQL_CLAUSE_STOP = new Set([
  "SELECT", "FROM", "WHERE", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "ON", "AND", "OR", "NOT", "IN", "IS", "NULL",
  "AS", "GROUP", "BY", "ORDER", "ASC", "DESC", "HAVING", "LIMIT", "OFFSET", "FETCH", "FIRST", "NEXT", "ROWS", "ONLY",
  "DISTINCT", "ALL", "CASE", "WHEN", "THEN", "ELSE", "END", "TRUE", "FALSE", "LIKE", "ILIKE", "BETWEEN", "EXISTS",
  "COUNT", "SUM", "AVG", "MIN", "MAX", "COALESCE", "LOWER", "UPPER", "CAST", "VALUES", "SET", "INTO", "INSERT", "UPDATE", "DELETE",
]);

function extractColumns(statement: string): { hasWildcard: boolean; columns: string[] } {
  const cleaned = stripSqlStrings(statement);
  const cols: string[] = [];
  let hasWildcard = false;
  const selectMatch = /\bSELECT\s+(?:DISTINCT\s+)?([\s\S]*?)(?:\bFROM\b|\bWHERE\b|\bGROUP\b|\bORDER\b|\bLIMIT\b|$)/i.exec(cleaned);
  if (selectMatch) {
    for (const rawItem of selectMatch[1]!.split(",")) {
      const item = rawItem.replace(/\bAS\s+\S+\s*$/i, "").trim();
      if (item === "*" || /\.\*$/.test(item)) { hasWildcard = true; continue; }
      const fnMatch = /\(([^()]+)\)/.exec(item);
      const target = fnMatch ? fnMatch[1]!.trim() : item;
      if (target === "*") continue;
      const identMatch = /^([`"[]?[A-Za-z_][\w$]*(?:\.[`"[]?[A-Za-z_][\w$]*[`"\]]?)?[`"\]]?)$/.exec(target);
      if (identMatch) {
        const col = splitIdentPath(identMatch[1]!);
        if (col && !SQL_CLAUSE_STOP.has(col.toUpperCase())) cols.push(col);
      }
    }
  }
  const insertCols = /\bINSERT\s+(?:OR\s+\w+\s+)?(?:IGNORE\s+)?INTO\s+\S+\s*\(([^)]+)\)/i.exec(cleaned);
  if (insertCols) {
    for (const c of insertCols[1]!.split(",")) {
      const col = splitIdentPath(c);
      if (col) cols.push(col);
    }
  }
  const updateSet = /\bSET\s+([\s\S]*?)(?:\bWHERE\b|$)/i.exec(cleaned);
  if (updateSet && /^\s*UPDATE\b/i.test(cleaned)) {
    for (const assign of updateSet[1]!.split(",")) {
      const lhs = assign.split("=")[0]?.trim();
      if (lhs) { const col = splitIdentPath(lhs); if (col) cols.push(col); }
    }
  }
  const whereMatch = /\bWHERE\s+([\s\S]*?)(?:\bGROUP\b|\bORDER\b|\bLIMIT\b|\bHAVING\b|$)/i.exec(cleaned);
  if (whereMatch) {
    const idRe = /([`"[]?[A-Za-z_][\w$]*(?:\.[`"[]?[A-Za-z_][\w$]*[`"\]]?)?[`"\]]?)\s*(?:=|!=|<>|<=|>=|<|>|\bIN\b|\bIS\b|\bLIKE\b|\bBETWEEN\b)/gi;
    let wm: RegExpExecArray | null;
    while ((wm = idRe.exec(whereMatch[1]!)) !== null) {
      const col = splitIdentPath(wm[1]!);
      if (col && !SQL_CLAUSE_STOP.has(col.toUpperCase())) cols.push(col);
    }
  }
  return { hasWildcard, columns: cols };
}

function dialectProblem(statement: string, dialect: SqlDialect): string | undefined {
  const cleaned = stripSqlStrings(statement);
  if (dialect === "postgresql" || dialect === "ansi" || dialect === "oracle") {
    if (/`[^`]+`/.test(cleaned)) return `backtick identifiers are not valid in ${dialect}`;
    if (/\[[^\]]+\]/.test(cleaned)) return `bracket identifiers are not valid in ${dialect}`;
  }
  if (dialect === "transactsql" && /\bLIMIT\s+\d+/i.test(cleaned)) {
    return "LIMIT is not valid in transactsql (use TOP or OFFSET/FETCH)";
  }
  if ((dialect === "postgresql" || dialect === "sqlite") && /^\s*SELECT\s+TOP\s+\d+/i.test(cleaned)) {
    return `SELECT TOP is not valid in ${dialect} (use LIMIT)`;
  }
  return undefined;
}

function allowlistMatches(actual: string, allowed: ReadonlySet<string>): boolean {
  if (allowed.has(actual)) return true;
  const bare = actual.includes(".") ? actual.split(".").pop()! : actual;
  return allowed.has(bare);
}

/** Validates SQL shape and optional dialect, statement-kind, table, and column allowlists. Returns the problem, or undefined. */
export function sqlProblem(sql: string, options?: SqlCheckOptions | readonly string[]): string | undefined {
  const opts: SqlCheckOptions = Array.isArray(options) ? { allow: options } : (options as SqlCheckOptions | undefined) ?? {};
  const statements = sqlStatements(sql.slice(0, SCAN_CAP));
  if (!statements) return "a quote, comment or parenthesis is not closed";
  if (!statements.length) return "the reply holds no statement";
  const allowTables = opts.allowedTables ? new Set(opts.allowedTables.map(t => splitIdentPath(t))) : undefined;
  const allowCols = opts.allowedColumns ? new Set(opts.allowedColumns.map(c => splitIdentPath(c))) : undefined;

  for (const statement of statements) {
    const upper = statement.toUpperCase().replace(/\s+/g, " ");
    const kind = /^[A-Z]+/.exec(upper)?.[0] ?? "";
    if (!STATEMENTS.has(kind)) return `a statement starts with '${statement.slice(0, 20).replace(/\s+/g, " ")}', which is not a SQL keyword`;
    if (opts.allow && !opts.allow.includes(kind)) return `${kind} is not an allowed statement kind`;
    if (kind === "SELECT" && upper === "SELECT") return "SELECT has nothing to select";
    if (kind === "INSERT" && !/^INSERT (?:OR \w+ )?(?:IGNORE )?INTO \S+.*\b(VALUES|SELECT|SET|DEFAULT)\b/.test(upper)) return "INSERT needs INTO a table and VALUES, SELECT or SET";
    if (kind === "UPDATE" && !/^UPDATE \S+.* SET .+/.test(upper)) return "UPDATE needs a table and SET";
    if (kind === "DELETE" && !/^DELETE FROM \S+/.test(upper)) return "DELETE needs FROM a table";
    if (kind === "WITH" && !/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(upper)) return "WITH needs a statement after the table expressions";
    if ((kind === "CREATE" || kind === "ALTER" || kind === "DROP") && !/^(CREATE|ALTER|DROP) (?:OR REPLACE |TEMP |TEMPORARY |UNIQUE |MATERIALIZED )*(TABLE|INDEX|VIEW|DATABASE|SCHEMA|TRIGGER|FUNCTION|SEQUENCE|TYPE|USER|ROLE)\b/.test(upper)) return `${kind} needs an object kind such as TABLE or INDEX`;
    if (opts.dialect) {
      const dp = dialectProblem(statement, opts.dialect);
      if (dp) return dp;
    }
    if (allowTables) {
      for (const t of extractTables(statement)) {
        if (!allowlistMatches(t, allowTables)) return `table '${t}' is not in allowedTables`;
      }
    }
    if (allowCols) {
      const { hasWildcard, columns } = extractColumns(statement);
      if (hasWildcard && !allowCols.has("*")) return "wildcard '*' is not in allowedColumns";
      for (const c of columns) {
        if (!allowlistMatches(c, allowCols)) return `column '${c}' is not in allowedColumns`;
      }
    }
  }
  return undefined;
}

/** Extracts SQL statements or fenced SQL blocks embedded in prose. */
export function embeddedSql(text: string): string[] {
  const source = text.slice(0, SCAN_CAP), found: string[] = [];
  const fenceRe = /```(?:sql)?\s*\n([\s\S]*?)```/gi;
  let fm: RegExpExecArray | null;
  while ((fm = fenceRe.exec(source)) !== null && found.length < MAX_CANDIDATES) {
    const inner = fm[1]!.trim();
    if (inner && sqlProblem(inner) === undefined) found.push(inner);
  }
  const kwRe = /\b(SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|ALTER|DROP)\b/gi;
  let attempts = 0, m: RegExpExecArray | null;
  while ((m = kwRe.exec(source)) !== null && attempts < MAX_CANDIDATES) {
    const start = m.index;
    const slice = source.slice(start);
    const semi = slice.indexOf(";");
    const lineEnd = slice.indexOf("\n");
    const end = semi >= 0 ? semi + 1 : lineEnd >= 0 ? lineEnd : slice.length;
    const candidate = slice.slice(0, end).trim();
    attempts++;
    if (candidate && sqlProblem(candidate) === undefined) {
      found.push(candidate);
      kwRe.lastIndex = start + candidate.length;
    }
  }
  return found;
}
