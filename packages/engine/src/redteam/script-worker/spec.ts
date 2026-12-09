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
export const SCRIPT_SPEC_KEYS = ["file", "function", "python", "env", "workers", "timeoutSeconds"] as const;
export const SCRIPT_SPEC_LIMITS = { file: 200, python: 200, env: 20, workers: 8, timeoutSeconds: 600 } as const;
const RUNTIME_BY_EXT: Record<string, ScriptRuntime> = { ".py": "python", ".js": "node", ".mjs": "node", ".cjs": "node" };
const FUNCTION_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;

export function scriptRuntimeFor(file: string): ScriptRuntime | undefined { return RUNTIME_BY_EXT[extname(file).toLowerCase()]; }

/** A script path must stay inside the config folder: relative, no `..`, no drive, no backslash, a known extension (.py, .js, .mjs, .cjs). */
export function scriptFileProblem(file: string): string | undefined {
  if (file.length > SCRIPT_SPEC_LIMITS.file) return `is longer than ${SCRIPT_SPEC_LIMITS.file} characters`;
  if (CONTROL.test(file)) return "contains a control character";
  if (file.startsWith("/") || file.startsWith("~") || /^[A-Za-z]:/.test(file) || file.includes("\\")) return "must be a relative path inside the config folder";
  if (file.split("/").some(part => part === "..")) return "must not contain '..'";
  if (!scriptRuntimeFor(file)) return "must end in .py, .js, .mjs or .cjs";
  return undefined;
}

/** Reads the shared keys of a raw mapping. Problems are returned as [key, message]; the caller prefixes its own path. */
export function readScriptSpec(raw: Record<string, unknown>, defaultFunction: string): { spec?: ScriptSpec; problems: [string, string][] } {
  const problems: [string, string][] = [];
  const file = raw["file"];
  if (typeof file !== "string" || !file.trim()) problems.push(["file", "must be a non-empty relative path to a .py, .js, .mjs or .cjs file"]);
  else { const problem = scriptFileProblem(file); if (problem) problems.push(["file", problem]); }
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
  if (problems.length) return { problems };
  return { problems, spec: { file: file as string, function: fn, ...(python ? { python } : {}), env, workers, ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}) } };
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
