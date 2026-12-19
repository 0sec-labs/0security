/**
 * The prompt template language: `{{name}}` placeholders plus a small, logic-light subset of Jinja/Nunjucks. Nothing in a template
 * runs code: there are no user filters, no calls, no arithmetic and no access to anything but the case's variables.
 *
 *   {{ question }}                         a variable; {{ user.name }} and {{ items.0 }} read into a JSON value
 *   {{ name | upper }}                     filters: upper, lower, trim, json, join(", "), default("text")
 *   {% if tone == "formal" %}...{% elif tone %}...{% else %}...{% endif %}
 *   {% for doc in docs %}{{ loop.index }}. {{ doc.title }}{% endfor %}
 *   {% raw %}{{ kept as written }}{% endraw %}
 *
 * Values are inserted in one pass: a value that holds `{{x}}` or `{% if %}` stays text. `{%-` and `-%}` remove the whitespace
 * before or after a tag. A `{%` that does not start one of the tags above is plain text, so prompts that quote other template
 * languages keep working. An unknown filter or an unbalanced block is an error, reported when the config is read.
 */

export const TEMPLATE_LIMITS = { depth: 10, loopItems: 1000, steps: 100_000, output: 200_000 } as const;
export const TEMPLATE_FILTERS = ["upper", "lower", "trim", "json", "join", "default"] as const;
type FilterName = (typeof TEMPLATE_FILTERS)[number];

type Literal = { kind: "literal"; value: string };
type Name = { kind: "name"; name: string };
interface Expr { head: Literal | Name; filters: { name: FilterName; args: string[] }[] }
interface Cond { negate: boolean; left: Expr; op?: "==" | "!="; right?: Expr }
type Node =
  | { kind: "text"; text: string }
  | { kind: "output"; expr: Expr }
  | { kind: "if"; branches: { cond: Cond; body: Node[] }[]; otherwise?: Node[] }
  | { kind: "for"; item: string; source: Expr; body: Node[] };

export class TemplateError extends Error {}

const TAG_WORDS = "if|elif|else|endif|for|endfor|raw|endraw";
// `{{ ... }}` without braces inside (as before), or a known `{% keyword ... %}` tag.
const TOKEN = new RegExp(`\\{\\{([^{}]*?)\\}\\}|\\{%(-?)\\s*(${TAG_WORDS})\\b((?:[^%]|%(?!\\}))*?)(-?)%\\}`, "g");
const ENDRAW = /\{%(-?)\s*endraw\s*(-?)%\}/g;
const LOOP_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const NUMBER = /^-?\d+(?:\.\d+)?$/;

/** Splits on `sep` outside quoted strings and parentheses. */
function splitOutside(text: string, sep: string): string[] {
  const parts: string[] = [];
  let quote = "", depth = 0, start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) { if (ch === "\\") i++; else if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && text.startsWith(sep, i)) { parts.push(text.slice(start, i)); start = i + sep.length; i += sep.length - 1; }
  }
  parts.push(text.slice(start));
  return parts;
}

function readLiteral(raw: string): string | undefined {
  const text = raw.trim();
  if (NUMBER.test(text)) return text;
  if (text.length >= 2 && (text[0] === '"' || text[0] === "'") && text.at(-1) === text[0]) {
    const body = text.slice(1, -1);
    let out = "";
    for (let i = 0; i < body.length; i++) {
      const ch = body[i]!;
      if (ch === text[0]) return undefined;
      if (ch !== "\\") { out += ch; continue; }
      const next = body[++i];
      out += next === "n" ? "\n" : next === "t" ? "\t" : next ?? "";
    }
    return out;
  }
  return undefined;
}

