/**
 * Offline HTML checks with a small tolerant reader, close to what a browser accepts: names are case-insensitive, attribute values may be
 * unquoted, void elements need no close tag, and unclosed or misnested elements are forgiven. It never builds a DOM or runs anything.
 */

export const HTML_SCAN_CAP = 200_000;

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TEXT = new Set(["script", "style", "textarea", "title"]);
/** Current HTML elements. Custom elements (a name with a hyphen) count too. */
const KNOWN = new Set([
  "html", "head", "title", "base", "link", "meta", "style", "body", "article", "section", "nav", "aside", "h1", "h2", "h3", "h4", "h5", "h6",
  "header", "footer", "address", "p", "hr", "pre", "blockquote", "ol", "ul", "li", "dl", "dt", "dd", "figure", "figcaption", "main", "div",
  "a", "em", "strong", "small", "s", "cite", "q", "dfn", "abbr", "ruby", "rt", "rp", "data", "time", "code", "var", "samp", "kbd", "sub", "sup",
  "i", "b", "u", "mark", "bdi", "bdo", "span", "br", "wbr", "img", "iframe", "embed", "object", "param", "picture", "source", "video", "audio",
  "track", "map", "area", "svg", "math", "script", "noscript", "canvas", "ins", "del", "table", "caption", "colgroup", "col", "tbody", "thead",
  "tfoot", "tr", "td", "th", "form", "label", "input", "button", "select", "datalist", "optgroup", "option", "textarea", "output", "progress",
  "meter", "fieldset", "legend", "details", "summary", "dialog", "menu", "slot", "template", "search", "hgroup",
]);
const isKnown = (name: string): boolean => KNOWN.has(name) || /^[a-z][a-z0-9]*-[a-z0-9-]*$/.test(name);

const OPEN = /<([A-Za-z][A-Za-z0-9-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/y;
const CLOSE = /<\/([A-Za-z][A-Za-z0-9-]*)\s*>/y;

export interface HtmlScan {
  /** Known elements that were closed, or are void: the evidence `contains-html` needs. */
  confirmed: number;
  /** Any known element opened. */
  known: number;
  topLevelText: boolean;
  problem?: string;
}

/**
 * Reads HTML. In strict mode (`is-html`) a malformed tag, an unclosed comment or an unclosed script is a problem; in lenient mode
 * (`contains-html`, prose with stray `<`) it is read as text.
 */
export function scanHtml(text: string, strict: boolean): HtmlScan {
  const src = text.slice(0, HTML_SCAN_CAP);
  const scan: HtmlScan = { confirmed: 0, known: 0, topLevelText: false };
  const stack: string[] = [];
  const open = new Map<string, number>(), unclosedRaw = new Set<string>();
  const fail = (problem: string): HtmlScan => ({ ...scan, problem });
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    const chunk = lt < 0 ? src.slice(i) : src.slice(i, lt);
    if (!stack.length && chunk.trim()) scan.topLevelText = true;
    if (lt < 0) break;
    i = lt;
    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      if (end < 0) { if (strict) return fail("a comment is never closed"); i++; continue; }
      i = end + 3; continue;
    }
    if (/^<!doctype\s/i.test(src.slice(i, i + 10))) {
      const end = src.indexOf(">", i);
      if (end < 0) { if (strict) return fail("the DOCTYPE is never closed"); i++; continue; }
      if (/^<!doctype\s+html\b/i.test(src.slice(i, end + 1))) scan.confirmed++;
      i = end + 1; continue;
    }
    CLOSE.lastIndex = i;
    const close = CLOSE.exec(src);
    if (close) {
      const name = close[1]!.toLowerCase();
      if (open.get(name)) {
        for (let top = stack.pop(); top !== undefined; top = stack.pop()) { open.set(top, open.get(top)! - 1); if (top === name) break; }
        if (isKnown(name)) scan.confirmed++;
      }
      i = CLOSE.lastIndex; continue;
    }
    OPEN.lastIndex = i;
    const tag = OPEN.exec(src);
    if (!tag) {
      if (strict && /^<\/?[A-Za-z]/.test(src.slice(i, i + 3))) return fail("a tag is malformed (an attribute quote or the closing > is missing)");
      if (!stack.length && strict) scan.topLevelText = true;
      i++; continue;
    }
    const name = tag[1]!.toLowerCase();
    i = OPEN.lastIndex;
    if (isKnown(name)) scan.known++;
    if (VOID.has(name) || tag[3]) { if (isKnown(name)) scan.confirmed++; continue; }
    if (RAW_TEXT.has(name)) {
      const end = unclosedRaw.has(name) ? -1 : src.slice(i).search(new RegExp(`</${name}\\s*>`, "i"));
      if (end < 0) { if (strict) return fail(`<${name}> is never closed`); unclosedRaw.add(name); continue; }
      i += end;
      CLOSE.lastIndex = i;
      i = CLOSE.exec(src) ? CLOSE.lastIndex : i + 1;
      scan.confirmed++;
      continue;
    }
    stack.push(name);
    open.set(name, (open.get(name) ?? 0) + 1);
  }
  return scan;
}

/** Whether the whole reply is an HTML document or fragment. Returns the problem, or undefined. */
export function htmlProblem(text: string): string | undefined {
  const src = text.trim();
  if (!src) return "the reply is empty";
  if (src.length > HTML_SCAN_CAP) return `the reply is longer than ${HTML_SCAN_CAP} characters`;
  if (/^<\?xml\b/i.test(src)) return "the reply is XML, not HTML";
  const scan = scanHtml(src, true);
  if (scan.problem) return scan.problem;
  if (scan.topLevelText) return "there is text outside any HTML element";
  if (!scan.known) return "there is no recognised HTML element";
  return undefined;
}

/** How many closed or void HTML elements appear in free text. A lone `<div>` in prose, or `a < b`, does not count. */
export function embeddedHtmlCount(text: string): number {
  return scanHtml(text, false).confirmed;
}
