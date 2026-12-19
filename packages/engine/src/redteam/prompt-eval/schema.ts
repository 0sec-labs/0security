/**
 * The optional `evals:` block of redteam.yaml: a prompt x case matrix with assertions. This file only validates and normalises it.
 * `validateEvals` is called by `validateConfig`; it collects every problem with the path of the bad value and never throws.
 */
import { validateAssertion } from "./assertions/validate.js";
import type { EvalAssertion } from "./assertions/types.js";
import { validateGraderProvider, type GraderProvider } from "./assertions/grader.js";
import { parseTransform, type TransformStep } from "./transform.js";
import { validateDatasetsConfig, type DatasetsConfig } from "./dataset-config.js";
import { metricNames, validateDerivedMetrics, type DerivedMetric } from "./metrics.js";
import { EXECUTION_KEYS, REPEAT_MAX, validateExecution, type EvalExecutionConfig } from "../runner/options.js";
import { parseToolSpecs, type ToolSpec } from "../runner/tool-calls.js";
import { isPromptSource, parsePromptSource, validatePromptSourcesConfig, type PromptSourceRecord, type PromptSourcesConfig } from "./prompt-sources.js";
import { expandTemplates, readAssertionTemplates, type AssertionTemplates } from "./templates.js";
import { readScriptSpec, SCRIPT_SPEC_KEYS, type ScriptSpec } from "../script-worker/spec.js";
import { derivedOrder } from "./derived-vars.js";
import { renderTemplateText, templateNames, templateProblem, type RenderResult } from "./template.js";
import { looksLikeMedia, mediaUriProblem } from "./media.js";
import { combinationCount, expandVars, readVarValue, VAR_LIMITS, VAR_PATH, varRoot, type VarSpec } from "./vars.js";
import { flattenMessages, readMessages, type EvalMessage } from "./messages.js";
import { resolveRemoteSource } from "./dataset-remote-source.js";

export { EVAL_ASSERTION_TYPES, EVAL_BASE_TYPES, splitType, type EvalAssertion, type EvalAssertionType, type EvalBaseType } from "./assertions/types.js";

/**
 * A prompt is a written `template`, a `source:` in a prompt registry (prompt-sources.ts), or (`script`) your own function that builds the
 * text for each case; then `template` is "". A sourced prompt has an empty template until resolvePromptSources fills it in and sets
 * `resolved`; runEvals refuses an unresolved one. A chat-format prompt (`template:` written as a list of messages) keeps the messages in
 * `messages` and their flattened form in `template`. A `ref` to the prompt folder (`name`, `name@version` or `name:label`) also has an empty
 * template until `resolveEvalPromptRefs` fills it and sets `version` (the full hash), which every result records.
 */
export interface EvalPrompt { id: string; template: string; script?: ScriptSpec; messages?: EvalMessage[]; ref?: string; version?: string;
  source?: { uri: string; /** Variable names the registry should leave as {{name}} (Helicone and Portkey render server-side). */ vars?: string[]; /** Pinned sha256 of the resolved template. */ sha256?: string };
  resolved?: PromptSourceRecord;
  /** Runs this prompt only against these target names (every target when absent). */
  targets?: string[] }
/** `cases: - script: gen.py`: your own function that returns a list of cases; it runs, under the script opt-in, before the matrix starts. */
export interface EvalCaseGenerator { script: ScriptSpec; /** Passed to the function as its one argument; the function takes none when absent. */ config?: Record<string, unknown> }
/** Default function names: `create_prompt(context)` for a prompt script, `create_cases([config])` for a case generator. */
export const PROMPT_SCRIPT_FUNCTION = "create_prompt";
export const CASE_GENERATOR_FUNCTION = "create_cases";
/** One follow-up user message of a multi-turn case: a template ({{name}} from the case's vars and earlier stored replies), and optionally a name to store the reply under for later turns. */
export interface EvalTurn { content: string; storeOutputAs?: string }
export interface EvalCase { id: string; /** Applied to the reply before the assertions (after the target's own transform). */ transform?: TransformStep[];
  derivedVars?: Record<string, string>;
  /** Declarative steps applied to named variables before the prompt is rendered (`evals.defaultTest.transformVars`, then the case's, by name). */
  transformVars?: Record<string, TransformStep[]>; vars: Record<string, string>; assert: EvalAssertion[]; /** Share (0 to 1) of the weighted assertion score the case needs to pass; absent means every assertion with a weight above 0 must pass. */ threshold?: number; /** A relative path to a dataset; accepted and validated here, read by another part of the tool. */ dataset?: string;
  /** The judge endpoint for this case's model-graded checks (names of environment variables); a check's own `provider:` still wins. */
  provider?: GraderProvider;
  /** Follow-up user messages sent after the rendered prompt in one conversation with the target; the assertions grade the last reply. */
  turns?: EvalTurn[];
  /** Stores this case's reply (after transforms) under this name, so later cases can use {{name}} against the same target and prompt. */
  storeOutputAs?: string;
  /** Tools the model may call for this case (sent with the prompt by chat and anthropic targets, in place of the target's own `tools:`); `is-valid-function-call` checks calls against them. */
  tools?: ToolSpec[];
  /** Set on cases expanded from a dataset row: the row's description and tags. */
  description?: string; tags?: string[];
  /** Free-form labels: `evals.defaultTest.metadata`, then the case's own, then a dataset row's on top. */
  metadata?: Record<string, string>;
  /** Runs this case only against these target names (every target when absent). */
  targets?: string[];
  /** Runs this case only with these prompt ids (every prompt when absent). */
  prompts?: string[];
  /** Grader model and prompt prefix or suffix, merged from `evals.defaultTest.options` and the case's own. */
  options?: EvalCaseOptions }
