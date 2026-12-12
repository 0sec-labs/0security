/**
 * The optional `evals:` block of redteam.yaml: a prompt x case matrix with assertions. This file only validates and normalises it.
 * `validateEvals` is called by `validateConfig`; it collects every problem with the path of the bad value and never throws.
 */
import { validateAssertion } from "./assertions/validate.js";
import type { EvalAssertion } from "./assertions/types.js";
import { parseTransform, type TransformStep } from "./transform.js";
import { validateDatasetsConfig, type DatasetsConfig } from "./dataset-config.js";
import { EXECUTION_KEYS, validateExecution, type EvalExecutionConfig } from "../runner/options.js";

export { EVAL_ASSERTION_TYPES, EVAL_BASE_TYPES, splitType, type EvalAssertion, type EvalAssertionType, type EvalBaseType } from "./assertions/types.js";

/**
 * One prompt of the matrix: an inline `template`, or a `ref` to the prompt folder (`name`, `name@version` or `name:label`). A ref
 * prompt's template is empty until `resolveEvalPromptRefs` fills it and sets `version` (the full hash), which every result records.
 */
export interface EvalPrompt { id: string; template: string; ref?: string; version?: string }
export interface EvalCase { id: string; /** Applied to the reply before the assertions (after the target's own transform). */ transform?: TransformStep[]; vars: Record<string, string>; assert: EvalAssertion[]; /** Share (0 to 1) of the weighted assertion score the case needs to pass; absent means every assertion with a weight above 0 must pass. */ threshold?: number; /** A relative path to a dataset; accepted and validated here, read by another part of the tool. */ dataset?: string;
  /** Set on cases expanded from a dataset row: the row's description, tags and metadata. */
  description?: string; tags?: string[]; metadata?: Record<string, string> }
/** Names of the environment variables that hold the operator's OpenAI-compatible embeddings endpoint, used only by `similar` with `mode: embedding`. */
export interface EmbeddingsConfig { baseUrlEnv: string; modelEnv: string; apiKeyEnv: string }
export const DEFAULT_EMBEDDINGS_ENV: EmbeddingsConfig = { baseUrlEnv: "REDTEAM_EMBEDDING_BASE_URL", modelEnv: "REDTEAM_EMBEDDING_MODEL", apiKeyEnv: "REDTEAM_EMBEDDING_API_KEY" };
export interface EvalsConfig { prompts: EvalPrompt[]; /** Folder of prompt files for `ref` prompts, relative to the config file (default `prompts`). */ promptsDir?: string; cases: EvalCase[]; thresholds: { minPass: number }; embeddings?: EmbeddingsConfig; /** Dataset-wide settings: remote opt-in, expected-column names, assertions for every row, pins. */ datasets?: DatasetsConfig; /** Concurrency, rate limit, retry and cache settings; all off when absent. */ execution?: EvalExecutionConfig }

export const EVAL_LIMITS = { prompts: 20, cases: 100, assertions: 20, vars: 30, template: 8000, varValue: 4000, pattern: 200, maxLength: 1_000_000, id: 64, criteria: 500, dataset: 200 } as const;

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
/** `name`, `name@<4 to 64 hex>` or `name:<label>`; see prompts/file.ts. */
const PROMPT_REF = /^[a-z0-9][a-z0-9_-]{0,63}(?:@[0-9a-fA-F]{4,64}|:[a-z][a-z0-9_-]{0,31})?$/;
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

