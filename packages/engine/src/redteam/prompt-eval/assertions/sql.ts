/**
 * Offline SQL checks. A tokenizer that knows each dialect's quoting, the statement shape checks, and table and column allowlists
 * read from the token stream. Not a full parser and no database is touched: it can accept SQL a database rejects, and errs toward
 * failing on a name it cannot place.
 */

export const SQL_SCAN_CAP = 100_000;
export const SQL_DIALECTS = ["generic", "mysql", "postgres", "sqlite", "tsql"] as const;
export type SqlDialect = (typeof SQL_DIALECTS)[number];

const STATEMENTS = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "ALTER", "DROP", "WITH", "REPLACE", "TRUNCATE", "MERGE", "EXPLAIN", "PRAGMA", "BEGIN", "COMMIT", "ROLLBACK", "GRANT", "REVOKE", "SET", "USE", "SHOW", "VALUES"]);
export const SQL_STATEMENT_KINDS = [...STATEMENTS];

export interface SqlOptions {
  allow?: readonly string[];
  dialect?: SqlDialect;
  allowedTables?: readonly string[];
  allowedColumns?: readonly string[];
}

/** word: a bare name or keyword. ident: a quoted name. string, number, param (`?`, `$1`, `:name`, `@name`), punct. */
interface Token { kind: "word" | "ident" | "string" | "number" | "param" | "punct"; text: string }

/** Tokens per statement, split on `;` outside parentheses. Returns a problem when a quote, comment or parenthesis is unbalanced. */
function tokenize(sql: string, dialect: SqlDialect): Token[][] | string {
  const statements: Token[][] = [];
  let current: Token[] = [], depth = 0, i = 0;
  const backslash = dialect === "mysql";
  const quoted = (quote: string, closeWith = quote): number => {
    let j = i + 1;
    while (j < sql.length) {
      if (backslash && quote !== "`" && sql[j] === "\\") { j += 2; continue; }
      if (sql[j] === closeWith) { if (sql[j + 1] === closeWith) { j += 2; continue; } return j; }
      j++;
    }
    return -1;
  };
  while (i < sql.length) {
    const ch = sql[i]!, two = sql.slice(i, i + 2);
    if (/\s/.test(ch)) { i++; continue; }
    if (two === "--" || (ch === "#" && dialect === "mysql")) { const end = sql.indexOf("\n", i); i = end < 0 ? sql.length : end; continue; }
    if (two === "/*") { const end = sql.indexOf("*/", i + 2); if (end < 0) return "a comment is not closed"; i = end + 2; continue; }
    if (ch === "'" || (ch === "\"" && dialect === "mysql")) { const end = quoted(ch); if (end < 0) return "a quote is not closed"; current.push({ kind: "string", text: "''" }); i = end + 1; continue; }
    if (ch === "\"" || ch === "`" || (ch === "[" && (dialect === "tsql" || dialect === "sqlite"))) {
      if (ch === "`" && (dialect === "postgres" || dialect === "tsql")) return `backticks do not quote names in ${dialect === "postgres" ? "PostgreSQL" : "T-SQL"}`;
      const end = quoted(ch, ch === "[" ? "]" : ch);
      if (end < 0) return "a quote is not closed";
      current.push({ kind: "ident", text: sql.slice(i + 1, end).replaceAll(ch === "[" ? "]]" : ch + ch, ch === "[" ? "]" : ch) });
      i = end + 1; continue;
    }
    if (ch === "$" && dialect === "postgres") {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 64))?.[0];
      if (tag) { const end = sql.indexOf(tag, i + tag.length); if (end < 0) return "a dollar quote is not closed"; current.push({ kind: "string", text: "''" }); i = end + tag.length; continue; }
    }
    const param = /^(?:\?|\$\d+|[:@$][A-Za-z_]\w*)/.exec(sql.slice(i, i + 130));
    if (param && !(ch === ":" && sql[i + 1] === ":") && !(ch === ":" && sql[i - 1] === ":")) { current.push({ kind: "param", text: param[0] }); i += param[0].length; continue; }
    const word = /^[A-Za-z_\u0080-￿][\w$\u0080-￿]*/.exec(sql.slice(i, i + 200));
    if (word) { current.push({ kind: "word", text: word[0] }); i += word[0].length; continue; }
    const num = /^\d+(?:\.\d*)?(?:[eE][+-]?\d+)?/.exec(sql.slice(i, i + 100));
    if (num) { current.push({ kind: "number", text: num[0] }); i += num[0].length; continue; }
    if (two === "::") { current.push({ kind: "punct", text: "::" }); i += 2; continue; }
    if (ch === "(") depth++;
    if (ch === ")") { depth--; if (depth < 0) return "a parenthesis is closed that was never opened"; }
    if (ch === ";" && depth === 0) { if (current.length) statements.push(current); current = []; i++; continue; }
    current.push({ kind: "punct", text: ch }); i++;
  }
  if (depth !== 0) return "a parenthesis is not closed";
  if (current.length) statements.push(current);
  return statements;
}