function parseExpr(raw: string): Expr {
  const [headText = "", ...filterTexts] = splitOutside(raw, "|");
  const headTrim = headText.trim();
  if (!headTrim) throw new TemplateError(`'{{${raw.slice(0, 40)}}}' has no variable`);
  const literal = readLiteral(headTrim);
  let head: Expr["head"];
  if (literal !== undefined) head = { kind: "literal", value: literal };
  else if (/["'()]/.test(headTrim)) throw new TemplateError(`'${headTrim.slice(0, 40)}' is not a variable name or a quoted text`);
  else head = { kind: "name", name: headTrim };
  const filters = filterTexts.map(text => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([\s\S]*)\))?\s*$/.exec(text);
    if (!m) throw new TemplateError(`'${text.trim().slice(0, 40)}' is not a filter (known: ${TEMPLATE_FILTERS.join(", ")})`);
    const name = m[1]!;
    if (!(TEMPLATE_FILTERS as readonly string[]).includes(name)) throw new TemplateError(`unknown filter '${name.slice(0, 40)}' (known: ${TEMPLATE_FILTERS.join(", ")}; custom logic goes through a script prompt)`);
    const args = m[2] === undefined || !m[2].trim() ? [] : splitOutside(m[2], ",").map(arg => {
      const value = readLiteral(arg);
      if (value === undefined) throw new TemplateError(`the arguments of filter '${name}' must be quoted texts or numbers`);
      return value;
    });
    const [min, max] = name === "default" ? [1, 1] : name === "join" ? [0, 1] : [0, 0];
    if (args.length < min || args.length > max) throw new TemplateError(`filter '${name}' takes ${max === 0 ? "no arguments" : min === max ? "one argument" : "at most one argument"}`);
    return { name: name as FilterName, args };
  });
  return { head, filters };
}

function parseCond(raw: string): Cond {
  let text = raw.trim();
  let negate = false;
  if (/^not\s/.test(text)) { negate = true; text = text.slice(3).trim(); }
  if (!text) throw new TemplateError("an if needs a condition");
  for (const op of ["==", "!="] as const) {
    const parts = splitOutside(text, op);
    if (parts.length === 2) return { negate, left: parseExpr(parts[0]!), op, right: parseExpr(parts[1]!) };
    if (parts.length > 2) throw new TemplateError(`a condition may compare only once ('${text.slice(0, 40)}')`);
  }
  return { negate, left: parseExpr(text) };
}

type Frame = { kind: "root"; body: Node[] } | { kind: "if"; node: Extract<Node, { kind: "if" }>; body: Node[]; sawElse: boolean } | { kind: "for"; node: Extract<Node, { kind: "for" }>; body: Node[] };