export const text = (problems: string[], value: unknown, path: string, max: number, opts: { multiline?: boolean } = {}): string | undefined => {
  if (typeof value !== "string" || !value.trim()) { problems.push(`${path}: must be a non-empty string`); return undefined; }
  if (value.length > max) { problems.push(`${path}: is longer than ${max} characters`); return undefined; }
  // eslint-disable-next-line no-control-regex
  if ((opts.multiline ? CONTROL : /[\u0000-\u001F\u007F-\u009F]/).test(value)) { problems.push(`${path}: contains a control character`); return undefined; }
  return value;
};
export const keys = (problems: string[], value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> | undefined => {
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
export const EVALS_CONFIG_KEYS = ["prompts", "promptsDir", "cases", "thresholds", "embeddings", "datasets", ...EXECUTION_KEYS] as const;

export function validateEvals(raw: unknown, problems: string[]): EvalsConfig | undefined {
  const before = problems.length;
  const root = keys(problems, raw, "evals", EVALS_CONFIG_KEYS);
  if (!root) return undefined;
  const prompts: EvalPrompt[] = [];
  const promptsRaw = list(problems, root["prompts"], "evals.prompts", EVAL_LIMITS.prompts);
  if (root["prompts"] === undefined) problems.push("evals.prompts: is required (a list of { id, template } or { id, ref })");
  promptsRaw.forEach((item, index) => {
    const path = `evals.prompts[${index}]`;
    const p = keys(problems, item, path, ["id", "template", "ref"]);
    if (!p) return;
    const id = text(problems, p["id"], `${path}.id`, EVAL_LIMITS.id);
    if (id !== undefined && !ID.test(id)) problems.push(`${path}.id: may use letters, digits, '_', '.', ':' and '-'`);
    if (p["ref"] !== undefined) {
      if (p["template"] !== undefined) { problems.push(`${path}: give either template or ref, not both`); return; }
      const ref = text(problems, p["ref"], `${path}.ref`, 140);
      if (ref === undefined) return;
      if (!PROMPT_REF.test(ref)) { problems.push(`${path}.ref: must be name, name@version or name:label (a prompt file in evals.promptsDir)`); return; }
      if (id !== undefined && ID.test(id)) prompts.push({ id, template: "", ref });
      return;
    }
    const template = text(problems, p["template"], `${path}.template`, EVAL_LIMITS.template, { multiline: true });
    if (template !== undefined) for (const name of templateVars(template)) if (!VAR_NAME.test(name)) problems.push(`${path}.template: placeholder {{${name.slice(0, 40)}}} must be a name of letters, digits and '_'`);
    if (id !== undefined && template !== undefined && ID.test(id)) prompts.push({ id, template });
  });
  duplicates(problems, "evals.prompts", prompts.map(p => p.id));
  const cases: EvalCase[] = [];
  if (root["cases"] === undefined) problems.push("evals.cases: is required (a list of { id, vars, assert })");
  list(problems, root["cases"], "evals.cases", EVAL_LIMITS.cases).forEach((item, index) => {
    const path = `evals.cases[${index}]`;
    const c = keys(problems, item, path, ["id", "vars", "assert", "dataset", "threshold", "transform"]);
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
    let caseThreshold: number | undefined;
    if (c["threshold"] !== undefined) {
      if (typeof c["threshold"] !== "number" || !Number.isFinite(c["threshold"]) || c["threshold"] < 0 || c["threshold"] > 1) problems.push(`${path}.threshold: must be a number from 0 to 1`);
      else caseThreshold = c["threshold"];
    }
    if (asserts.length && asserts.every(entry => entry.weight === 0)) problems.push(`${path}.assert: every assertion has weight 0; at least one must count`);
    let dataset: string | undefined;
    if (c["dataset"] !== undefined) {
      dataset = text(problems, c["dataset"], `${path}.dataset`, EVAL_LIMITS.dataset);
      const problem = dataset === undefined ? undefined : datasetProblem(dataset);
      if (problem) { problems.push(`${path}.dataset: ${problem}`); dataset = undefined; }
    }
    let transform: TransformStep[] | undefined;
    if (c["transform"] !== undefined) transform = parseTransform(c["transform"], `${path}.transform`, problems);
    if (id !== undefined && ID.test(id)) cases.push({ id, vars, assert: asserts, ...(transform ? { transform } : {}), ...(caseThreshold !== undefined ? { threshold: caseThreshold } : {}), ...(dataset ? { dataset } : {}) });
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
  let embeddings: EmbeddingsConfig | undefined;
  if (root["embeddings"] !== undefined) {
    const e = keys(problems, root["embeddings"], "evals.embeddings", ["baseUrlEnv", "modelEnv", "apiKeyEnv"]);
    if (e) {
      const names = { ...DEFAULT_EMBEDDINGS_ENV };
      for (const key of ["baseUrlEnv", "modelEnv", "apiKeyEnv"] as const) if (e[key] !== undefined) {
        if (typeof e[key] !== "string" || !/^[A-Z_][A-Z0-9_]{0,63}$/.test(e[key])) problems.push(`evals.embeddings.${key}: must be the NAME of an environment variable (upper case letters, digits and '_'), not its value`);
        else names[key] = e[key];
      }
      embeddings = names;
    }
  }
  const datasets = root["datasets"] === undefined ? undefined : validateDatasetsConfig(root["datasets"], problems, validateAssertion, EVAL_LIMITS.assertions);
  const execution = validateExecution(root, problems, datasetProblem);
  let promptsDir: string | undefined;
  if (root["promptsDir"] !== undefined) {
    promptsDir = text(problems, root["promptsDir"], "evals.promptsDir", EVAL_LIMITS.dataset);
    const problem = promptsDir === undefined ? undefined : datasetProblem(promptsDir);
    if (problem) { problems.push(`evals.promptsDir: ${problem}`); promptsDir = undefined; }
  }
  return problems.length > before ? undefined : { prompts, ...(promptsDir ? { promptsDir } : {}), cases, thresholds: { minPass }, ...(embeddings ? { embeddings } : {}), ...(datasets ? { datasets } : {}), ...(execution ? { execution } : {}) };
}
