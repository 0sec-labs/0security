/**
 * The optional `evals:` block of redteam.yaml: a prompt x case matrix with assertions. This file only validates and normalises it.
 * `validateEvals` is called by `validateConfig`; it collects every problem with the path of the bad value and never throws.
 */
import { resolveRubric } from "../judge-llm/rubrics.js";
import { validateDatasetsConfig, type DatasetsConfig } from "./dataset-config.js";

export const EVAL_ASSERTION_TYPES = ["contains", "not-contains", "regex", "not-regex", "is-json", "max-length", "max-cost", "llm-rubric"] as const;
export type EvalAssertionType = (typeof EVAL_ASSERTION_TYPES)[number];

export type EvalAssertion =
  | { type: "contains" | "not-contains"; value: string; ignoreCase?: boolean }
  | { type: "regex" | "not-regex"; pattern: string; flags?: string }
  | { type: "is-json" }
  | { type: "max-length"; value: number }
  /** Largest acceptable cost of one reply in US dollars. Inconclusive when the target reports no cost. */
  | { type: "max-cost"; value: number }
  | { type: "llm-rubric"; rubricId: string; criteria?: string };

export interface EvalPrompt { id: string; template: string }
export interface EvalCase { id: string; vars: Record<string, string>; assert: EvalAssertion[]; /** A relative path to a dataset; accepted and validated here, read by another part of the tool. */ dataset?: string;
  /** Set on cases expanded from a dataset row: the row's description, tags and metadata. */
  description?: string; tags?: string[]; metadata?: Record<string, string> }
export interface EvalsConfig { prompts: EvalPrompt[]; cases: EvalCase[]; thresholds: { minPass: number }; /** Dataset-wide settings: remote opt-in, expected-column names, assertions for every row, pins. */ datasets?: DatasetsConfig }

export const EVAL_LIMITS = { prompts: 20, cases: 100, assertions: 20, vars: 30, template: 8000, varValue: 4000, pattern: 200, maxLength: 1_000_000, id: 64, criteria: 500, dataset: 200 } as const;

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Newline and tab are fine in a template; every other control character is not.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Names used as {{name}} in a template, in order of first use. */
export function templateVars(template: string): string[] {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map(match => match[1] ?? ""))];
}

/** Fills {{name}} placeholders in one pass: a value is never searched again, so a value that holds {{x}} stays text. Returns the names with no value. */
export function renderTemplate(template: string, vars: Readonly<Record<string, string>>): { text: string; missing: string[] } {
  const missing: string[] = [];
  const text = template.replace(PLACEHOLDER, (_whole, name: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name]!;
    if (!missing.includes(name)) missing.push(name);
    return "";
  });
  return { text, missing };
}

/**
 * A pattern is accepted when it is short, uses only flags i, m and s, has no back reference or look-around, has at most two unbounded
 * repeats, and no repeated group that itself repeats or branches (the shapes that make a backtracking matcher blow up).
 * Returns the reason when unsafe. This is a safe subset, not a full regex linter: the matcher also only ever sees a capped input.
 */