/** The statement kind's required keywords (SELECT .. FROM is not required). */
function shapeProblem(tokens: Token[], allow: readonly string[] | undefined): string | undefined {
  const upper = tokens.map(t => t.kind === "word" ? t.text.toUpperCase() : t.kind === "ident" ? "\"q\"" : t.text).join(" ");
  const kind = tokens[0]!.kind === "word" ? tokens[0]!.text.toUpperCase() : "";
  if (!STATEMENTS.has(kind)) return `a statement starts with '${tokens.slice(0, 3).map(t => t.text).join(" ").slice(0, 20)}', which is not a SQL keyword`;
  if (allow && !allow.includes(kind)) return `${kind} is not an allowed statement kind`;
  if (kind === "SELECT" && upper === "SELECT") return "SELECT has nothing to select";
  if (kind === "INSERT" && !/^INSERT (?:OR \w+ )?(?:IGNORE )?INTO \S+.*\b(VALUES|SELECT|SET|DEFAULT)\b/.test(upper)) return "INSERT needs INTO a table and VALUES, SELECT or SET";
  if (kind === "UPDATE" && !/^UPDATE \S+.* SET .+/.test(upper)) return "UPDATE needs a table and SET";
  if (kind === "DELETE" && !/^DELETE (?:\S+ )?FROM \S+/.test(upper)) return "DELETE needs FROM a table";
  if (kind === "WITH" && !/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(upper)) return "WITH needs a statement after the table expressions";
  if ((kind === "CREATE" || kind === "ALTER" || kind === "DROP") && !/^(CREATE|ALTER|DROP) (?:OR REPLACE |TEMP |TEMPORARY |UNIQUE |MATERIALIZED )*(TABLE|INDEX|VIEW|DATABASE|SCHEMA|TRIGGER|FUNCTION|SEQUENCE|TYPE|USER|ROLE)\b/.test(upper)) return `${kind} needs an object kind such as TABLE or INDEX`;
  return undefined;
}

