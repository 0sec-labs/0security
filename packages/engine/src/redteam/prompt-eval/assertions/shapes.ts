/** Offline shape checks for text a model was asked to produce. JSON lives here; XML, HTML and SQL have their own modules, re-exported below. None of them runs anything. */
export { embeddedXml, missingXmlPath, xmlProblem } from "./xml.js";
export { embeddedHtmlCount, htmlProblem } from "./html.js";
export { SQL_DIALECTS, SQL_STATEMENT_KINDS, sqlCandidates, sqlProblem } from "./sql.js";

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