/** Parses a template into its node tree. Throws a TemplateError with a short reason. */
export function parseTemplate(template: string): Node[] {
  const root: Frame = { kind: "root", body: [] };
  const stack: Frame[] = [root];
  const top = (): Frame => stack[stack.length - 1]!;
  let trimNext = false;
  const pushText = (text: string, trimEnd: boolean): void => {
    let t = trimNext ? text.replace(/^\s+/, "") : text;
    if (trimEnd) t = t.replace(/\s+$/, "");
    trimNext = false;
    if (t) top().body.push({ kind: "text", text: t });
  };
  let last = 0;
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(template); m; m = TOKEN.exec(template)) {
    const trimBefore = m[2] === "-";
    pushText(template.slice(last, m.index), trimBefore);
    last = TOKEN.lastIndex;
    if (m[1] !== undefined) { top().body.push({ kind: "output", expr: parseExpr(m[1]) }); continue; }
    const word = m[3]!, rest = (m[4] ?? "").trim();
    trimNext = m[5] === "-";
    const frame = top();
    switch (word) {
      case "raw": {
        if (rest) throw new TemplateError("raw takes nothing after it");
        ENDRAW.lastIndex = last;
        const end = ENDRAW.exec(template);
        if (!end) throw new TemplateError("{% raw %} is not closed by {% endraw %}");
        pushText(template.slice(last, end.index), end[1] === "-");
        last = ENDRAW.lastIndex; TOKEN.lastIndex = last;
        trimNext = end[2] === "-";
        break;
      }
      case "endraw": throw new TemplateError("{% endraw %} without {% raw %}");
      case "if": {
        if (stack.length > TEMPLATE_LIMITS.depth) throw new TemplateError(`blocks nest deeper than ${TEMPLATE_LIMITS.depth}`);
        const body: Node[] = [];
        const node: Extract<Node, { kind: "if" }> = { kind: "if", branches: [{ cond: parseCond(rest), body }] };
        frame.body.push(node);
        stack.push({ kind: "if", node, body, sawElse: false });
        break;
      }
      case "elif": case "else": {
        if (frame.kind !== "if") throw new TemplateError(`{% ${word} %} outside an {% if %}`);
        if (frame.sawElse) throw new TemplateError(`{% ${word} %} after {% else %}`);
        const body: Node[] = [];
        if (word === "elif") frame.node.branches.push({ cond: parseCond(rest), body });
        else { if (rest) throw new TemplateError("else takes nothing after it"); frame.node.otherwise = body; frame.sawElse = true; }
        frame.body = body;
        break;
      }
      case "endif": case "endfor": {
        if (rest) throw new TemplateError(`${word} takes nothing after it`);
        if (frame.kind !== (word === "endif" ? "if" : "for")) throw new TemplateError(`{% ${word} %} does not close an open {% ${word === "endif" ? "if" : "for"} %}`);
        stack.pop();
        break;
      }
      case "for": {
        if (stack.length > TEMPLATE_LIMITS.depth) throw new TemplateError(`blocks nest deeper than ${TEMPLATE_LIMITS.depth}`);
        const fm = /^([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([\s\S]+)$/.exec(rest);
        if (!fm || !LOOP_NAME.test(fm[1]!)) throw new TemplateError(`a for loop is written {% for item in list %} ('${rest.slice(0, 40)}')`);
        if (fm[1] === "loop") throw new TemplateError("'loop' is reserved for the loop counters");
        const body: Node[] = [];
        const node: Extract<Node, { kind: "for" }> = { kind: "for", item: fm[1]!, source: parseExpr(fm[2]!), body };
        frame.body.push(node);
        stack.push({ kind: "for", node, body });
        break;
      }
    }
  }
  pushText(template.slice(last), false);
  const open = top();
  if (open.kind !== "root") throw new TemplateError(`{% ${open.kind} %} is not closed by {% end${open.kind} %}`);
  return root.body;
}

/** The reason a template cannot be used, or undefined when it parses. */
export function templateProblem(template: string): string | undefined {
  try { parseTemplate(template); return undefined; } catch (error) { if (error instanceof TemplateError) return error.message; throw error; }
}

const exprNames = (expr: Expr): string[] => expr.head.kind === "name" ? [expr.head.name] : [];

/**
 * The variable names a template reads, in order of first use. With `requiredOnly`, only those a case must define: placeholders
 * outside any if or for block that have no `default` filter (a name tested by an if or looped over may be absent). Names bound by
 * a for loop, and `loop`, are left out of the required list.
 */
export function templateNames(template: string, requiredOnly = false, freeOnly = false): string[] {
  let nodes: Node[];
  try { nodes = parseTemplate(template); } catch { return []; }
  const out: string[] = [];
  const walk = (list: readonly Node[], nested: boolean, bound: ReadonlySet<string>): void => {
    const collect = (expr: Expr) => {
      for (const name of exprNames(expr)) if (!(requiredOnly || freeOnly) || !bound.has(name.split(".")[0]!)) out.push(name);
    };
    for (const node of list) {
      if (node.kind === "output") {
        if (requiredOnly && (nested || node.expr.filters.some(f => f.name === "default"))) continue;
        collect(node.expr);
      } else if (node.kind === "if") {
        if (!requiredOnly) for (const b of node.branches) { collect(b.cond.left); if (b.cond.right) collect(b.cond.right); }
        for (const b of node.branches) walk(b.body, true, bound);
        if (node.otherwise) walk(node.otherwise, true, bound);
      } else if (node.kind === "for") {
        if (!requiredOnly) collect(node.source);
        walk(node.body, true, new Set([...bound, node.item, "loop"]));
      }
    }
  };
  walk(nodes, false, new Set(["loop"]));
  return [...new Set(out)];
}

// ---------------------------------------------------------------------------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
const asText = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value) ?? "";
/** A list, or text that holds a JSON list. */
function asList(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trimStart().startsWith("[")) { try { const parsed: unknown = JSON.parse(value); if (Array.isArray(parsed)) return parsed; } catch { /* plain text */ } }
  return undefined;
}
/** Text that holds JSON is read as JSON when a path walks into it. */
function parsed(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return undefined; }
}
/** Case variables are text, so `false` written in the config is the text "false" and counts as false, like the empty text. */
const truthy = (value: unknown): boolean => {
  if (value === undefined || value === null || value === false || value === 0) return false;
  if (typeof value === "string") return value !== "" && value !== "false";
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return true;
};

export interface RenderResult { text: string; missing: string[]; error?: string }

