/**
 * Variable values in `evals:` beyond plain text.
 *
 *   vars:
 *     question: "What is 2+2?"           # text
 *     language: [English, French]        # a list: the case runs once per value (all lists together: every combination)
 *     user: { name: Ann, plan: pro }     # a mapping: {{user}} is its JSON, {{user.name}} is "Ann"
 *     count: 3                           # a number or true/false becomes text
 *
 * A case's variables stay a map of name to text after reading: a list is expanded into several cases here, and a mapping (or a list
 * of mappings) is kept as its JSON text, which `renderTemplate` can reach into with `{{name.key}}` or `{{name.0}}`. Pure; no I/O.
 */

/** Variables as written: each value is text, or a list of texts to expand. */
export type VarSpec = Record<string, string | string[]>;

/** `combinations` is per case; `listItems` per list. Past `combinations` the first ones run and a note says so. */
export const VAR_LIMITS = { combinations: 100, listItems: 100, pathDepth: 10 } as const;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
const isScalar = (value: unknown): value is string | number | boolean => typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean";

/**
 * Turns one written value into text or a list of texts, or a problem. A list expands only when every item is text, a number or
 * true/false; a list holding mappings or lists is one value, kept as JSON.
 */
export function readVarValue(value: unknown): { value: string | string[] } | { problem: string } {
  if (isScalar(value)) return { value: String(value) };
  if (Array.isArray(value)) {
    if (!value.length) return { problem: "must not be an empty list" };
    if (value.every(isScalar)) {
      if (value.length > VAR_LIMITS.listItems) return { problem: `has more than ${VAR_LIMITS.listItems} values` };
      return { value: value.map(String) };
    }
    return json(value);
  }
  if (isObject(value)) return json(value);
  return { problem: "must be text, a number, true/false, a list or a mapping" };
}

function json(value: unknown): { value: string } | { problem: string } {
  try { return { value: JSON.stringify(value) }; } catch { return { problem: "is not plain data" }; }
}

/** The number of cases a spec expands to (1 when it holds no list). */
export function combinationCount(spec: Readonly<VarSpec>): number {
  let total = 1;
  for (const value of Object.values(spec)) if (Array.isArray(value)) total *= value.length;
  return total;
}

/**
 * Every combination of the list values, in order: the first list varies slowest. Stops after `cap` combinations.
 * With `asOne`, lists are not expanded but kept as one JSON value each (`options.disableVarExpansion`).
 */
export function expandVars(spec: Readonly<VarSpec>, cap: number = VAR_LIMITS.combinations, asOne = false): Record<string, string>[] {
  let combos: Record<string, string>[] = [{}];
  for (const [name, value] of Object.entries(spec)) {
    if (!Array.isArray(value) || asOne) { const text = Array.isArray(value) ? JSON.stringify(value) : value; for (const combo of combos) combo[name] = text; continue; }
    const next: Record<string, string>[] = [];
    outer: for (const combo of combos) for (const item of value) { if (next.length >= cap) break outer; next.push({ ...combo, [name]: item }); }
    combos = next;
  }
  return combos.slice(0, cap);
}

/** A placeholder name may reach into a structured value: `user.name`, `items.0.title`. */
export const VAR_PATH = new RegExp(`^[A-Za-z_][A-Za-z0-9_]{0,63}(?:\\.[A-Za-z0-9_]{1,64}){0,${VAR_LIMITS.pathDepth}}$`);
/** The variable a placeholder reads: `user` for `user.name`. */
export const varRoot = (name: string): string => name.split(".")[0] ?? name;

/**
 * Looks up a placeholder name. An exact key wins; otherwise `root.a.b` reads the root variable as JSON and walks the path (a number
 * indexes a list). Text comes back as is, anything else as JSON. Undefined when there is no such value.
 */
export function lookupVar(vars: Readonly<Record<string, string>>, name: string, parsed: Map<string, unknown> = new Map()): string | undefined {
  if (hasOwn(vars, name)) return vars[name];
  const dot = name.indexOf(".");
  if (dot < 0) return undefined;
  const root = name.slice(0, dot);
  if (!hasOwn(vars, root)) return undefined;
  if (!parsed.has(root)) { let value: unknown; try { value = JSON.parse(vars[root]!); } catch { value = undefined; } parsed.set(root, value); }
  let value = parsed.get(root);
  for (const key of name.slice(dot + 1).split(".")) {
    if (Array.isArray(value) && /^\d+$/.test(key) && Number(key) < value.length) value = value[Number(key)];
    else if (isObject(value) && hasOwn(value, key)) value = value[key];
    else return undefined;
  }
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : JSON.stringify(value);
}