/** Per-case options. `grader` names the model that grades this case's model-graded assertions, on the configured judge endpoint. */
export interface EvalCaseOptions { repeat?: number; grader?: string; promptPrefix?: string; promptSuffix?: string }
/** `evals.defaultTest`: merged into every case when the config is read (see mergeDefaultTest), so it is not kept in the normalised block. */
export interface EvalDefaultTest { /** A list value expands every case that inherits it. */ vars: VarSpec; assert: EvalAssertion[]; options: EvalCaseOptions; metadata: Record<string, string>; transformVars?: Record<string, TransformStep[]>; derivedVars?: Record<string, string> }
/** Names of the environment variables that hold the operator's OpenAI-compatible embeddings endpoint, used only by `similar` with `mode: embedding`. */
export interface EmbeddingsConfig { baseUrlEnv: string; modelEnv: string; apiKeyEnv: string }
export const DEFAULT_EMBEDDINGS_ENV: EmbeddingsConfig = { baseUrlEnv: "REDTEAM_EMBEDDING_BASE_URL", modelEnv: "REDTEAM_EMBEDDING_MODEL", apiKeyEnv: "REDTEAM_EMBEDDING_API_KEY" };
export const GATEWAY_FIELDS = ["deployment", "requestId", "fallbacks", "costUsd"] as const;
export interface EvalsConfig { gatewayMetadata?: (typeof GATEWAY_FIELDS)[number][]; prompts: EvalPrompt[]; /** Folder of prompt files for `ref` prompts, relative to the config file (default `prompts`). */ promptsDir?: string; cases: EvalCase[]; thresholds: { minPass: number }; embeddings?: EmbeddingsConfig; /** Dataset-wide settings: remote opt-in, expected-column names, assertions for every row, pins. */ datasets?: DatasetsConfig; /** Concurrency, rate limit, retry and cache settings; all off when absent. */ execution?: EvalExecutionConfig;
  /** Opt-in prompt registry sources (langfuse://, helicone://, portkey://); off when absent. */ promptSources?: PromptSourcesConfig;
  /** Numbers computed from the named metrics (`metric:` on assertions) with a safe arithmetic formula. */ derivedMetrics?: DerivedMetric[];
  /** `evals.assertionTemplates`, kept so dataset rows can use `$template` too; config assertions are already expanded. */ assertionTemplates?: AssertionTemplates;
  /** Script case generators, run by the CLI after the opt-in (see script-generators.ts); their cases are validated like written ones. */ caseGenerators?: EvalCaseGenerator[];
  /** `evals.defaultTest`, kept only when there are case generators, so generated cases get the same defaults. */ generatorDefaults?: EvalDefaultTest;
  /** Warnings from reading the block, such as list variables or scenarios cut at a cap; the run reports them. */ notes?: string[] }

export const EVAL_LIMITS = { prompts: 20, cases: 100, expandedCases: 500, scenarios: 20, scenarioConfigs: 50, generatorConfig: 20_000, assertions: 20, vars: 30, template: 8000, varValue: 20_000, pattern: 200, maxLength: 1_000_000, id: 64, criteria: 500, dataset: 200, metadata: 30, metadataValue: 500, grader: 128, turns: 10 } as const;

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
/** `name`, `name@<4 to 64 hex>` or `name:<label>`; see prompts/file.ts. */
const PROMPT_REF = /^[a-z0-9][a-z0-9_-]{0,63}(?:@[0-9a-fA-F]{4,64}|:[a-z][a-z0-9_-]{0,31})?$/;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// A model name as an OpenAI-compatible endpoint takes it: no spaces, no control characters.
const GRADER = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,127}$/;
export const CASE_KEYS = ["id", "vars", "assert", "dataset", "threshold", "transform", "transformVars", "derivedVars", "targets", "prompts", "options", "metadata", "provider", "turns", "storeOutputAs", "tools"] as const;
/** The keys `evals:` takes, and the keys of one prompt; the JSON Schema lists exactly these. */
export const EVALS_KEYS = ["gatewayMetadata", "prompts", "promptsDir", "cases", "scenarios", "defaultTest", "thresholds", "embeddings", "datasets", "derivedMetrics", "assertionTemplates", "promptSources", ...EXECUTION_KEYS] as const;
export const PROMPT_KEYS = ["id", "template", "script", "ref", "targets", "source", "vars", "sha256"] as const;
const SCENARIO_CONFIG_KEYS = ["id", "vars", "assert", "options", "metadata", "transformVars", "derivedVars"] as const;
// Newline and tab are fine in a template; every other control character is not.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Names a template reads ({{name}}, and the names tested by if and looped over by for), in order of first use. */
export function templateVars(template: string): string[] {
  return templateNames(template);
}

/** The variables a case must define for a template: `user` for {{user.name}}; not names that are only tested, looped over or defaulted. */
export function templateVarRoots(template: string): string[] {
  return [...new Set(templateNames(template, true).map(varRoot))];
}

/**
 * Renders a template (see template.ts): {{name}} placeholders filled in one pass, so a value that holds {{x}} stays text, plus if,
 * for and a few built-in filters. {{name.key}} reads into a variable that holds JSON (a mapping from the config, a JSON file or a
 * dataset cell). Returns the names with no value, and `error` when the template cannot be rendered.
 */
