/**
 * Ad-hoc overrides of `redteam evals`: `--var name=value`, `--prompt <file>`, `--prompt-prefix`, `--prompt-suffix`,
 * `--target-config <file>` and `--tests <file>`. Each replaces part of the parsed redteam.yaml before it is checked, so an override goes
 * through exactly the same validation as the file itself, and a problem names the flag. The CLI reads the files; this module only
 * shapes their text.
 */
import { parse } from "yaml";
import { ConfigError, validateConfig, type ParseConfigOptions, type RedteamConfig } from "../config/schema.js";
import { resolveEvalRefs } from "./refs.js";
import type { EvalPrompt, EvalsConfig } from "./schema.js";

export interface EvalOverrides {
  /** `--var`: set on every case, over the case's (and a dataset row's) own value. */
  vars?: Record<string, string>;
  /** `--prompt`: replaces `evals.prompts`. */
  prompts?: EvalPrompt[];
  promptPrefix?: string;
  promptSuffix?: string;
  /** `--target-config`: replaces `targets` (raw, checked like the file's). */
  targets?: unknown[];
  /** `--tests`: replaces `evals.cases` with one dataset case that names this file (a bare file name; the CLI loads it from its own folder). */
  tests?: string;
  /** Adds an empty `evals:` block when the file has none, so prompts and cases can come from the command line alone. */
  createEvals?: boolean;
}

/** The case id the rows of `--tests` are numbered under: `tests#1`, `tests#2`, ... */
export const TESTS_CASE_ID = "tests";
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const hasEvalOverrides = (o: EvalOverrides | undefined): o is EvalOverrides =>
  Boolean(o && (o.vars && Object.keys(o.vars).length || o.prompts || o.promptPrefix !== undefined || o.promptSuffix !== undefined || o.targets || o.tests !== undefined || o.createEvals));

/** Reads repeated `--var name=value` flags; a later flag for the same name wins. Throws ConfigError. */
export function parseVarFlags(flags: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const flag of flags) {
    const at = flag.indexOf("=");
    const name = at < 0 ? flag : flag.slice(0, at);
    if (at < 0 || !VAR_NAME.test(name)) throw new ConfigError([`--var: ${JSON.stringify(flag.slice(0, 40))} must be name=value, with a name of letters, digits and '_'`]);
    const value = flag.slice(at + 1);
    if (CONTROL.test(value)) throw new ConfigError([`--var ${name}: the value contains a control character`]);
    out[name] = value;
  }
  return out;
}

/**
 * Reads the text of a `--prompt` file into prompts. The id is the file name without its extension (characters outside an id become '-').
 * A line holding only `---` splits the file into several prompts, numbered `<id>:1`, `<id>:2`, ...
 */
