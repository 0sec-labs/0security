/**
 * Ad-hoc inputs of `0 redteam evals`: `--model-outputs` (grade recorded replies, no target is called), `--var name=value`,
 * `--prompt <file>`, `--prompt-prefix`, `--prompt-suffix`, `--target-config <file>` and `--tests <file>`. This file reads the named
 * files (paths are relative to the current folder) and hands their text to the engine (prompt-eval/overrides.ts and recorded.ts),
 * which shapes and checks them. Nothing here contacts the network.
 */
import { basename, dirname, resolve } from "node:path";
import { ConfigError, datasetProblem, DATASET_EXTENSIONS, parseConfigTextWithEvalOverrides, parseRecordedReplies, parseVarFlags, promptsFromFile, RecordedRepliesError, targetsFromText, type EvalOverrides, type RecordedReplies, type RedteamConfig, type ValidateConfigOptions } from "@0/engine";
import { UsageError } from "./output.js";

export interface EvalsAdHocOptions {
  /** A JSON file of recorded replies to grade instead of calling targets. */
  modelOutputs?: string;
  requireComplete?: boolean;
  /** `name=value`, repeatable. */
  var?: string[];
  /** Prompt files, repeatable. */
  prompt?: string[];
  promptPrefix?: string;
  promptSuffix?: string;
  targetConfig?: string;
  tests?: string;
}
export interface AdHocInputs {
  overrides?: EvalOverrides;
  /** The folder `--tests` is read from. */
  testsDir?: string;
  recorded?: RecordedReplies;
}

/** Largest model outputs file read, in characters. */
export const MODEL_OUTPUTS_MAX_CHARS = 50_000_000;
// eslint-disable-next-line no-control-regex
const clean = (text: string, max = 200): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, max);

function read(flag: string, path: string, readText: (path: string) => string): string {
  try { return readText(resolve(path)); } catch { throw new UsageError(`${flag}: cannot read ${clean(path, 120)}.`); }
}

/** Reads every ad-hoc file the flags name. Throws UsageError naming the flag. */
export function readAdHoc(options: EvalsAdHocOptions, readText: (path: string) => string): AdHocInputs {
  const overrides: EvalOverrides = {};
  try {
    if (options.var?.length) overrides.vars = parseVarFlags(options.var);
    if (options.prompt?.length) overrides.prompts = options.prompt.flatMap(file => promptsFromFile(file, read("--prompt", file, readText)));
    if (options.targetConfig !== undefined) overrides.targets = targetsFromText(read("--target-config", options.targetConfig, readText));
  } catch (error) { if (error instanceof ConfigError) throw new UsageError(error.problems.map(p => clean(p)).join("\n")); throw error; }
  if (options.promptPrefix !== undefined) overrides.promptPrefix = options.promptPrefix;
  if (options.promptSuffix !== undefined) overrides.promptSuffix = options.promptSuffix;
  let testsDir: string | undefined;
  if (options.tests !== undefined) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(options.tests)) throw new UsageError("--tests reads a local file only; name a remote dataset in the config's evals.cases (with evals.datasets.allowRemote: true).");
    const file = resolve(options.tests); const name = basename(file);
    const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
    if (!(DATASET_EXTENSIONS as readonly string[]).includes(ext)) throw new UsageError(`--tests: ${clean(name, 80)} must be a ${DATASET_EXTENSIONS.join(", ")} file.`);
    const problem = datasetProblem(name);
    if (problem) throw new UsageError(`--tests: the file name ${problem}.`);
    overrides.tests = name; testsDir = dirname(file);
  }
  let recorded: RecordedReplies | undefined;
  if (options.modelOutputs !== undefined) {
    const text = read("--model-outputs", options.modelOutputs, readText);
    if (text.length > MODEL_OUTPUTS_MAX_CHARS) throw new UsageError(`--model-outputs: ${clean(options.modelOutputs, 120)} is larger than ${MODEL_OUTPUTS_MAX_CHARS} characters.`);
    try { recorded = parseRecordedReplies(text); } catch (error) { if (error instanceof RecordedRepliesError) throw new UsageError(`--model-outputs ${clean(options.modelOutputs, 120)}: ${clean(error.message)}`); throw error; }
  }
  // Prompts and cases may come from the command line alone, so a config without an evals: block still works with these flags.
  if (overrides.prompts || overrides.tests !== undefined || recorded) overrides.createEvals = true;
  return { ...(Object.keys(overrides).length ? { overrides } : {}), ...(testsDir ? { testsDir } : {}), ...(recorded ? { recorded } : {}) };
}

/** Reads and checks redteam.yaml with the ad-hoc overrides applied; returns the text too (the run history keeps a snapshot of it). */
export function loadEvalsConfig(path: string, readText: (path: string) => string, overrides: EvalOverrides | undefined, options: ValidateConfigOptions = {}): { config: RedteamConfig; text: string } {
  let text: string;
  try { text = readText(resolve(path)); } catch { throw new UsageError(`Cannot read ${path}. Make one with \`0security redteam init\`.`); }
  // `file://` references in `evals:` are read next to the config.
  try { return { config: parseConfigTextWithEvalOverrides(text, overrides, { baseDir: dirname(resolve(path)), ...options }), text }; } catch (error) { if (error instanceof ConfigError) throw new UsageError(`${path}: ${error.message}`); throw error; }
}

/** The local files the ad-hoc flags name, for --watch. */
export function adHocWatchFiles(options: EvalsAdHocOptions): string[] {
  return [...(options.prompt ?? []), ...[options.modelOutputs, options.targetConfig, options.tests].filter((file): file is string => file !== undefined)].map(file => resolve(file));
}

/** Flags that pick or change targets, which make no sense when recorded replies are graded. */
export function recordedConflicts(options: EvalsAdHocOptions & { target?: string | string[]; filterTargets?: string; retryErrors?: string; watch?: boolean }): string[] {
  return [options.target !== undefined && "--target", options.filterTargets !== undefined && "--filter-targets", options.targetConfig !== undefined && "--target-config", options.retryErrors !== undefined && "--retry-errors"].filter((flag): flag is string => Boolean(flag));
}