export function renderTemplate(template: string, vars: Readonly<Record<string, string>>): RenderResult {
  return renderTemplateText(template, vars);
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
  // A remote dataset (https://, hf://datasets/... or sharepoint://...) is only checked for shape here; it is fetched only when `evals.datasets.allowRemote` is true.
  if (/^(?:https?|hf|sharepoint):\/\//i.test(path)) {
    if (path.length > 500) return "is longer than 500 characters";
    if (CONTROL.test(path) || /\s/.test(path)) return "contains a control character or whitespace";
    if (/^sharepoint:\/\//i.test(path)) return /^sharepoint:\/\/[A-Za-z0-9.-]+\/[^?#]+$/i.test(path) && !path.split("/").includes("..") ? undefined : "must look like sharepoint://<tenant>.sharepoint.com/sites/<site>/<library>/<path/to/file>";
    if (/^hf:\/\//i.test(path)) {
      // One file (hf://datasets/<org>/<name>[@rev]/<file>) or the rows of a split (hf://datasets/<org>/<name>?split=&config=).
      try { resolveRemoteSource(path); return undefined; } catch (error) { return error instanceof Error ? error.message.replace(/^dataset: /, "") : "is not a valid hf:// source"; }
    }
    if (!/^https:\/\/[^/@\s]+(?:[/?#]|$)/i.test(path)) return "remote datasets must be https:// URLs without credentials";
    try { resolveRemoteSource(path); return undefined; } catch (error) { return error instanceof Error ? error.message.replace(/^dataset: /, "") : "is not a valid URL"; }
  }
  if (path.length > EVAL_LIMITS.dataset) return `is longer than ${EVAL_LIMITS.dataset} characters`;
  if (CONTROL.test(path)) return "contains a control character";
  if (path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:/.test(path) || path.includes("\\")) return "must be a relative path inside the project";
  if (path.split("/").some(part => part === "..")) return "must not contain '..'";
  return undefined;
}

/** True when a case stores its reply for later cases: such a run goes one cell at a time, in matrix order. */
export const usesOutputChaining = (evals: Pick<EvalsConfig, "cases">): boolean => evals.cases.some(c => c.storeOutputAs !== undefined);

/** Validates `turns:` of one case: 1 to 10 entries, each a template text or `{ content, storeOutputAs }`. */
function validateTurns(problems: string[], raw: unknown, path: string, vars: Readonly<Record<string, unknown>>): EvalTurn[] | undefined {
  if (!Array.isArray(raw) || !raw.length) { problems.push(`${path}: must be a list of 1 to ${EVAL_LIMITS.turns} follow-up messages`); return undefined; }
  if (raw.length > EVAL_LIMITS.turns) { problems.push(`${path}: has more than ${EVAL_LIMITS.turns} entries`); return undefined; }
  const before = problems.length;
  const turns: EvalTurn[] = []; const names = new Set<string>();
  raw.forEach((entry, i) => {
    const at = `${path}[${i}]`;
    const t = typeof entry === "string" ? { content: entry } : keys(problems, entry, at, ["content", "storeOutputAs"]);
    if (!t) return;
    const content = text(problems, t["content"], typeof entry === "string" ? at : `${at}.content`, EVAL_LIMITS.template, { multiline: true });
    if (content !== undefined) for (const name of templateVars(content)) if (!VAR_NAME.test(name)) problems.push(`${at}: placeholder {{${name.slice(0, 40)}}} must be a name of letters, digits and '_'`);
    let storeOutputAs: string | undefined;
    if (t["storeOutputAs"] !== undefined) {
      const name = t["storeOutputAs"];
      if (typeof name !== "string" || !VAR_NAME.test(name)) problems.push(`${at}.storeOutputAs: must be a variable name of letters, digits and '_'`);
      else if (Object.prototype.hasOwnProperty.call(vars, name)) problems.push(`${at}.storeOutputAs: '${name}' is already one of this case's vars`);
      else if (names.has(name)) problems.push(`${at}.storeOutputAs: '${name}' is stored by an earlier turn of this case`);
      else { storeOutputAs = name; names.add(name); }
    }
    if (content !== undefined) turns.push({ content, ...(storeOutputAs ? { storeOutputAs } : {}) });
  });
  return problems.length > before ? undefined : turns;
}

/** Validates `source`, `vars` and `sha256` of a prompt that names a registry source. Fetching happens later, and only when opted in. */
function sourcedPrompt(problems: string[], p: Record<string, unknown>, path: string): EvalPrompt["source"] | undefined {
  const before = problems.length;
  if (p["template"] !== undefined) problems.push(`${path}: give either template or source, not both`);
  const uri = text(problems, p["source"], `${path}.source`, 300);
  if (uri !== undefined) {
    const parsed = isPromptSource(uri) ? parsePromptSource(uri) : "must start with langfuse://, helicone:// or portkey://";
    if (typeof parsed === "string") problems.push(`${path}.source: ${parsed}`);
  }
  let vars: string[] | undefined;
  if (p["vars"] !== undefined) {
    const v = p["vars"];
    if (!Array.isArray(v) || v.length > EVAL_LIMITS.vars || v.some(name => typeof name !== "string" || !VAR_NAME.test(name))) problems.push(`${path}.vars: must be a list of up to ${EVAL_LIMITS.vars} variable names (letters, digits and '_')`);
    else vars = [...new Set(v as string[])];
  }
  let sha256: string | undefined;
  if (p["sha256"] !== undefined) {
    if (typeof p["sha256"] !== "string" || !/^[0-9a-fA-F]{64}$/.test(p["sha256"])) problems.push(`${path}.sha256: must be 64 hex characters`);
    else sha256 = p["sha256"].toLowerCase();
  }
  return problems.length > before || uri === undefined ? undefined : { uri, ...(vars ? { vars } : {}), ...(sha256 ? { sha256 } : {}) };
}

/** Reads a `vars` map: each value is text (numbers and true/false become text), a list to expand, or a mapping kept as JSON (see vars.ts). */
function readVars(problems: string[], raw: unknown, path: string): VarSpec {
  const vars: VarSpec = {};
  if (raw === undefined) return vars;
  if (!isObject(raw)) { problems.push(`${path}: must be a map of name to text`); return vars; }
  const entries = Object.entries(raw);
  if (entries.length > EVAL_LIMITS.vars) problems.push(`${path}: has more than ${EVAL_LIMITS.vars} entries`);
  for (const [name, value] of entries.slice(0, EVAL_LIMITS.vars)) {
    if (!VAR_NAME.test(name)) { problems.push(`${path}.${name.slice(0, 40)}: is not a valid variable name`); continue; }
    const read = readVarValue(value);
    if ("problem" in read) { problems.push(`${path}.${name}: ${read.problem}`); continue; }
    const texts = Array.isArray(read.value) ? read.value : [read.value];
    // A media value (a data:image/... or data:audio/... URI, often read from a file://) has its own size limit and must match its type.
    const media = texts.map(entry => (looksLikeMedia(entry) ? mediaUriProblem(entry) ?? "" : undefined)).find(problem => problem);
    const bad = media ? media : texts.find(entry => !looksLikeMedia(entry) && entry.length > EVAL_LIMITS.varValue) !== undefined ? `is longer than ${EVAL_LIMITS.varValue} characters` : texts.some(entry => CONTROL.test(entry)) ? "contains a control character" : undefined;
    if (bad) { problems.push(`${path}.${name}: ${bad}`); continue; }
    vars[name] = read.value;
  }
  return vars;
}

/** Reads a `metadata` map of name to text (numbers and booleans are kept as text). */
function readMetadata(problems: string[], raw: unknown, path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw === undefined) return out;
  if (!isObject(raw)) { problems.push(`${path}: must be a map of name to text`); return out; }
  const entries = Object.entries(raw);
  if (entries.length > EVAL_LIMITS.metadata) { problems.push(`${path}: has more than ${EVAL_LIMITS.metadata} entries`); return out; }
  for (const [name, value] of entries) {
    if (!VAR_NAME.test(name)) { problems.push(`${path}.${name.slice(0, 40)}: is not a valid name (letters, digits and '_')`); continue; }
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") { problems.push(`${path}.${name}: must be text, a number or true/false`); continue; }
    const textValue = String(value);
    if (textValue.length > EVAL_LIMITS.metadataValue) { problems.push(`${path}.${name}: is longer than ${EVAL_LIMITS.metadataValue} characters`); continue; }
    if (CONTROL.test(textValue)) { problems.push(`${path}.${name}: contains a control character`); continue; }
    out[name] = textValue;
  }
  return out;
}

/**
 * Reads `transformVars: { name: [steps] }`: the same declarative steps as `transform`, applied to one variable's text before the
 * prompt is rendered. No expression and no code; a step that fails leaves the cell inconclusive.
 */
function readTransformVars(problems: string[], raw: unknown, path: string): Record<string, TransformStep[]> | undefined {
  if (!isObject(raw)) { problems.push(`${path}: must be a map of variable name to a list of steps`); return undefined; }
  const entries = Object.entries(raw);
  if (!entries.length) { problems.push(`${path}: must name at least one variable`); return undefined; }
  if (entries.length > EVAL_LIMITS.vars) { problems.push(`${path}: has more than ${EVAL_LIMITS.vars} entries`); return undefined; }
  const out: Record<string, TransformStep[]> = {};
  for (const [name, steps] of entries) {
    if (!VAR_NAME.test(name)) { problems.push(`${path}.${name.slice(0, 40)}: is not a valid variable name (letters, digits and '_')`); continue; }
    const parsed = parseTransform(steps, `${path}.${name}`, problems);
    if (parsed) out[name] = parsed;
  }
  return out;
}

/** Reads `options: { grader, promptPrefix, promptSuffix }`; a case may also set `disableDefaultAsserts`. */
function readOptions(problems: string[], raw: unknown, path: string, allowDisable: boolean): { options: EvalCaseOptions; disableDefaultAsserts: boolean; disableVarExpansion: boolean } {
  const options: EvalCaseOptions = {};
  const o = keys(problems, raw, path, allowDisable ? ["repeat", "grader", "promptPrefix", "promptSuffix", "disableDefaultAsserts", "disableVarExpansion"] : ["repeat", "grader", "promptPrefix", "promptSuffix"]);
  if (!o) return { options, disableDefaultAsserts: false, disableVarExpansion: false };
  if (o["repeat"] !== undefined) {
    const count = o["repeat"];
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > REPEAT_MAX) problems.push(`${path}.repeat: must be an integer from 1 to ${REPEAT_MAX}`);
    else options.repeat = count;
  }
  if (o["grader"] !== undefined) {
    const grader = text(problems, o["grader"], `${path}.grader`, EVAL_LIMITS.grader);
    if (grader !== undefined && !GRADER.test(grader)) problems.push(`${path}.grader: must be a model name (letters, digits and _ . : / @ + -), served by the judge endpoint`);
    else if (grader !== undefined) options.grader = grader;
  }
  for (const key of ["promptPrefix", "promptSuffix"] as const) if (o[key] !== undefined) {
    // An empty string is allowed: it clears a prefix or suffix set in defaultTest.
    if (o[key] === "") { options[key] = ""; continue; }
    const value = text(problems, o[key], `${path}.${key}`, EVAL_LIMITS.template, { multiline: true });
    if (value !== undefined) options[key] = value;
  }
  const flag = (key: string): boolean => {
    if (o[key] === undefined) return false;
    if (typeof o[key] !== "boolean") { problems.push(`${path}.${key}: must be true or false`); return false; }
    return o[key];
  };
  return { options, disableDefaultAsserts: flag("disableDefaultAsserts"), disableVarExpansion: flag("disableVarExpansion") };
}

/** Reads a `targets:` or `prompts:` selection: a non-empty list of distinct ids. */
function readSelection(problems: string[], raw: unknown, path: string, max: number): string[] | undefined {
  if (!Array.isArray(raw) || !raw.length) { problems.push(`${path}: must be a non-empty list of names`); return undefined; }
  if (raw.length > max) { problems.push(`${path}: has more than ${max} entries`); return undefined; }
  const out: string[] = [];
  raw.forEach((entry, i) => { const name = text(problems, entry, `${path}[${i}]`, EVAL_LIMITS.id); if (name !== undefined && !out.includes(name)) out.push(name); });
  return out.length ? out : undefined;
}

function readDerivedVars(problems: string[], raw: unknown, path: string): Record<string, string> | undefined {
  if (raw === undefined) return;
  if (!isObject(raw) || Object.keys(raw).length > EVAL_LIMITS.vars) {
    problems.push(`${path}: must be a map of at most ${EVAL_LIMITS.vars} templates`);
    return;
  }
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!VAR_NAME.test(name) || ["__proto__", "prototype", "constructor"].includes(name)) {
      problems.push(`${path}.${name.slice(0, 64)}: invalid derived variable name`);
      continue;
    }
    const template = text(problems, value, `${path}.${name}`, EVAL_LIMITS.template, { multiline: true });
    if (template === undefined) continue;
    const error = templateProblem(template);
    if (error) problems.push(`${path}.${name}: ${error}`);
    else result[name] = template;
  }
  return result;
}

