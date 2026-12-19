/** Validation of the keys shared by a `script` assertion and a `script` target, and confinement of the script path to the config folder. */
import { lstatSync, realpathSync } from "node:fs";
import { extname, isAbsolute, resolve, sep } from "node:path";
import type { ScriptRuntime } from "./interpreter.js";

export interface ScriptSpec {
  /** Relative path inside the config folder. */
  file: string;
  function: string;
  python?: string;
  /** Names of environment variables passed to the script on top of the base allowlist. */
  env: string[];
  workers: number;
  timeoutSeconds?: number;
}
export { SCRIPT_SPEC_KEYS, SCRIPT_CHECK_KEYS } from "./keys.js";
export const SCRIPT_SPEC_LIMITS = { file: 200, python: 200, env: 20, workers: 8, timeoutSeconds: 600, value: 4000, configBytes: 16_000, configDepth: 8 } as const;

/** An inline `value:` check: a JavaScript or Python expression or function body, written to a temporary file and run like a file. */
export interface InlineScript { language: ScriptRuntime; code: string }
/**
 * A `script` assertion: a file in the config folder, or an inline `value` (with `language`, JavaScript by default), and an optional
 * `config` mapping the function sees as `context.config`.
 */
export type ScriptCheckSpec = Omit<ScriptSpec, "file"> & { file?: string; inline?: InlineScript; config?: Record<string, unknown> };
const LANGUAGES: Record<string, ScriptRuntime> = { javascript: "node", js: "node", node: "node", python: "python", py: "python" };
const RUNTIME_BY_EXT: Record<string, ScriptRuntime> = { ".rb": "ruby", ".py": "python", ".js": "node", ".mjs": "node", ".cjs": "node" };
const FUNCTION_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;

export function scriptRuntimeFor(file: string): ScriptRuntime | undefined { return RUNTIME_BY_EXT[extname(file).toLowerCase()]; }

/** A script path must stay inside the config folder: relative, no `..`, no drive, no backslash, a known extension (.py, .js, .mjs, .cjs, .rb). */
export function scriptFileProblem(file: string): string | undefined {
  if (file.length > SCRIPT_SPEC_LIMITS.file) return `is longer than ${SCRIPT_SPEC_LIMITS.file} characters`;
  if (CONTROL.test(file)) return "contains a control character";
  if (file.startsWith("/") || file.startsWith("~") || /^[A-Za-z]:/.test(file) || file.includes("\\")) return "must be a relative path inside the config folder";
  if (file.split("/").some(part => part === "..")) return "must not contain '..'";
  if (!scriptRuntimeFor(file)) return "must end in .py, .js, .mjs, .cjs or .rb";
  return undefined;
}

/** Reads the shared keys of a raw mapping. Problems are returned as [key, message]; the caller prefixes its own path. */
export function readScriptSpec(raw: Record<string, unknown>, defaultFunction: string): { spec?: ScriptSpec; problems: [string, string][] } {
  const problems: [string, string][] = [];
  const file = raw["file"];
  readFile(problems, file);
  if (typeof file === "string" && scriptRuntimeFor(file) === "ruby") problems.push(["file", "Ruby files are supported only for verifier assertions"]);
  const options = readOptions(problems, raw, defaultFunction);
  if (problems.length || !options) return { problems };
  return { problems, spec: { file: file as string, ...options } };
}

function readFile(problems: [string, string][], file: unknown): void {
  if (typeof file !== "string" || !file.trim()) problems.push(["file", "must be a non-empty relative path to a script file"]);
  else { const problem = scriptFileProblem(file); if (problem) problems.push(["file", problem]); }
}

/** Reads a `script` assertion: `file` or an inline `value` (not both), `language` for an inline value, and `config`. */
export function readScriptCheck(raw: Record<string, unknown>, defaultFunction: string): { spec?: ScriptCheckSpec; problems: [string, string][] } {
  const problems: [string, string][] = [];
  const file = raw["file"], value = raw["value"];
  let inline: InlineScript | undefined;
  if (file !== undefined && value !== undefined) problems.push(["value", "set either file or value, not both"]);
  else if (value !== undefined) {
    if (typeof value !== "string" || !value.trim()) problems.push(["value", "must be a JavaScript or Python expression or function body"]);
    else if (value.length > SCRIPT_SPEC_LIMITS.value) problems.push(["value", `is longer than ${SCRIPT_SPEC_LIMITS.value} characters; put a longer check in a file`]);
    // eslint-disable-next-line no-control-regex
    else if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) problems.push(["value", "contains a control character"]);
    else {
      const language = raw["language"] === undefined ? "node" : typeof raw["language"] === "string" ? LANGUAGES[raw["language"].toLowerCase()] : undefined;
      if (!language) problems.push(["language", "must be javascript or python"]);
      else inline = { language, code: value };
    }
    if (raw["function"] !== undefined) problems.push(["function", "is not used with an inline value"]);
  } else {
    readFile(problems, file);
    if (raw["language"] !== undefined) problems.push(["language", "is only used with an inline value; a file's extension sets its language"]);
  }
  if (typeof file === "string" && scriptRuntimeFor(file) === "ruby" && raw["python"] !== undefined) problems.push(["python", "is only used with Python"]);
  if (inline?.language === "node" && raw["python"] !== undefined) problems.push(["python", "is only used with Python"]);
  let config: Record<string, unknown> | undefined;
  if (raw["config"] !== undefined) {
    const problem = configProblem(raw["config"]);
    if (problem) problems.push(["config", problem]); else config = raw["config"] as Record<string, unknown>;
  }
  const options = readOptions(problems, raw, defaultFunction);
  if (problems.length || !options) return { problems };
  return { problems, spec: { ...(inline ? { inline } : { file: file as string }), ...options, ...(config ? { config } : {}) } };
}