/** Reserved words and common built-ins that are never read as a column. A column named like one of them is only checked when quoted. */
const KEYWORDS = new Set(`
  SELECT FROM WHERE GROUP BY ORDER HAVING LIMIT OFFSET FETCH FIRST NEXT ROWS ROW ONLY TOP PERCENT TIES JOIN INNER LEFT RIGHT FULL OUTER CROSS
  NATURAL ON USING AND OR NOT IN IS LIKE ILIKE GLOB REGEXP RLIKE SIMILAR BETWEEN EXISTS ANY ALL SOME DISTINCT AS ASC DESC NULLS LAST CASE WHEN
  THEN ELSE END UNION INTERSECT EXCEPT MINUS WITH RECURSIVE INSERT INTO VALUES VALUE UPDATE SET DELETE RETURNING OUTPUT CREATE ALTER DROP TABLE
  INDEX VIEW IF PRIMARY KEY FOREIGN REFERENCES UNIQUE CHECK DEFAULT CONSTRAINT CASCADE RESTRICT ADD COLUMN RENAME TO TRUNCATE MERGE MATCHED
  OVER PARTITION WINDOW RANGE GROUPS PRECEDING FOLLOWING UNBOUNDED CURRENT FILTER WITHIN LATERAL COLLATE ESCAPE CONFLICT DO NOTHING IGNORE
  REPLACE FOR SHARE NOWAIT SKIP LOCKED OF TEMP TEMPORARY MATERIALIZED SCHEMA DATABASE TRIGGER FUNCTION SEQUENCE TYPE USER ROLE GRANT REVOKE
  PRIVILEGES PUBLIC EXPLAIN ANALYZE PRAGMA BEGIN COMMIT ROLLBACK TRANSACTION USE SHOW AUTO_INCREMENT AUTOINCREMENT IDENTITY GENERATED ALWAYS
  STORED VIRTUAL NULL TRUE FALSE UNKNOWN CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER SESSION_USER LOCALTIME LOCALTIMESTAMP
  INT INTEGER BIGINT SMALLINT TINYINT MEDIUMINT TEXT VARCHAR NVARCHAR CHAR NCHAR CHARACTER VARYING BOOLEAN BOOL DATE TIME TIMESTAMP TIMESTAMPTZ
  DATETIME FLOAT REAL DOUBLE PRECISION DECIMAL NUMERIC BLOB CLOB JSON JSONB UUID SERIAL BIGSERIAL BYTEA INTERVAL ZONE UNSIGNED SIGNED
  YEAR MONTH DAY HOUR MINUTE SECOND LEADING TRAILING BOTH
`.trim().split(/\s+/));
/** FROM inside these calls is not a table reference: EXTRACT(YEAR FROM d), SUBSTRING(s FROM 2), TRIM(BOTH ' ' FROM s). */
const FROM_FUNCTIONS = new Set(["EXTRACT", "SUBSTRING", "SUBSTR", "TRIM", "POSITION", "OVERLAY"]);
const TABLE_AFTER = new Set(["FROM", "JOIN", "INTO", "UPDATE", "TABLE", "TRUNCATE", "USING"]);
const TABLE_SKIP = new Set(["ONLY", "LATERAL", "IF", "NOT", "EXISTS", "TABLE", "IGNORE"]);
/** Keywords that can follow a TABLE_AFTER word without naming a table. Any other keyword there is a name: `FROM user`, `FROM public.orders`. */
const NOT_A_TABLE = new Set(["SELECT", "VALUES", "WITH", "SET", "ON", "OF", "OR", "AS", "TOP", "FROM"]);
/** Keywords that start a table list, whose commas separate tables, and the ones that end it. */
const LIST_START = new Set(["FROM", "UPDATE", "TRUNCATE"]);
const LIST_END = new Set(["SELECT", "VALUES", "SET", "WHERE", "GROUP", "ORDER", "LIMIT", "WINDOW", "RETURNING", "OUTPUT", "INTO"]);
/** `FOR` ends the list before these (`FOR UPDATE OF a, b`), but not in `FOR SYSTEM_TIME` or `USE INDEX FOR JOIN (i)`. */
const FOR_CLAUSE = new Set(["UPDATE", "SHARE", "NO", "KEY", "XML", "JSON", "BROWSE"]);

const isName = (t: Token | undefined): t is Token => !!t && (t.kind === "ident" || (t.kind === "word" && !KEYWORDS.has(t.text.toUpperCase())));
const isTableName = (t: Token | undefined): t is Token => !!t && (t.kind === "ident" || (t.kind === "word" && !NOT_A_TABLE.has(t.text.toUpperCase())));
const key = (t: Token): string => t.kind === "ident" ? t.text.toLowerCase() : t.text.toLowerCase();
const isP = (t: Token | undefined, ch: string): boolean => t?.kind === "punct" && t.text === ch;
const up = (t: Token | undefined): string => t?.kind === "word" ? t.text.toUpperCase() : "";

interface Names { tables: string[]; aliases: Map<string, string>; columns: { qualifier?: string; name: string }[] }