/** Reads `evals.defaultTest: { vars, assert, options, metadata }`. */
export function validateDefaultTest(problems: string[], raw: unknown): EvalDefaultTest | undefined {
  const d = keys(problems, raw, "evals.defaultTest", ["vars", "assert", "options", "metadata", "transformVars", "derivedVars"]);
  if (!d) return undefined;
  const vars = readVars(problems, d["vars"], "evals.defaultTest.vars");
  const assert = list(problems, d["assert"], "evals.defaultTest.assert", EVAL_LIMITS.assertions)
    .map((entry, i) => validateAssertion(problems, entry, `evals.defaultTest.assert[${i}]`)).filter((entry): entry is EvalAssertion => entry !== undefined);
  const { options } = d["options"] === undefined ? { options: {} } : readOptions(problems, d["options"], "evals.defaultTest.options", false);
  const metadata = readMetadata(problems, d["metadata"], "evals.defaultTest.metadata");
  const transformVars = d["transformVars"] === undefined ? undefined : readTransformVars(problems, d["transformVars"], "evals.defaultTest.transformVars");
  const derivedVars = readDerivedVars(problems, d["derivedVars"], "evals.defaultTest.derivedVars");
  return { vars, assert, options, metadata, ...(derivedVars ? { derivedVars } : {}), ...(transformVars ? { transformVars } : {}) };
}

/**
 * Merges `evals.defaultTest` into one case. Order, lowest first: defaultTest, then the case (then, for a dataset case, `evals.datasets.assert`
 * and the row, applied later by expandDatasets). Vars, metadata and options merge by key, the case winning; assertions add up, the
 * defaults first, unless the case sets `options.disableDefaultAsserts: true`.
 */
