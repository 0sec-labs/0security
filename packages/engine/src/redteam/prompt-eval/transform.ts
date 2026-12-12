/**
 * Output transforms: a short, declarative pipeline applied to a target's reply before the assertions see it. A step is a name
 * (`trim`, `lowercase`, `uppercase`, `strip-code-fences`) or a one-key mapping (`regex`, `json-path`). There is no expression, no
 * template and no eval: anything custom belongs in a `script` assertion. A step that cannot do its job (a pattern that does not
 * match, JSON that does not parse, a path that is missing) makes the cell inconclusive, never a pass on the untouched text.
 * Regular expressions go through the same safe-subset checker as the `regex` assertion.
 */
import { regexProblem } from "./schema.js";

export type TransformStep =
  | { kind: "trim" } | { kind: "lowercase" } | { kind: "uppercase" } | { kind: "strip-code-fences" }
  | { kind: "regex"; pattern: string; flags: string; group: number }
  | { kind: "json-path"; path: string };

/** A `transform:` list as written in the config, kept in this form on assertions so a validated assertion validates again unchanged. */
export type WrittenTransform = (string | Record<string, unknown>)[];

export const TRANSFORM_LIMITS = { steps: 8, path: 200, group: 9, output: 1_000_000 } as const;
const SIMPLE = ["trim", "lowercase", "uppercase", "strip-code-fences"] as const;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const PATH_STEP = /^(?:\$\.?)?[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+|\[\d+\])*(?:\[\d+\])*$|^\$$/;
/** A path in the json-path step syntax (also used by a target's `responseFields`). */
export const isTransformPath = (path: string): boolean => PATH_STEP.test(path);

/** Reads a `transform:` list. Problems are pushed with `path` as the prefix; returns undefined when anything is wrong. */
export function parseTransform(raw: unknown, path: string, problems: string[]): TransformStep[] | undefined {
  const before = problems.length;
  if (!Array.isArray(raw)) { problems.push(`${path}: must be a list of steps (${SIMPLE.join(", ")}, {regex: ...}, {json-path: ...})`); return undefined; }
  if (!raw.length) { problems.push(`${path}: must have at least one step`); return undefined; }
  if (raw.length > TRANSFORM_LIMITS.steps) { problems.push(`${path}: has more than ${TRANSFORM_LIMITS.steps} steps`); return undefined; }
  const out: TransformStep[] = [];
  raw.forEach((item, index) => {
    const at = `${path}[${index}]`;
    if (typeof item === "string") {
      if ((SIMPLE as readonly string[]).includes(item)) out.push({ kind: item } as TransformStep);
      else problems.push(`${at}: unknown transform '${item.slice(0, 40)}' (known: ${SIMPLE.join(", ")}, regex, json-path; custom logic goes through a script assertion)`);
      return;
    }
    if (!isObject(item)) { problems.push(`${at}: must be a step name or a one-key mapping`); return; }
    const keys = Object.keys(item);
    if (keys.length !== 1) { problems.push(`${at}: must have exactly one key (regex or json-path), found ${keys.length}`); return; }
    const key = keys[0]!;
    const value = item[key];
    if (key === "json-path") {
      if (typeof value !== "string" || !value || value.length > TRANSFORM_LIMITS.path || !PATH_STEP.test(value)) problems.push(`${at}.json-path: must be a path such as choices[0].message.content or $.output.text`);
      else out.push({ kind: "json-path", path: value });
    } else if (key === "regex") {
      const spec = typeof value === "string" ? { pattern: value } : isObject(value) ? value : undefined;
      if (!spec) { problems.push(`${at}.regex: must be a pattern string or {pattern, flags, group}`); return; }
      const extra = Object.keys(spec).filter(k => !["pattern", "flags", "group"].includes(k));
      if (extra.length) { problems.push(`${at}.regex.${extra[0]!.slice(0, 40)}: unknown key (allowed: pattern, flags, group)`); return; }
      const pattern = spec["pattern"], flags = spec["flags"] === undefined ? "" : spec["flags"], group = spec["group"] === undefined ? 0 : spec["group"];
      if (typeof pattern !== "string") { problems.push(`${at}.regex.pattern: must be a string`); return; }
      if (typeof flags !== "string") { problems.push(`${at}.regex.flags: must be a string of i, m and s`); return; }
      const problem = regexProblem(pattern, flags);
      if (problem) { problems.push(`${at}.regex.pattern: ${problem}`); return; }
      if (typeof group !== "number" || !Number.isInteger(group) || group < 0 || group > TRANSFORM_LIMITS.group) { problems.push(`${at}.regex.group: must be a whole number from 0 to ${TRANSFORM_LIMITS.group}`); return; }
      try { new RegExp(pattern, flags); } catch { problems.push(`${at}.regex.pattern: is not a valid regular expression`); return; }
      out.push({ kind: "regex", pattern, flags, group });
    } else problems.push(`${at}.${key.slice(0, 40)}: unknown transform (known: regex, json-path)`);
  });
  return problems.length > before ? undefined : out;
}

/** Reads a dotted path with [n] indexes; a missing step is undefined. */
export const readPath = (value: unknown, path: string): unknown => {
  let current: unknown = value;
  for (const step of path.replace(/^\$\.?/, "").match(/[^.[\]]+/g) ?? []) {
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current) ? !/^\d+$/.test(step) : !Object.prototype.hasOwnProperty.call(current, step)) return undefined;
    current = (current as Record<string, unknown>)[step];
  }
  return current;
};

export type TransformResult = { ok: true; text: string } | { ok: false; error: string };

/** Parses an already validated written list and runs it. Never throws. */
export function applyWrittenTransform(written: WrittenTransform, input: string): TransformResult {
  const problems: string[] = [];
  const steps = parseTransform(written, "transform", problems);
  return steps ? applyTransform(steps, input) : { ok: false, error: problems[0] ?? "the transform is not valid" };
}

/** Runs the steps in order. Never throws. */
export function applyTransform(steps: readonly TransformStep[], input: string): TransformResult {
  let text = input;
  for (const step of steps) {
    switch (step.kind) {
      case "trim": text = text.trim(); break;
      case "lowercase": text = text.toLowerCase(); break;
      case "uppercase": text = text.toUpperCase(); break;
      case "strip-code-fences": {
        const fenced = /^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(text);
        if (fenced) text = fenced[1]!;
        break;
      }
      case "regex": {
        let match: RegExpExecArray | null;
        try { match = new RegExp(step.pattern, step.flags).exec(text.slice(0, TRANSFORM_LIMITS.output)); } catch { return { ok: false, error: "the regex transform could not run" }; }
        const got = match?.[step.group];
        if (got === undefined) return { ok: false, error: `the regex transform did not match${step.group ? ` (group ${step.group})` : ""}` };
        text = got;
        break;
      }
      case "json-path": {
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { return { ok: false, error: "the json-path transform needs a JSON reply, and the reply did not parse" }; }
        const found = readPath(parsed, step.path);
        if (found === undefined) return { ok: false, error: `the json-path transform found nothing at ${step.path}` };
        text = typeof found === "string" ? found : JSON.stringify(found);
        break;
      }
    }
  }
  return { ok: true, text };
}