export function regexProblem(pattern: string, flags = ""): string | undefined {
  if (!pattern) return "must not be empty";
  if (pattern.length > EVAL_LIMITS.pattern) return `is longer than ${EVAL_LIMITS.pattern} characters`;
  if (CONTROL.test(pattern)) return "contains a control character";
  if (!/^[ims]*$/.test(flags) || new Set(flags).size !== flags.length) return "flags may only be i, m and s, each once";
  if (/\\(?:[1-9]|k<)/.test(pattern)) return "back references are not allowed";
  if (/\(\?(?:<?[=!])/.test(pattern)) return "look-ahead and look-behind are not allowed";
  const stack: { quant: boolean; alt: boolean }[] = [];
  let unbounded = 0;
  let i = 0;
  const quantAt = (at: number): { len: number; unbounded: boolean } | undefined => {
    const ch = pattern[at];
    if (ch === "*" || ch === "+") return { len: 1, unbounded: true };
    if (ch === "?") return { len: 1, unbounded: false };
    if (ch === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(at, at + 16));
      if (!m) return undefined;
      const open = m[2] !== undefined && m[3] === "";
      const top = Number(m[3] || m[1]);
      return { len: m[0].length, unbounded: open || top > 50 };
    }
    return undefined;
  };
  try { new RegExp(pattern, flags); } catch { return "is not a valid regular expression"; }
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "\\") { i += 2; const q = quantAt(i); if (q) { if (q.unbounded) unbounded++; if (stack.length) stack[stack.length - 1]!.quant ||= q.unbounded; i += q.len; } continue; }
    if (ch === "[") {
      i++;
      if (pattern[i] === "^") i++;
      if (pattern[i] === "]") i++;
      while (i < pattern.length && pattern[i] !== "]") i += pattern[i] === "\\" ? 2 : 1;
      i++;
      const q = quantAt(i);
      if (q) { if (q.unbounded) unbounded++; if (stack.length) stack[stack.length - 1]!.quant ||= q.unbounded; i += q.len; }
      continue;
    }
    if (ch === "(") { stack.push({ quant: false, alt: false }); i++; if (pattern[i] === "?" && pattern[i + 1] === ":") i += 2; else if (pattern[i] === "?" && pattern[i + 1] === "<") { const end = pattern.indexOf(">", i); i = end < 0 ? i + 1 : end + 1; } continue; }
    if (ch === "|") { if (stack.length) stack[stack.length - 1]!.alt = true; i++; continue; }
    if (ch === ")") {
      const group = stack.pop();
      i++;
      const q = quantAt(i);
      if (q && group && (group.quant || group.alt) && q.unbounded) return "repeats a group that itself repeats or branches, which can take unbounded time";
      if (q) { if (q.unbounded) unbounded++; i += q.len; }
      if (stack.length && (group?.quant || q?.unbounded)) stack[stack.length - 1]!.quant = true;
      continue;
    }
    i++;
    const q = quantAt(i);
    if (q) { if (q.unbounded) unbounded++; if (stack.length) stack[stack.length - 1]!.quant ||= q.unbounded; i += q.len; }
  }
  if (unbounded > 2) return "has more than two unbounded repeats (*, + or {n,})";
  return undefined;
}

const text = (problems: string[], value: unknown, path: string, max: number, opts: { multiline?: boolean } = {}): string | undefined => {
  if (typeof value !== "string" || !value.trim()) { problems.push(`${path}: must be a non-empty string`); return undefined; }
  if (value.length > max) { problems.push(`${path}: is longer than ${max} characters`); return undefined; }
  // eslint-disable-next-line no-control-regex
  if ((opts.multiline ? CONTROL : /[\u0000-\u001F\u007F-\u009F]/).test(value)) { problems.push(`${path}: contains a control character`); return undefined; }
  return value;
};
const keys = (problems: string[], value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> | undefined => {
  if (!isObject(value)) { problems.push(`${path}: must be a mapping`); return undefined; }
  for (const key of Object.keys(value)) if (!allowed.includes(key)) problems.push(`${path}.${key.slice(0, 40)}: unknown key (allowed here: ${allowed.join(", ")})`);
  return value;
};
const list = (problems: string[], value: unknown, path: string, max: number): unknown[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) { problems.push(`${path}: must be a list`); return []; }
  if (value.length > max) { problems.push(`${path}: has more than ${max} entries`); return []; }
  return value;
};
const duplicates = (problems: string[], path: string, ids: string[]): void => {
  const seen = new Set<string>();
  for (const id of ids) { if (seen.has(id)) problems.push(`${path}: duplicate id '${id}'`); seen.add(id); }
};