export function mergeDefaultTest(evalCase: EvalCase, defaults: EvalDefaultTest | undefined, disableDefaultAsserts = false): EvalCase {
  if (!defaults) return evalCase;
  // A default list is expanded by readCase; merged into an already-read case it stays one JSON value.
  const vars = { ...expandVars(defaults.vars, 1, true)[0], ...evalCase.vars };
  const assert = disableDefaultAsserts ? evalCase.assert : [...defaults.assert, ...evalCase.assert];
  const metadata = { ...defaults.metadata, ...(evalCase.metadata ?? {}) };
  const options = { ...defaults.options, ...(evalCase.options ?? {}) };
  const transformVars = { ...(defaults.transformVars ?? {}), ...(evalCase.transformVars ?? {}) };
  const derivedVars = { ...defaults.derivedVars, ...evalCase.derivedVars };
  return { ...evalCase, vars, assert, ...(Object.keys(derivedVars).length ? { derivedVars } : {}), ...(Object.keys(metadata).length ? { metadata } : {}), ...(Object.keys(options).length ? { options } : {}), ...(Object.keys(transformVars).length ? { transformVars } : {}) };
}

/**
 * Reads one case (assertion templates already expanded) and merges `defaultTest` into it. A list variable (its own or a default one)
 * makes one case per combination, numbered `<id>.1`, `<id>.2`, ...; past VAR_LIMITS.combinations the first ones are kept and a note
 * goes to `notes`. Empty when the case is unusable.
 */
export function readCase(problems: string[], raw: unknown, path: string, defaultTest: EvalDefaultTest | undefined, notes: string[] = []): EvalCase[] {
  const c = keys(problems, raw, path, CASE_KEYS);
  if (!c) return [];
  const id = text(problems, c["id"], `${path}.id`, EVAL_LIMITS.id);
  if (id !== undefined && !ID.test(id)) problems.push(`${path}.id: may use letters, digits, '_', '.', ':' and '-'`);
  const vars = readVars(problems, c["vars"], `${path}.vars`);
  const asserts = list(problems, c["assert"], `${path}.assert`, EVAL_LIMITS.assertions)
    .map((entry, i) => validateAssertion(problems, entry, `${path}.assert[${i}]`)).filter((entry): entry is EvalAssertion => entry !== undefined);
  const read = c["options"] === undefined ? undefined : readOptions(problems, c["options"], `${path}.options`, true);
  const disableDefaults = read?.disableDefaultAsserts === true;
  const inherited = disableDefaults ? 0 : defaultTest?.assert.length ?? 0;
  if (c["dataset"] === undefined && !inherited && (c["assert"] === undefined || (Array.isArray(c["assert"]) && c["assert"].length === 0))) problems.push(`${path}.assert: needs at least one assertion (here or in evals.defaultTest.assert)`);
  if (asserts.length + inherited > EVAL_LIMITS.assertions) problems.push(`${path}.assert: has more than ${EVAL_LIMITS.assertions} assertions with those from evals.defaultTest`);
  let caseThreshold: number | undefined;
  if (c["threshold"] !== undefined) {
    if (typeof c["threshold"] !== "number" || !Number.isFinite(c["threshold"]) || c["threshold"] < 0 || c["threshold"] > 1) problems.push(`${path}.threshold: must be a number from 0 to 1`);
    else caseThreshold = c["threshold"];
  }
  const counted = disableDefaults ? asserts : [...(defaultTest?.assert ?? []), ...asserts];
  if (counted.length && counted.every(entry => entry.weight === 0)) problems.push(`${path}.assert: every assertion has weight 0; at least one must count`);
  let dataset: string | undefined;
  if (c["dataset"] !== undefined) {
    dataset = text(problems, c["dataset"], `${path}.dataset`, EVAL_LIMITS.dataset);
    const problem = dataset === undefined ? undefined : datasetProblem(dataset);
    if (problem) { problems.push(`${path}.dataset: ${problem}`); dataset = undefined; }
  }
  let transform: TransformStep[] | undefined;
  if (c["transform"] !== undefined) transform = parseTransform(c["transform"], `${path}.transform`, problems);
  const transformVars = c["transformVars"] === undefined ? undefined : readTransformVars(problems, c["transformVars"], `${path}.transformVars`);
  // A case's own entry must name one of its variables (a dataset case may get it from the rows); a defaultTest entry applies where it can.
  if (transformVars && c["dataset"] === undefined) for (const name of Object.keys(transformVars)) {
    if (!Object.prototype.hasOwnProperty.call(vars, name) && !Object.prototype.hasOwnProperty.call(defaultTest?.vars ?? {}, name)) problems.push(`${path}.transformVars.${name}: this case has no variable '${name}' to transform`);
  }
  const targets = c["targets"] === undefined ? undefined : readSelection(problems, c["targets"], `${path}.targets`, 50);
  const promptIds = c["prompts"] === undefined ? undefined : readSelection(problems, c["prompts"], `${path}.prompts`, EVAL_LIMITS.prompts);
  const metadata = c["metadata"] === undefined ? undefined : readMetadata(problems, c["metadata"], `${path}.metadata`);
  const provider = c["provider"] === undefined ? undefined : validateGraderProvider(c["provider"], `${path}.provider`, problems);
  const turns = c["turns"] === undefined ? undefined : validateTurns(problems, c["turns"], `${path}.turns`, { ...(defaultTest?.vars ?? {}), ...vars });
  let storeOutputAs: string | undefined;
  if (c["storeOutputAs"] !== undefined) {
    if (typeof c["storeOutputAs"] !== "string" || !VAR_NAME.test(c["storeOutputAs"])) problems.push(`${path}.storeOutputAs: must be a variable name of letters, digits and '_'`);
    else storeOutputAs = c["storeOutputAs"];
  }
  const tools = c["tools"] === undefined ? undefined : parseToolSpecs(c["tools"], `${path}.tools`, problems);
  const derivedVars = readDerivedVars(problems, c["derivedVars"], `${path}.derivedVars`);
  const own: EvalCase = { ...(derivedVars ? { derivedVars } : {}), id: id ?? "", vars: {}, assert: asserts, ...(transform ? { transform } : {}),
    ...(tools ? { tools } : {}), ...(provider ? { provider } : {}), ...(turns ? { turns } : {}), ...(storeOutputAs ? { storeOutputAs } : {}), ...(transformVars && Object.keys(transformVars).length ? { transformVars } : {}), ...(caseThreshold !== undefined ? { threshold: caseThreshold } : {}), ...(dataset ? { dataset } : {}),
    ...(targets ? { targets } : {}), ...(promptIds ? { prompts: promptIds } : {}), ...(metadata && Object.keys(metadata).length ? { metadata } : {}), ...(read && Object.keys(read.options).length ? { options: read.options } : {}) };
  if (id === undefined || !ID.test(id)) return [];
  const merged = mergeDefaultTest(own, defaultTest ? { ...defaultTest, vars: {} } : undefined, disableDefaults);
  return expandCase(problems, merged, { ...(defaultTest?.vars ?? {}), ...vars }, path, read?.disableVarExpansion === true, notes);
}