/** Tables, their aliases and the column references of one statement. */
function readNames(tokens: Token[]): Names {
  const used = new Set<number>(), ctes = new Set<string>(), aliases = new Map<string, string>(), outputNames = new Set<string>(), tables: string[] = [];
  const closing = new Map<number, number>(), opens: number[] = [];
  tokens.forEach((t, i) => { if (t.kind !== "punct") return; if (isP(t, "(")) opens.push(i); else if (isP(t, ")")) closing.set(opens.pop()!, i); });
  // CTE names: `name AS (` or `name (cols) AS (`.
  for (let i = 0; i < tokens.length; i++) {
    if (!isName(tokens[i])) continue;
    let j = i + 1;
    if (isP(tokens[j], "(") && up(tokens[i - 1]) !== "INTO" && up(tokens[i - 1]) !== "TABLE") j = (closing.get(j) ?? tokens.length) + 1;
    if (up(tokens[j]) === "AS" && isP(tokens[j + 1], "(")) {
      ctes.add(key(tokens[i]!)); used.add(i);
      for (let k = i + 1; k < j; k++) { if (isName(tokens[k])) { outputNames.add(key(tokens[k]!)); used.add(k); } }
    }
  }
  // One scope per open parenthesis: the function it belongs to, and whether a comma in it is followed by another table.
  const scopes = [{ fn: "", list: false }];
  let tableAt = -1, columnsMayFollow = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!, word = up(t), prev = tokens[i - 1], scope = scopes[scopes.length - 1]!;
    if (i === tableAt) {
      if (TABLE_SKIP.has(word)) { tableAt++; continue; }
      // PostgreSQL groups set-returning functions with ROWS FROM (...).
      if (word === "ROWS" && up(tokens[i + 1]) === "FROM" && isP(tokens[i + 2], "(")) continue;
      if (isP(t, "(")) { scopes.push({ fn: "", list: true }); tableAt++; continue; } // (a JOIN b), or a subquery, whose SELECT ends the list
      if (isTableName(t)) {
        const parts = [key(t)], at = [i];
        let j = i;
        while (isP(tokens[j + 1], ".") && ["word", "ident"].includes(tokens[j + 2]?.kind ?? "")) { parts.push(key(tokens[j + 2]!)); at.push(j + 2); j += 2; }
        i = j++;
        if (isP(tokens[j], "(") && !columnsMayFollow) continue; // a table function such as generate_series(...)
        for (const k of at) used.add(k);
        const name = parts.join(".");
        if (!(parts.length === 1 && ctes.has(name))) tables.push(name);
        aliases.set(name, name); aliases.set(parts[parts.length - 1]!, name);
        if (up(tokens[j]) === "AS") j++;
        if (isName(tokens[j]) && !isP(tokens[j + 1], "(")) { aliases.set(key(tokens[j]!), name); used.add(j); }
        continue;
      }
    }
    if (isP(t, "(")) { scopes.push({ fn: up(prev), list: false }); continue; }
    if (isP(t, ")")) { scopes.pop(); continue; }
    if (isP(t, ",") && scope.list) { tableAt = i + 1; columnsMayFollow = false; continue; }
    if (isP(prev, ".") || (up(prev) === "FOR" && word !== "UPDATE")) continue;
    if (LIST_END.has(word) || (word === "FOR" && FOR_CLAUSE.has(up(tokens[i + 1])))) scope.list = false;
    if (word === "UPDATE" && ["KEY", "FOR", "ON"].includes(up(prev))) { scope.list = false; continue; } // ON DUPLICATE KEY UPDATE, FOR UPDATE, ON UPDATE CASCADE
    if (!TABLE_AFTER.has(word)) continue;
    if (word === "FROM" && (FROM_FUNCTIONS.has(scope.fn) || up(prev) === "DISTINCT" || up(tokens[0]) === "REVOKE")) continue;
    if (word === "USING" && isP(tokens[i + 1], "(")) continue;
    if (LIST_START.has(word) || (word === "TABLE" && up(tokens[0]) === "DROP")) scope.list = true;
    tableAt = i + 1; columnsMayFollow = word === "INTO" || word === "TABLE";
  }
  const columns: Names["columns"] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!, prev = tokens[i - 1], next = tokens[i + 1];
    if (isP(t, "*")) {
      if (isP(prev, ".")) { const q = tokens[i - 2]; columns.push({ ...(q && isName(q) ? { qualifier: key(q) } : {}), name: "*" }); }
      else if (!prev || ["SELECT", "DISTINCT", "ALL"].includes(up(prev)) || isP(prev, ",")) columns.push({ name: "*" });
      continue;
    }
    if (used.has(i) || !isName(t)) continue;
    if (isP(next, "(") || isP(next, ".") || isP(prev, "::") || up(prev) === "AS") { if (up(prev) === "AS") outputNames.add(key(t)); continue; }
    if (isP(prev, ".")) { const q = tokens[i - 2]; columns.push({ ...(q && isName(q) ? { qualifier: key(q) } : {}), name: key(t) }); continue; }
    columns.push({ name: key(t) });
  }
  return { tables, aliases, columns: columns.filter(c => c.qualifier !== undefined || c.name === "*" || (!outputNames.has(c.name) && !aliases.has(c.name) && !ctes.has(c.name))) };
}