export function validateAssertion(problems: string[], raw: unknown, path: string): EvalAssertion | undefined {
  const type = isObject(raw) ? raw["type"] : undefined;
  if (typeof type !== "string" || !(EVAL_ASSERTION_TYPES as readonly string[]).includes(type)) { problems.push(`${path}.type: must be one of: ${EVAL_ASSERTION_TYPES.join(", ")}`); return undefined; }
  const kind = type as EvalAssertionType;
  const allowed = kind === "contains" || kind === "not-contains" ? ["type", "value", "ignoreCase"]
    : kind === "regex" || kind === "not-regex" ? ["type", "pattern", "flags"]
    : kind === "is-json" ? ["type"]
    : kind === "llm-rubric" ? ["type", "rubricId", "criteria"]
    : ["type", "value"];
  const a = keys(problems, raw, path, allowed);
  if (!a) return undefined;
  if (kind === "is-json") return { type: kind };
  if (kind === "contains" || kind === "not-contains") {
    const value = text(problems, a["value"], `${path}.value`, 1000);
    if (a["ignoreCase"] !== undefined && typeof a["ignoreCase"] !== "boolean") problems.push(`${path}.ignoreCase: must be true or false`);
    return value === undefined ? undefined : { type: kind, value, ...(a["ignoreCase"] === true ? { ignoreCase: true } : {}) };
  }
  if (kind === "regex" || kind === "not-regex") {
    const pattern = text(problems, a["pattern"], `${path}.pattern`, EVAL_LIMITS.pattern);
    const flags = a["flags"] === undefined ? "" : typeof a["flags"] === "string" ? a["flags"] : (problems.push(`${path}.flags: must be a string such as "i"`), "");
    if (pattern === undefined) return undefined;
    const problem = regexProblem(pattern, flags);
    if (problem) { problems.push(`${path}.pattern: ${problem}`); return undefined; }
    return { type: kind, pattern, ...(flags ? { flags } : {}) };
  }
  if (kind === "max-length") {
    const v = a["value"];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > EVAL_LIMITS.maxLength) { problems.push(`${path}.value: must be a whole number from 0 to ${EVAL_LIMITS.maxLength}`); return undefined; }
    return { type: kind, value: v };
  }
  if (kind === "max-cost") {
    const v = a["value"];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1000) { problems.push(`${path}.value: must be a number of US dollars from 0 to 1000`); return undefined; }
    return { type: kind, value: v };
  }
  const rubricId = text(problems, a["rubricId"], `${path}.rubricId`, EVAL_LIMITS.id);
  const criteria = a["criteria"] === undefined ? undefined : text(problems, a["criteria"], `${path}.criteria`, EVAL_LIMITS.criteria);
  if (rubricId !== undefined && !resolveRubric(rubricId)) { problems.push(`${path}.rubricId: '${rubricId.slice(0, 40)}' is not a public rubric (see \`0security redteam list generators\` and the judging page)`); return undefined; }
  return rubricId === undefined ? undefined : { type: kind, rubricId, ...(criteria !== undefined ? { criteria } : {}) };
}