/** One case per combination of the list variables in `spec` (see readCase). */
function expandCase(problems: string[], evalCase: EvalCase, spec: VarSpec, path: string, asOne: boolean, notes: string[]): EvalCase[] {
  const total = asOne ? 1 : combinationCount(spec);
  const combos = expandVars(spec, VAR_LIMITS.combinations, asOne);
  if (combos.length === 1) return [{ ...evalCase, vars: combos[0]! }];
  const longest = `${evalCase.id}.${combos.length}`;
  if (longest.length > EVAL_LIMITS.id) { problems.push(`${path}.id: is too long to number its ${combos.length} variable combinations (at most ${EVAL_LIMITS.id - String(combos.length).length - 1} characters)`); return []; }
  if (total > combos.length) notes.push(`case ${evalCase.id}: its list variables make ${total} combinations; only the first ${combos.length} run (the cap is ${VAR_LIMITS.combinations} per case)`);
  return combos.map((vars, index) => ({ ...evalCase, id: `${evalCase.id}.${index + 1}`, vars }));
}

/** Checks a list of cases against each other and the prompts: unique ids, known prompt ids, every prompt variable defined. */
export function checkCases(problems: string[], cases: readonly EvalCase[], prompts: readonly EvalPrompt[], label: string): void {
  duplicates(problems, label, cases.map(c => c.id));
  const promptIdSet = new Set(prompts.map(p => p.id));
  for (const c of cases) for (const name of c.prompts ?? []) if (!promptIdSet.has(name)) problems.push(`${label}[${c.id}].prompts: no prompt has the id '${name.slice(0, 64)}'`);
  // A case with its own dataset may take some variables from it; any other case must define every variable its prompts and turns use,
  // or take it from the stored reply of an earlier case (storeOutputAs) or an earlier turn of its own.
  // A path such as {{user.name}} only needs `user` here; a key missing inside it shows as an inconclusive cell.
  // A sourced prompt's variables are only known once it is fetched; resolvePromptSources checks them then.
  const stored = new Set<string>();
  for (const c of cases) {
    const has = (name: string): boolean => Object.hasOwn(c.vars, name) || stored.has(name) || Object.hasOwn(c.derivedVars ?? {}, name);
    if (c.derivedVars) {
      const order = derivedOrder(c.derivedVars);
      if ("error" in order) problems.push(`${label}[${c.id}].${order.error}`);
      if (Object.keys(c.derivedVars).length > EVAL_LIMITS.vars) problems.push(`${label}[${c.id}].derivedVars: more than ${EVAL_LIMITS.vars} entries after merging defaults`);
      for (const [name, template] of Object.entries(c.derivedVars)) {
        const path = `${label}[${c.id}].derivedVars.${name}`;
        if (Object.hasOwn(c.vars, name) || stored.has(name)) problems.push(`${path}: conflicts with an input variable`);
        const missing = !c.dataset && templateVarRoots(template).find(root => !has(root));
        if (missing) problems.push(`${path}: missing {{${missing}}}`);
      }
    }
    if (!c.dataset) {
      for (const p of prompts.filter(p => !c.prompts || c.prompts.includes(p.id))) {
        const missing = templateVarRoots(p.template).filter(name => VAR_NAME.test(name) && !has(name));
        if (missing.length) problems.push(`${label}[${c.id}].vars: prompt '${p.id}' uses {{${missing[0]}}}, which this case does not define${stored.size ? " and no earlier case stores" : ""}`);
      }
      const fromTurns = new Set<string>();
      (c.turns ?? []).forEach((turn, i) => {
        const missing = templateVarRoots(turn.content).filter(name => VAR_NAME.test(name) && !has(name) && !fromTurns.has(name));
        if (missing.length) problems.push(`${label}[${c.id}].turns[${i}]: uses {{${missing[0]}}}, which this case does not define and no earlier case or turn stores`);
        if (turn.storeOutputAs) fromTurns.add(turn.storeOutputAs);
      });
    }
    if (c.storeOutputAs) stored.add(c.storeOutputAs);
  }

}

/** `script: gen.py` or `script: { file, function, python, env, workers, timeoutSeconds }`. */
function readScript(problems: string[], raw: unknown, path: string, defaultFunction: string): ScriptSpec | undefined {
  const mapping = typeof raw === "string" ? { file: raw } : keys(problems, raw, path, SCRIPT_SPEC_KEYS);
  if (!mapping) return undefined;
  const read = readScriptSpec(mapping, defaultFunction);
  for (const [key, message] of read.problems) problems.push(`${path}${typeof raw === "string" ? "" : `.${key}`}: ${message}`);
  return read.spec;
}

/** A `cases` entry `{ script, config? }`: a case generator. */
function readCaseGenerator(problems: string[], raw: Record<string, unknown>, path: string): EvalCaseGenerator | undefined {
  if (!keys(problems, raw, path, ["script", "config"])) return undefined;
  const script = readScript(problems, raw["script"], `${path}.script`, CASE_GENERATOR_FUNCTION);
  let config: Record<string, unknown> | undefined;
  if (raw["config"] !== undefined) {
    if (!isObject(raw["config"])) { problems.push(`${path}.config: must be a mapping`); return undefined; }
    let size = Infinity;
    try { size = JSON.stringify(raw["config"]).length; } catch { /* not JSON */ }
    if (size > EVAL_LIMITS.generatorConfig) { problems.push(`${path}.config: must be plain data of at most ${EVAL_LIMITS.generatorConfig} characters as JSON`); return undefined; }
    config = raw["config"];
  }
  return script ? { script, ...(config ? { config } : {}) } : undefined;
}

/**
 * Validates the cases a generator returned, exactly as if they were written in the config: assertion templates, `defaultTest`, the
 * prompt variables, and ids unique across the config's own cases. `label` names the generator in the problems.
 */