/** `config` must be a mapping of plain JSON values, small and shallow enough to send with every call. */
function configProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "must be a mapping";
  const plain = (v: unknown, depth: number): boolean => {
    if (depth > SCRIPT_SPEC_LIMITS.configDepth) return false;
    if (v === null || typeof v === "string" || typeof v === "boolean") return true;
    if (typeof v === "number") return Number.isFinite(v);
    if (Array.isArray(v)) return v.every(item => plain(item, depth + 1));
    if (typeof v !== "object") return false;
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) return Object.values(v as object).every(item => plain(item, depth + 1));
    return false;
  };
  if (!plain(value, 0)) return `must hold only text, numbers, true/false, null, lists and mappings, at most ${SCRIPT_SPEC_LIMITS.configDepth} levels deep`;
  if (Buffer.byteLength(JSON.stringify(value)) > SCRIPT_SPEC_LIMITS.configBytes) return `is larger than ${SCRIPT_SPEC_LIMITS.configBytes} bytes as JSON`;
  return undefined;
}

/** The keys shared by every script spec except `file`. */
function readOptions(problems: [string, string][], raw: Record<string, unknown>, defaultFunction: string): Omit<ScriptSpec, "file"> | undefined {
  const before = problems.length;
  let fn = defaultFunction;
  if (raw["function"] !== undefined) { if (typeof raw["function"] === "string" && FUNCTION_NAME.test(raw["function"])) fn = raw["function"]; else problems.push(["function", "must be a function name of letters, digits, '_' and '$'"]); }
  let python: string | undefined;
  if (raw["python"] !== undefined) { if (typeof raw["python"] === "string" && raw["python"].trim() && raw["python"].length <= SCRIPT_SPEC_LIMITS.python && !CONTROL.test(raw["python"])) python = raw["python"].trim(); else problems.push(["python", "must be the name or path of a Python 3 interpreter"]); }
  const env: string[] = [];
  if (raw["env"] !== undefined) {
    if (!Array.isArray(raw["env"]) || raw["env"].length > SCRIPT_SPEC_LIMITS.env) problems.push(["env", `must be a list of at most ${SCRIPT_SPEC_LIMITS.env} environment variable names`]);
    else for (const name of raw["env"]) { if (typeof name === "string" && ENV_NAME.test(name)) env.push(name); else problems.push(["env", "holds a name that is not an environment variable name"]); }
  }
  let workers = 1;
  if (raw["workers"] !== undefined) { const v = raw["workers"]; if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= SCRIPT_SPEC_LIMITS.workers) workers = v; else problems.push(["workers", `must be a whole number from 1 to ${SCRIPT_SPEC_LIMITS.workers}`]); }
  let timeoutSeconds: number | undefined;
  if (raw["timeoutSeconds"] !== undefined) { const v = raw["timeoutSeconds"]; if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= SCRIPT_SPEC_LIMITS.timeoutSeconds) timeoutSeconds = v; else problems.push(["timeoutSeconds", `must be a whole number from 1 to ${SCRIPT_SPEC_LIMITS.timeoutSeconds}`]); }
  if (problems.length > before) return undefined;
  return { function: fn, ...(python ? { python } : {}), env, workers, ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}) };
}

export class ScriptPathError extends Error {}

/** Resolves a validated relative path to the real file, refusing a path that leaves the base folder, a symlink, and anything that is not a regular file. */
export function resolveScriptFile(baseDir: string, file: string): string {
  const problem = scriptFileProblem(file);
  if (problem) throw new ScriptPathError(`script file '${file.slice(0, 80)}' ${problem}`);
  let base: string;
  try { base = realpathSync(resolve(baseDir)); } catch { throw new ScriptPathError(`the config folder ${baseDir} does not exist`); }
  const full = resolve(base, file);
  if (isAbsolute(file) || (full !== base && !full.startsWith(base + sep))) throw new ScriptPathError(`script file '${file.slice(0, 80)}' is outside the config folder`);
  let info;
  try { info = lstatSync(full); } catch { throw new ScriptPathError(`script file '${file.slice(0, 80)}' does not exist in the config folder`); }
  if (info.isSymbolicLink()) throw new ScriptPathError(`script file '${file.slice(0, 80)}' is a symbolic link; scripts must be regular files`);
  if (!info.isFile()) throw new ScriptPathError(`script file '${file.slice(0, 80)}' is not a regular file`);
  // A symlinked directory on the way is caught here: the real path must still be inside the real base.
  const real = realpathSync(full);
  if (!real.startsWith(base + sep)) throw new ScriptPathError(`script file '${file.slice(0, 80)}' resolves outside the config folder`);
  return real;
}