export function promptsFromFile(fileName: string, text: string): EvalPrompt[] {
  const stem = fileName.replace(/^.*[/\\]/, "").replace(/\.[^.]*$/, "");
  let base = stem.replace(/[^A-Za-z0-9_.:-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 56);
  if (!base) base = "prompt";
  const parts = text.replace(/\r\n/g, "\n").split(/^---[ \t]*$/m).map(part => part.replace(/^\n+|\n+$/g, "")).filter(part => part.trim());
  if (parts.length <= 1) return [{ id: base, template: parts[0] ?? "" }];
  return parts.map((template, index) => ({ id: `${base}:${index + 1}`, template }));
}

/** Reads a `--target-config` file: YAML or JSON, either a list of targets or a mapping with a `targets:` list. Throws ConfigError. */
export function targetsFromText(text: string): unknown[] {
  let raw: unknown;
  try { raw = parse(text, { maxAliasCount: 20 }); }
  catch (error) { throw new ConfigError([`--target-config: YAML syntax: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`]); }
  const list = Array.isArray(raw) ? raw : isObject(raw) ? raw["targets"] : undefined;
  if (!Array.isArray(list) || !list.length) throw new ConfigError(["--target-config: must be a list of targets, or a mapping with a non-empty targets: list"]);
  return list;
}

/** Replaces the overridden parts of a parsed (not yet checked) redteam.yaml. */
export function overlayEvalsRaw(raw: unknown, o: EvalOverrides): unknown {
  if (!isObject(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };
  if (o.targets) out["targets"] = o.targets;
  const declared = isObject(raw["evals"]) ? { ...raw["evals"] } : undefined;
  const evals = declared ?? (o.createEvals || o.prompts || o.tests !== undefined ? { prompts: [], cases: [] } : undefined);
  if (!evals) return out;
  if (o.prompts) evals["prompts"] = o.prompts.map(p => ({ ...p }));
  if (o.promptPrefix !== undefined || o.promptSuffix !== undefined) {
    const prompts = evals["prompts"];
    if (Array.isArray(prompts)) evals["prompts"] = prompts.map(p => isObject(p) && typeof p["template"] === "string" ? { ...p, template: `${o.promptPrefix ?? ""}${p["template"]}${o.promptSuffix ?? ""}` } : p);
  }
  if (o.tests !== undefined) evals["cases"] = [{ id: TESTS_CASE_ID, dataset: o.tests }];
  if (o.vars && Object.keys(o.vars).length) {
    const cases = evals["cases"];
    if (Array.isArray(cases)) evals["cases"] = cases.map(c => isObject(c) ? { ...c, vars: { ...(isObject(c["vars"]) ? c["vars"] : {}), ...o.vars } } : c);
  }
  out["evals"] = evals;
  return out;
}

/** Sets the `--var` values on every case again after datasets were expanded, so they win over a row's own value too. */
export function applyVarOverrides(evals: EvalsConfig, vars: Readonly<Record<string, string>> | undefined): EvalsConfig {
  if (!vars || !Object.keys(vars).length) return evals;
  return { ...evals, cases: evals.cases.map(c => ({ ...c, vars: { ...c.vars, ...vars } })) };
}

/** Puts the flag in front of a problem that comes from an overridden key. */
function blame(problem: string, o: EvalOverrides): string {
  if (o.targets && /^targets[[.:]/.test(problem)) return `--target-config: ${problem}`;
  if ((o.prompts || o.promptPrefix !== undefined || o.promptSuffix !== undefined) && problem.startsWith("evals.prompts")) return `${[o.prompts && "--prompt", o.promptPrefix !== undefined && "--prompt-prefix", o.promptSuffix !== undefined && "--prompt-suffix"].filter(Boolean).join(", ")}: ${problem}`;
  if (o.tests !== undefined && problem.startsWith("evals.cases")) return `--tests: ${problem}`;
  if (o.vars && /^evals\.cases\[[^\]]*\]\.vars/.test(problem)) return `--var or the case: ${problem}`;
  return problem;
}

/** Reads YAML text, applies the overrides and checks the result like `parseConfigText` does. */
export function parseConfigTextWithEvalOverrides(text: string, o: EvalOverrides | undefined, options: ParseConfigOptions = {}): RedteamConfig {
  let raw: unknown;
  try { raw = parse(text, { maxAliasCount: 20 }); }
  catch (error) { throw new ConfigError([`YAML syntax: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`]); }
  // `file://` references in the file's own `evals:` are read next to the config first, as parseConfigText does.
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && (raw as Record<string, unknown>)["evals"] !== undefined) {
    const problems: string[] = [];
    raw = { ...(raw as Record<string, unknown>), evals: resolveEvalRefs((raw as Record<string, unknown>)["evals"], options.baseDir, problems, options.refFs) };
    if (problems.length) throw new ConfigError(problems);
  }
  if (!hasEvalOverrides(o)) return validateConfig(raw ?? {}, options);
  try { return validateConfig(overlayEvalsRaw(raw ?? {}, o), options); }
  catch (error) { if (error instanceof ConfigError) throw new ConfigError(error.problems.map(problem => blame(problem, o))); throw error; }
}