/** Renders a template against the case's variables. Never throws: a parse or render error comes back in `error`, with `text` "". */
export function renderTemplateText(template: string, vars: Readonly<Record<string, string>>): RenderResult {
  const missing: string[] = [];
  let nodes: Node[];
  try { nodes = parseTemplate(template); } catch (error) { if (error instanceof TemplateError) return { text: "", missing, error: error.message }; throw error; }
  let steps = 0, size = 0;
  const parts: string[] = [];
  const emit = (text: string): void => {
    size += text.length;
    if (size > TEMPLATE_LIMITS.output) throw new TemplateError(`the rendered text is longer than ${TEMPLATE_LIMITS.output} characters`);
    parts.push(text);
  };
  type Scope = ReadonlyMap<string, unknown>;
  const lookup = (name: string, scope: Scope): unknown => {
    const keys = name.split(".");
    let value: unknown;
    if (scope.has(keys[0]!)) value = scope.get(keys[0]!);
    else if (hasOwn(vars, name)) return vars[name];
    else if (hasOwn(vars, keys[0]!)) value = vars[keys[0]!];
    else return undefined;
    for (const key of keys.slice(1)) {
      value = parsed(value);
      if (Array.isArray(value) && /^\d+$/.test(key) && Number(key) < value.length) value = value[Number(key)];
      else if (isObject(value) && hasOwn(value, key)) value = value[key];
      else return undefined;
    }
    return value;
  };
  const evaluate = (expr: Expr, scope: Scope): unknown => {
    let value: unknown = expr.head.kind === "literal" ? expr.head.value : lookup(expr.head.name, scope);
    for (const filter of expr.filters) {
      if (filter.name === "default") { if (value === undefined || value === "") value = filter.args[0]!; continue; }
      if (value === undefined) return undefined;
      switch (filter.name) {
        case "upper": value = asText(value).toUpperCase(); break;
        case "lower": value = asText(value).toLowerCase(); break;
        case "trim": value = asText(value).trim(); break;
        case "json": value = JSON.stringify(value) ?? ""; break;
        case "join": {
          const list = asList(value);
          if (!list) throw new TemplateError("filter 'join' needs a list");
          value = list.map(asText).join(filter.args[0] ?? "");
          break;
        }
      }
    }
    return value;
  };
  const test = (cond: Cond, scope: Scope): boolean => {
    const left = evaluate(cond.left, scope);
    let result: boolean;
    if (!cond.op) result = truthy(left);
    else {
      const right = evaluate(cond.right!, scope);
      const same = left !== undefined && right !== undefined && asText(left) === asText(right);
      result = cond.op === "==" ? same : !same;
    }
    return cond.negate ? !result : result;
  };
  const run = (list: readonly Node[], scope: Scope): void => {
    for (const node of list) {
      if (++steps > TEMPLATE_LIMITS.steps) throw new TemplateError(`the template takes more than ${TEMPLATE_LIMITS.steps} steps to render`);
      if (node.kind === "text") emit(node.text);
      else if (node.kind === "output") {
        const value = evaluate(node.expr, scope);
        if (value === undefined) { const name = node.expr.head.kind === "name" ? node.expr.head.name : ""; if (!missing.includes(name)) missing.push(name); }
        else emit(asText(value));
      } else if (node.kind === "if") {
        const branch = node.branches.find(b => test(b.cond, scope));
        if (branch) run(branch.body, scope); else if (node.otherwise) run(node.otherwise, scope);
      } else {
        const source = evaluate(node.source, scope);
        if (source === undefined) continue;
        const items = asList(source);
        if (!items) throw new TemplateError(`for ${node.item} in ${node.source.head.kind === "name" ? node.source.head.name : "a text"}: the value is not a list`);
        if (items.length > TEMPLATE_LIMITS.loopItems) throw new TemplateError(`a loop has more than ${TEMPLATE_LIMITS.loopItems} items`);
        items.forEach((item, index) => {
          const inner = new Map(scope);
          inner.set(node.item, item);
          inner.set("loop", { index: index + 1, index0: index, first: index === 0, last: index === items.length - 1, length: items.length });
          run(node.body, inner);
        });
      }
    }
  };
  try { run(nodes, new Map()); } catch (error) { if (error instanceof TemplateError) return { text: "", missing, error: error.message }; throw error; }
  return { text: parts.join(""), missing };
}
