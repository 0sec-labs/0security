/**
 * Offline XML checks: a well-formed document (`is-xml`), an XML element embedded in prose (`contains-xml`), and required element
 * paths in either. A small hand-written reader: entities are not expanded, DTDs are refused and nothing is fetched.
 */

export const XML_SCAN_CAP = 100_000;
const MAX_CANDIDATES = 50;

export interface XmlElement { name: string; children: XmlElement[] }
type Read = { root: XmlElement; end: number } | { problem: string };

/** NameStartChar and NameChar of XML 1.0, except that a name cannot start with a colon. */
const NAME_START = "A-Z_a-z\\u{C0}-\\u{D6}\\u{D8}-\\u{F6}\\u{F8}-\\u{2FF}\\u{370}-\\u{37D}\\u{37F}-\\u{1FFF}\\u{200C}\\u{200D}\\u{2070}-\\u{218F}\\u{2C00}-\\u{2FEF}\\u{3001}-\\u{D7FF}\\u{F900}-\\u{FDCF}\\u{FDF0}-\\u{FFFD}\\u{10000}-\\u{EFFFF}";
const NAME = `[${NAME_START}][${NAME_START}\\d.:\\u{B7}\\u{300}-\\u{36F}\\u{203F}\\u{2040}\\-]*`;
const ATTRIBUTE = `(${NAME})\\s*=\\s*(?:"[^"<]*"|'[^'<]*')`;
export const XML_NAME = new RegExp(`^${NAME}$`, "u");
const OPEN = new RegExp(`<(${NAME})((?:\\s+${ATTRIBUTE.replace("(", "(?:")})*)\\s*(/?)>`, "uy");
const CLOSE = new RegExp(`</(${NAME})\\s*>`, "uy");
const ATTRIBUTES = new RegExp(ATTRIBUTE, "gu");
/** Without a DTD only these five entities exist. */
const BAD_AMP = /&(?!(?:amp|lt|gt|quot|apos);|#\d+;|#x[\da-fA-F]+;)/;
const AMP_PROBLEM = "a bare & or an undefined entity is not allowed";

/** Reads one element that starts at `at` (a `<name` tag) up to and including its closing tag. */
function readElement(src: string, at: number): Read {
  const stack: XmlElement[] = [];
  let i = at;
  while (i < src.length) {
    if (src.startsWith("<!--", i)) { const end = src.indexOf("-->", i + 4); if (end < 0) return { problem: "a comment is never closed" }; i = end + 3; continue; }
    if (src.startsWith("<![CDATA[", i)) { const end = src.indexOf("]]>", i + 9); if (end < 0) return { problem: "a CDATA section is never closed" }; i = end + 3; continue; }
    if (src.startsWith("<?", i)) { const end = src.indexOf("?>", i + 2); if (end < 0) return { problem: "a processing instruction is never closed" }; i = end + 2; continue; }
    if (src.startsWith("<!", i)) return { problem: "DOCTYPE and other declarations are not supported" };
    if (src.startsWith("</", i)) {
      CLOSE.lastIndex = i;
      const m = CLOSE.exec(src);
      if (!m) return { problem: "a closing tag is malformed" };
      const top = stack.pop();
      if (!top || top.name !== m[1]) return { problem: `closing tag </${m[1]!.slice(0, 40)}> does not match the open tag` };
      i = CLOSE.lastIndex;
      if (!stack.length) return { root: top, end: i };
      continue;
    }
    if (src[i] === "<") {
      OPEN.lastIndex = i;
      const m = OPEN.exec(src);
      if (!m) return { problem: "a tag is malformed (attribute values must be quoted)" };
      if (m[2]) {
        if (BAD_AMP.test(m[2])) return { problem: AMP_PROBLEM };
        const names = [...m[2].matchAll(ATTRIBUTES)].map(attribute => attribute[1]);
        if (new Set(names).size < names.length) return { problem: `<${m[1]!.slice(0, 40)}> has the same attribute twice` };
      }
      const node: XmlElement = { name: m[1]!, children: [] };
      stack[stack.length - 1]?.children.push(node);
      i = OPEN.lastIndex;
      if (!m[3]) stack.push(node);
      else if (!stack.length) return { root: node, end: i };
      continue;
    }
    const next = src.indexOf("<", i);
    const chunk = next < 0 ? src.slice(i) : src.slice(i, next);
    if (BAD_AMP.test(chunk)) return { problem: AMP_PROBLEM };
    i += chunk.length;
  }
  return { problem: `<${(stack[stack.length - 1]?.name ?? "").slice(0, 40)}> is never closed` };
}

/** Skips whitespace and comments. Returns the next position, or a problem when a comment is unclosed. */
function skipMisc(src: string, i: number): number | string {
  for (;;) {
    while (i < src.length && /\s/.test(src[i]!)) i++;
    if (!src.startsWith("<!--", i)) return i;
    const end = src.indexOf("-->", i + 4);
    if (end < 0) return "a comment is never closed";
    i = end + 3;
  }
}

/** Parses a whole XML document: an optional declaration, comments, exactly one root element. */
export function parseXmlDocument(text: string): { root: XmlElement } | { problem: string } {
  let src = text.trim();
  if (!src) return { problem: "the reply is empty" };
  if (src.length > XML_SCAN_CAP) return { problem: `the reply is longer than ${XML_SCAN_CAP} characters` };
  src = src.replace(/^<\?xml\b[^?]*\?>/, "");
  const start = skipMisc(src, 0);
  if (typeof start === "string") return { problem: start };
  if (start >= src.length) return { problem: "there is no root element" };
  if (src.startsWith("<!", start)) return { problem: "DOCTYPE and other declarations are not supported" };
  if (src[start] !== "<" || src[start + 1] === "/") return { problem: src[start] === "<" ? "a closing tag comes before any open tag" : "text outside the root element" };
  const read = readElement(src, start);
  if ("problem" in read) return read;
  const after = skipMisc(src, read.end);
  if (typeof after === "string") return { problem: after };
  if (after < src.length) return { problem: src[after] === "<" && src[after + 1] !== "/" ? "there is more than one root element" : "text outside the root element" };
  return { root: read.root };
}

/** Well-formedness of an XML document. Returns the problem, or undefined. */
export function xmlProblem(text: string): string | undefined {
  const parsed = parseXmlDocument(text);
  return "problem" in parsed ? parsed.problem : undefined;
}

/** XML elements embedded anywhere in free text: each `<name` that opens a well-formed element, outermost first. At most 50 attempts. */
export function embeddedXml(text: string): XmlElement[] {
  const src = text.slice(0, XML_SCAN_CAP), found: XmlElement[] = [];
  const start = new RegExp(`<[${NAME_START}]`, "gu");
  let attempts = 0;
  for (let m = start.exec(src); m && attempts < MAX_CANDIDATES; m = start.exec(src)) {
    attempts++;
    const read = readElement(src, m.index);
    if ("root" in read) { found.push(read.root); start.lastIndex = read.end; }
  }
  return found;
}

/** Splits a required-element path. `/` separates when present (so names with dots stay addressable), otherwise `.` does. */
export function splitXmlPath(path: string): string[] {
  return path.includes("/") ? path.split("/") : path.split(".");
}

/** The first path (from the root element down, such as `order.items.item`) that the tree does not hold, or undefined. */
export function missingXmlPath(root: XmlElement, paths: readonly string[]): string | undefined {
  return paths.find(path => {
    const [first, ...rest] = splitXmlPath(path);
    let level = root.name === first ? [root] : [];
    for (const name of rest) level = level.flatMap(node => node.children.filter(child => child.name === name));
    return level.length === 0;
  });
}