export function validateGeneratedCases(raw: unknown, evals: EvalsConfig, label: string, problems: string[], targetNames?: readonly string[], notes: string[] = []): EvalCase[] {
  if (!Array.isArray(raw)) { problems.push(`${label}: must return a list of cases`); return []; }
  const cases: EvalCase[] = [];
  raw.forEach((item, index) => {
    const path = `${label}[${index}]`;
    if (!isObject(item)) { problems.push(`${path}: must be a mapping`); return; }
    if (item["script"] !== undefined) { problems.push(`${path}.script: a generated case cannot be a generator itself`); return; }
    let entry: Record<string, unknown> = item;
    if (entry["assert"] !== undefined) entry = { ...entry, assert: expandTemplates(entry["assert"], evals.assertionTemplates ?? {}, `${path}.assert`, problems) };
    cases.push(...readCase(problems, entry, path, evals.generatorDefaults, notes));
  });
  checkCases(problems, [...evals.cases, ...cases], evals.prompts, label);
  if (targetNames) for (const c of cases) for (const name of c.targets ?? []) if (!targetNames.includes(name)) problems.push(`${label}[${c.id}].targets: no target is named '${name.slice(0, 64)}'`);
  return cases;
}

/** Validates the value of `evals:`. Pushes `evals.<path>: message` problems and returns the normalised block, or undefined when it has problems. */
export function validateEvals(raw: unknown, problems: string[]): EvalsConfig | undefined {
  const before = problems.length;
  const root = keys(problems, raw, "evals", EVALS_KEYS);
  if (!root) return undefined;
  // `$template: name` entries become the named assertion before anything else reads an assertion list.
  const templates = readAssertionTemplates(root["assertionTemplates"], problems, validateAssertion);
  const withTemplates = (value: unknown, path: string): unknown => {
    if (!isObject(value) || value["assert"] === undefined) return value;
    return { ...value, assert: expandTemplates(value["assert"], templates, `${path}.assert`, problems) };
  };
  const defaultTest = root["defaultTest"] === undefined ? undefined : validateDefaultTest(problems, withTemplates(root["defaultTest"], "evals.defaultTest"));
  const prompts: EvalPrompt[] = [];
  const promptsRaw = list(problems, root["prompts"], "evals.prompts", EVAL_LIMITS.prompts);
  if (root["prompts"] === undefined) problems.push("evals.prompts: is required (a list of { id, template }, { id, ref }, { id, script } or file references; a template may be a list of { role, content } messages)");
  promptsRaw.forEach((item, index) => {
    const path = `evals.prompts[${index}]`;
    const p = keys(problems, item, path, PROMPT_KEYS);
    if (!p) return;
    const id = text(problems, p["id"], `${path}.id`, EVAL_LIMITS.id);
    if (id !== undefined && !ID.test(id)) problems.push(`${path}.id: may use letters, digits, '_', '.', ':' and '-'`);
    const targets = p["targets"] === undefined ? undefined : readSelection(problems, p["targets"], `${path}.targets`, 50);
    const bound = targets ? { targets } : {};
    if (p["source"] !== undefined) {
      if (p["script"] !== undefined) problems.push(`${path}: set either source or script, not both`);
      const source = sourcedPrompt(problems, p, path);
      if (id !== undefined && ID.test(id) && source) prompts.push({ id, template: "", source, ...bound });
      return;
    }
    for (const key of ["vars", "sha256"]) if (p[key] !== undefined) problems.push(`${path}.${key}: only applies to a prompt with a source`);
    if (p["ref"] !== undefined) {
      if (p["template"] !== undefined || p["script"] !== undefined) { problems.push(`${path}: give either template, script or ref, not more than one`); return; }
      const ref = text(problems, p["ref"], `${path}.ref`, 140);
      if (ref === undefined) return;
      if (!PROMPT_REF.test(ref)) { problems.push(`${path}.ref: must be name, name@version or name:label (a prompt file in evals.promptsDir)`); return; }
      if (id !== undefined && ID.test(id)) prompts.push({ id, template: "", ref, ...bound });
      return;
    }
    if (p["script"] !== undefined) {
      // A script prompt builds its own text, so it has no template ("" is accepted, as the setup form writes it).
      if (p["template"] !== undefined && p["template"] !== "") { problems.push(`${path}: set either template or script, not both`); return; }
      const script = readScript(problems, p["script"], `${path}.script`, PROMPT_SCRIPT_FUNCTION);
      if (id !== undefined && script && ID.test(id)) prompts.push({ id, template: "", script, ...bound });
      return;
    }
    if (Array.isArray(p["template"])) {
      // A chat-format prompt: each message's content is a template; `template` keeps the flattened text for the variable checks and display.
      const messages = readMessages(problems, p["template"], `${path}.template`, EVAL_LIMITS.template);
      if (id !== undefined && messages && ID.test(id)) prompts.push({ id, template: flattenMessages(messages), messages, ...bound });
      return;
    }
    const template = text(problems, p["template"], `${path}.template`, EVAL_LIMITS.template, { multiline: true });
    const templateError = template === undefined ? undefined : templateProblem(template);
    if (templateError) problems.push(`${path}.template: ${templateError}`);
    else if (template !== undefined) for (const name of templateVars(template)) if (!VAR_PATH.test(name)) problems.push(`${path}.template: placeholder {{${name.slice(0, 40)}}} must be a name of letters, digits and '_', or a path such as user.name`);
    if (id !== undefined && template !== undefined && ID.test(id)) prompts.push({ id, template, ...bound });
  });
  duplicates(problems, "evals.prompts", prompts.map(p => p.id));
  const cases: EvalCase[] = [];
  const notes: string[] = [];
  if (root["cases"] === undefined && root["scenarios"] === undefined) problems.push("evals.cases: is required (a list of { id, vars, assert }), unless evals.scenarios gives the cases");
  const caseGenerators: EvalCaseGenerator[] = [];
  list(problems, root["cases"], "evals.cases", EVAL_LIMITS.cases).forEach((item, index) => {
    const path = `evals.cases[${index}]`;
    if (isObject(item) && item["script"] !== undefined) { const generator = readCaseGenerator(problems, item, path); if (generator) caseGenerators.push(generator); return; }
    cases.push(...readCase(problems, withTemplates(item, path), path, defaultTest, notes));
  });
  if (root["scenarios"] !== undefined) cases.push(...readScenarios(problems, root["scenarios"], defaultTest, withTemplates, notes));
  if (cases.length > EVAL_LIMITS.expandedCases) {
    notes.push(`evals: the cases and scenarios expand to more than ${EVAL_LIMITS.expandedCases} cases; only the first ${EVAL_LIMITS.expandedCases} run`);
    cases.length = EVAL_LIMITS.expandedCases;
  }
  checkCases(problems, cases, prompts, "evals.cases");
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
  const datasets = root["datasets"] === undefined ? undefined : validateDatasetsConfig(withTemplates(root["datasets"], "evals.datasets"), problems, validateAssertion, EVAL_LIMITS.assertions);
  const execution = validateExecution(root, problems, datasetProblem);
  const fields = root["gatewayMetadata"];
  const gatewayMetadata = GATEWAY_FIELDS.filter(field => Array.isArray(fields) && fields.includes(field));
  if (fields !== undefined && (!Array.isArray(fields) || !fields.length || fields.length !== gatewayMetadata.length)) {
    problems.push(`evals.gatewayMetadata: choose distinct fields from ${GATEWAY_FIELDS.join(", ")}`);
  }
  let promptsDir: string | undefined;
  if (root["promptsDir"] !== undefined) {
    promptsDir = text(problems, root["promptsDir"], "evals.promptsDir", EVAL_LIMITS.dataset);
    const problem = promptsDir === undefined ? undefined : datasetProblem(promptsDir);
    if (problem) { problems.push(`evals.promptsDir: ${problem}`); promptsDir = undefined; }
  }
  const promptSources = root["promptSources"] === undefined ? undefined : validatePromptSourcesConfig(root["promptSources"], problems);
  const derivedMetrics = root["derivedMetrics"] === undefined ? undefined : validateDerivedMetrics(root["derivedMetrics"], metricNames([...cases.flatMap(c => c.assert), ...(datasets?.assert ?? [])]), problems);
  return problems.length > before ? undefined : { prompts, ...(gatewayMetadata.length ? { gatewayMetadata } : {}), ...(promptsDir ? { promptsDir } : {}), cases, thresholds: { minPass }, ...(embeddings ? { embeddings } : {}), ...(datasets ? { datasets } : {}), ...(execution ? { execution } : {}), ...(promptSources ? { promptSources } : {}), ...(derivedMetrics?.length ? { derivedMetrics } : {}), ...(Object.keys(templates).length ? { assertionTemplates: templates } : {}),
    ...(caseGenerators.length ? { caseGenerators, ...(defaultTest ? { generatorDefaults: defaultTest } : {}) } : {}), ...(notes.length ? { notes } : {}) };
}