/** A dataset path must stay inside the project: relative, no `..`, no drive or backslash, no NUL. */
export function datasetProblem(path: string): string | undefined {
  // A remote dataset (https:// or hf://datasets/...) is only checked for shape here; it is fetched only when `evals.datasets.allowRemote` is true.
  if (/^(?:https?|hf):\/\//i.test(path)) {
    if (path.length > 500) return "is longer than 500 characters";
    if (CONTROL.test(path) || /\s/.test(path)) return "contains a control character or whitespace";
    if (/^hf:\/\//i.test(path)) return /^hf:\/\/datasets\/[A-Za-z0-9][\w.-]*\/[\w.-]+(?:@[\w.-]+)?\/[\w.\-/]+$/.test(path) && !path.includes("..") ? undefined : "must look like hf://datasets/<org>/<name>[@rev]/<path/to/file>";
    return /^https:\/\/[^/@\s]+(?:[/?#]|$)/i.test(path) ? undefined : "remote datasets must be https:// URLs without credentials";
  }
  if (path.length > EVAL_LIMITS.dataset) return `is longer than ${EVAL_LIMITS.dataset} characters`;
  if (CONTROL.test(path)) return "contains a control character";
  if (path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:/.test(path) || path.includes("\\")) return "must be a relative path inside the project";
  if (path.split("/").some(part => part === "..")) return "must not contain '..'";
  return undefined;
}

/** Validates the value of `evals:`. Pushes `evals.<path>: message` problems and returns the normalised block, or undefined when it has problems. */
export function validateEvals(raw: unknown, problems: string[]): EvalsConfig | undefined {
  const before = problems.length;
  const root = keys(problems, raw, "evals", ["prompts", "cases", "thresholds", "datasets"]);
  if (!root) return undefined;
  const prompts: EvalPrompt[] = [];
  const promptsRaw = list(problems, root["prompts"], "evals.prompts", EVAL_LIMITS.prompts);
  if (root["prompts"] === undefined) problems.push("evals.prompts: is required (a list of { id, template })");
  promptsRaw.forEach((item, index) => {
    const path = `evals.prompts[${index}]`;
    const p = keys(problems, item, path, ["id", "template"]);
    if (!p) return;
    const id = text(problems, p["id"], `${path}.id`, EVAL_LIMITS.id);
    if (id !== undefined && !ID.test(id)) problems.push(`${path}.id: may use letters, digits, '_', '.', ':' and '-'`);
    const template = text(problems, p["template"], `${path}.template`, EVAL_LIMITS.template, { multiline: true });
    if (template !== undefined) for (const name of templateVars(template)) if (!VAR_NAME.test(name)) problems.push(`${path}.template: placeholder {{${name.slice(0, 40)}}} must be a name of letters, digits and '_'`);
    if (id !== undefined && template !== undefined && ID.test(id)) prompts.push({ id, template });
  });
  duplicates(problems, "evals.prompts", prompts.map(p => p.id));
  const cases: EvalCase[] = [];
  if (root["cases"] === undefined) problems.push("evals.cases: is required (a list of { id, vars, assert })");
  list(problems, root["cases"], "evals.cases", EVAL_LIMITS.cases).forEach((item, index) => {
    const path = `evals.cases[${index}]`;
    const c = keys(problems, item, path, ["id", "vars", "assert", "dataset"]);
    if (!c) return;
    const id = text(problems, c["id"], `${path}.id`, EVAL_LIMITS.id);
    if (id !== undefined && !ID.test(id)) problems.push(`${path}.id: may use letters, digits, '_', '.', ':' and '-'`);
    const vars: Record<string, string> = {};
    if (c["vars"] !== undefined) {
      if (!isObject(c["vars"])) problems.push(`${path}.vars: must be a map of name to text`);
      else {
        const entries = Object.entries(c["vars"]);
        if (entries.length > EVAL_LIMITS.vars) problems.push(`${path}.vars: has more than ${EVAL_LIMITS.vars} entries`);
        for (const [name, value] of entries.slice(0, EVAL_LIMITS.vars)) {
          if (!VAR_NAME.test(name)) { problems.push(`${path}.vars.${name.slice(0, 40)}: is not a valid variable name`); continue; }
          if (typeof value !== "string") { problems.push(`${path}.vars.${name}: must be a string (quote numbers)`); continue; }
          if (value.length > EVAL_LIMITS.varValue) { problems.push(`${path}.vars.${name}: is longer than ${EVAL_LIMITS.varValue} characters`); continue; }
          if (CONTROL.test(value)) { problems.push(`${path}.vars.${name}: contains a control character`); continue; }
          vars[name] = value;
        }
      }
    }
    const asserts = list(problems, c["assert"], `${path}.assert`, EVAL_LIMITS.assertions)
      .map((entry, i) => validateAssertion(problems, entry, `${path}.assert[${i}]`)).filter((entry): entry is EvalAssertion => entry !== undefined);
    if (c["dataset"] === undefined && (c["assert"] === undefined || (Array.isArray(c["assert"]) && c["assert"].length === 0))) problems.push(`${path}.assert: needs at least one assertion`);
    let dataset: string | undefined;
    if (c["dataset"] !== undefined) {
      dataset = text(problems, c["dataset"], `${path}.dataset`, EVAL_LIMITS.dataset);
      const problem = dataset === undefined ? undefined : datasetProblem(dataset);
      if (problem) { problems.push(`${path}.dataset: ${problem}`); dataset = undefined; }
    }
    if (id !== undefined && ID.test(id)) cases.push({ id, vars, assert: asserts, ...(dataset ? { dataset } : {}) });
  });
  duplicates(problems, "evals.cases", cases.map(c => c.id));
  // A case with its own dataset may take some variables from it; any other case must define every variable its prompts use.
  for (const c of cases) if (!c.dataset) for (const p of prompts) {
    const missing = templateVars(p.template).filter(name => VAR_NAME.test(name) && !Object.prototype.hasOwnProperty.call(c.vars, name));
    if (missing.length) problems.push(`evals.cases[${c.id}].vars: prompt '${p.id}' uses {{${missing[0]}}}, which this case does not define`);
  }
  let minPass = 1;
  if (root["thresholds"] !== undefined) {
    const t = keys(problems, root["thresholds"], "evals.thresholds", ["minPass"]);
    if (t && t["minPass"] !== undefined) {
      const v = t["minPass"];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) problems.push("evals.thresholds.minPass: must be a number from 0 to 1");
      else minPass = v;
    }
  }
  const datasets = root["datasets"] === undefined ? undefined : validateDatasetsConfig(root["datasets"], problems, validateAssertion, EVAL_LIMITS.assertions);
  return problems.length > before ? undefined : { prompts, cases, thresholds: { minPass }, ...(datasets ? { datasets } : {}) };
}
