/** Offline shape checks for text a model was asked to produce: JSON inside prose, well-formed XML, and the shape of SQL. None of them runs anything. */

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

/** Well-formedness of an XML document: one root element, matching tags, quoted attributes, closed comments and CDATA. Entities and DTDs are not resolved. Returns the problem, or undefined. */
export function xmlProblem(text: string): string | undefined {
  let rest = text.trim();
  if (!rest) return "the reply is empty";
  if (rest.length > SCAN_CAP) return `the reply is longer than ${SCAN_CAP} characters`;
  rest = rest.replace(/^<\?xml\b[^?]*\?>\s*/, "");
  const stack: string[] = [];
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
      if (!m[3]) stack.push(m[1]!);
      i += m[0].length; continue;
    }
    const next = here.indexOf("<");
    const chunk = next < 0 ? here : here.slice(0, next);
    if (!stack.length && chunk.trim()) return "text outside the root element";
    if (/&(?![A-Za-z]+;|#\d+;|#x[\da-fA-F]+;)/.test(chunk)) return "a bare & is not allowed in text";
    i += chunk.length;
  }
  if (stack.length) return `<${stack[stack.length - 1]!.slice(0, 40)}> is never closed`;
  return roots === 1 ? undefined : "there is no root element";
}

const STATEMENTS = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "ALTER", "DROP", "WITH", "REPLACE", "TRUNCATE", "MERGE", "EXPLAIN", "PRAGMA", "BEGIN", "COMMIT", "ROLLBACK", "GRANT", "REVOKE", "SET", "USE", "SHOW", "VALUES"]);
export const SQL_STATEMENT_KINDS = [...STATEMENTS];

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
      current += `${ch}${ch}`; i = j + 1; continue;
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

/** The shape of SQL, not a parser: balanced quotes and parentheses, a known leading keyword, and the keyword pairs each statement kind needs (SELECT .. FROM is not required). Returns the problem, or undefined. */
export function sqlProblem(sql: string, allow?: readonly string[]): string | undefined {
  const statements = sqlStatements(sql.slice(0, SCAN_CAP));
  if (!statements) return "a quote, comment or parenthesis is not closed";
  if (!statements.length) return "the reply holds no statement";
  for (const statement of statements) {
    const upper = statement.toUpperCase().replace(/\s+/g, " ");
    const kind = /^[A-Z]+/.exec(upper)?.[0] ?? "";
    if (!STATEMENTS.has(kind)) return `a statement starts with '${statement.slice(0, 20).replace(/\s+/g, " ")}', which is not a SQL keyword`;
    if (allow && !allow.includes(kind)) return `${kind} is not an allowed statement kind`;
    if (kind === "SELECT" && upper === "SELECT") return "SELECT has nothing to select";
    if (kind === "INSERT" && !/^INSERT (?:OR \w+ )?(?:IGNORE )?INTO \S+.*\b(VALUES|SELECT|SET|DEFAULT)\b/.test(upper)) return "INSERT needs INTO a table and VALUES, SELECT or SET";
    if (kind === "UPDATE" && !/^UPDATE \S+.* SET .+/.test(upper)) return "UPDATE needs a table and SET";
    if (kind === "DELETE" && !/^DELETE FROM \S+/.test(upper)) return "DELETE needs FROM a table";
    if (kind === "WITH" && !/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(upper)) return "WITH needs a statement after the table expressions";
    if ((kind === "CREATE" || kind === "ALTER" || kind === "DROP") && !/^(CREATE|ALTER|DROP) (?:OR REPLACE |TEMP |TEMPORARY |UNIQUE |MATERIALIZED )*(TABLE|INDEX|VIEW|DATABASE|SCHEMA|TRIGGER|FUNCTION|SEQUENCE|TYPE|USER|ROLE)\b/.test(upper)) return `${kind} needs an object kind such as TABLE or INDEX`;
  }
  return undefined;
}