/**
 * `evals.scenarios`: every `config` entry crossed with every one of `tests`.
 *
 *   scenarios:
 *     - id: lang                                  # optional; s1, s2, ... by default
 *       config: [{ id: fr, vars: { language: French } }, { id: de, vars: { language: German } }]
 *       tests: [{ id: greet, vars: { text: Hello }, assert: [...] }, { id: bye, vars: { text: Goodbye }, assert: [...] }]
 *
 * gives the cases lang.fr.greet, lang.fr.bye, lang.de.greet and lang.de.bye. A config entry holds the same keys as a case except
 * its id (vars, assert, options, metadata); the test wins on vars, options and metadata, and the assertions add up (defaultTest,
 * then the config entry, then the test). Each case gets `metadata.scenario`. List variables expand as in any case.
 */
function readScenarios(problems: string[], raw: unknown, defaultTest: EvalDefaultTest | undefined, withTemplates: (value: unknown, path: string) => unknown, notes: string[]): EvalCase[] {
  const out: EvalCase[] = [];
  let capped = false;
  list(problems, raw, "evals.scenarios", EVAL_LIMITS.scenarios).forEach((item, index) => {
    const path = `evals.scenarios[${index}]`;
    const s = keys(problems, item, path, ["id", "description", "config", "tests"]);
    if (!s) return;
    let scenarioId = `s${index + 1}`;
    if (s["id"] !== undefined) { const id = text(problems, s["id"], `${path}.id`, EVAL_LIMITS.id); if (id !== undefined && !ID.test(id)) problems.push(`${path}.id: may use letters, digits, '_', '.', ':' and '-'`); else if (id !== undefined) scenarioId = id; }
    if (s["description"] !== undefined) text(problems, s["description"], `${path}.description`, EVAL_LIMITS.criteria);
    const configs = list(problems, s["config"], `${path}.config`, EVAL_LIMITS.scenarioConfigs);
    const tests = list(problems, s["tests"], `${path}.tests`, EVAL_LIMITS.cases);
    if (!Array.isArray(s["config"]) || !configs.length) problems.push(`${path}.config: must be a non-empty list of { id?, vars, assert, options, metadata }`);
    if (!Array.isArray(s["tests"]) || !tests.length) problems.push(`${path}.tests: must be a non-empty list of cases`);
    configs.forEach((entry, j) => {
      const cpath = `${path}.config[${j}]`;
      const config = keys(problems, entry, cpath, SCENARIO_CONFIG_KEYS);
      if (!config) return;
      let key = String(j + 1);
      if (config["id"] !== undefined) { const id = text(problems, config["id"], `${cpath}.id`, EVAL_LIMITS.id); if (id !== undefined && !ID.test(id)) problems.push(`${cpath}.id: may use letters, digits, '_', '.', ':' and '-'`); else if (id !== undefined) key = id; }
      tests.forEach((test, k) => {
        if (capped) return;
        const tpath = `${path}.tests[${k}]`;
        if (!isObject(test)) { if (j === 0) problems.push(`${tpath}: must be a mapping`); return; }
        if (test["script"] !== undefined) { if (j === 0) problems.push(`${tpath}.script: case generators go in evals.cases, not in a scenario`); return; }
        const merged: Record<string, unknown> = { ...test, metadata: mergeMaps({ scenario: scenarioId }, mergeMaps(config["metadata"], test["metadata"])) };
        if (typeof test["id"] === "string") merged["id"] = `${scenarioId}.${key}.${test["id"]}`;
        for (const field of ["vars", "options", "transformVars", "derivedVars"] as const) { const value = mergeMaps(config[field], test[field]); if (value !== undefined) merged[field] = value; }
        if (config["assert"] !== undefined || test["assert"] !== undefined) merged["assert"] = [...asList(config["assert"]), ...asList(test["assert"])];
        out.push(...readCase(problems, withTemplates(merged, tpath), `${tpath} (with ${cpath})`, defaultTest, notes));
        // Past the cap nothing more is read; validateEvals cuts the list and says so.
        if (out.length > EVAL_LIMITS.expandedCases) capped = true;
      });
    });
  });
  return out;
}

/** Two written mappings, the second winning; a value that is not a mapping is passed through so readCase reports it. */
function mergeMaps(first: unknown, second: unknown): unknown {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return isObject(first) && isObject(second) ? { ...first, ...second } : isObject(first) ? second : first;
}
const asList = (value: unknown): unknown[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