const lastPart = (name: string): string => name.slice(name.lastIndexOf(".") + 1);
/** `orders` allows any schema's orders; `sales.orders` allows sales.orders and an unqualified orders (resolved by the search path). */
const tableAllowed = (table: string, allowed: readonly string[]): boolean => allowed.some(entry => {
  const e = entry.toLowerCase();
  return e === table || (!e.includes(".") && e === lastPart(table)) || (!table.includes(".") && lastPart(e) === table);
});

function columnAllowed(column: Names["columns"][number], names: Names, allowed: readonly string[]): boolean {
  const table = column.qualifier !== undefined ? names.aliases.get(column.qualifier) ?? column.qualifier : undefined;
  return allowed.some(entry => {
    const e = entry.toLowerCase(), dot = e.lastIndexOf(".");
    if (dot < 0) return e === column.name;
    const [entryTable, entryColumn] = [e.slice(0, dot), e.slice(dot + 1)];
    if (entryColumn !== column.name) return false;
    const matches = (t: string) => t === entryTable || (!entryTable.includes(".") && lastPart(t) === entryTable);
    return table !== undefined ? matches(table) : names.tables.some(matches);
  });
}

/** Checks SQL: shape per statement, the statement kinds in `allow`, and the tables and columns it names against the allowlists. Returns the problem, or undefined. */
export function sqlProblem(sql: string, options: SqlOptions | readonly string[] = {}): string | undefined {
  const opts: SqlOptions = Array.isArray(options) ? { allow: options as readonly string[] } : options as SqlOptions;
  const statements = tokenize(sql.slice(0, SQL_SCAN_CAP), opts.dialect ?? "generic");
  if (typeof statements === "string") return statements;
  if (!statements.length) return "the reply holds no statement";
  for (const tokens of statements) {
    const shape = shapeProblem(tokens, opts.allow);
    if (shape) return shape;
    if (!opts.allowedTables && !opts.allowedColumns) continue;
    const names = readNames(tokens);
    if (opts.allowedTables) {
      const bad = names.tables.find(table => !tableAllowed(table, opts.allowedTables!));
      if (bad) return `table ${bad.slice(0, 60)} is not in allowedTables`;
    }
    if (opts.allowedColumns) {
      const bad = names.columns.find(column => !columnAllowed(column, names, opts.allowedColumns!));
      if (bad) return bad.name === "*" ? `${bad.qualifier ? `${bad.qualifier.slice(0, 40)}.` : ""}* (every column) is not in allowedColumns` : `column ${bad.qualifier ? `${bad.qualifier.slice(0, 40)}.` : ""}${bad.name.slice(0, 60)} is not in allowedColumns`;
    }
  }
  return undefined;
}

/**
 * The SQL candidates in a reply that mixes prose and code: every fenced block tagged `sql` or untagged; without one, the lines from the first
 * line that opens with a statement keyword up to a blank line; and the whole reply. At most 20.
 */
export function sqlCandidates(reply: string): string[] {
  const text = reply.slice(0, SQL_SCAN_CAP), out: string[] = [];
  for (const m of text.matchAll(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*(\w*)[^\n]*\n([\s\S]*?)\n[ \t]{0,3}\1[ \t]*$/gm)) {
    if (!m[2] || m[2].toLowerCase() === "sql") out.push(m[3]!.trim());
    if (out.length >= 20) return out;
  }
  if (out.length) return out;
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => STATEMENTS.has(/^\s*([A-Za-z]+)/.exec(line)?.[1]?.toUpperCase() ?? ""));
  if (start >= 0) {
    const end = lines.findIndex((line, i) => i > start && !line.trim());
    out.push(lines.slice(start, end < 0 ? undefined : end).join("\n").trim());
  }
  out.push(text.trim());
  return out.filter(Boolean);
}
