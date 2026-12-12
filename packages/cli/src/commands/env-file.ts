/**
 * `--env-file <path>` for the redteam and eval commands: load variables from one or more .env files into this process's environment
 * before the command runs, so the API keys and URLs a config names (`${OPENAI_API_KEY}`, `apiKeyEnv: ...`) can live in a file.
 * Nothing is loaded without the flag. The option is repeatable and takes comma-separated paths; later files override earlier ones,
 * and a file's values override the shell's. Parsing is node's util.parseEnv, so no file is ever executed. Values are never printed:
 * the only output is a stderr line with each file's path and how many variables it set.
 */
import { readFileSync, statSync } from "node:fs";
import { parseEnv } from "node:util";
import type { Command } from "commander";
import { UsageError } from "./output.js";

/** A .env file larger than this is almost certainly the wrong file. */
export const MAX_ENV_FILE_BYTES = 1024 * 1024;

export interface EnvFileDeps {
  readText(path: string): string;
  size(path: string): number | undefined;
  env: NodeJS.ProcessEnv;
  err(text: string): void;
}

const defaultDeps: EnvFileDeps = {
  readText: path => readFileSync(path, "utf8"),
  size: path => { try { const stat = statSync(path); return stat.isFile() ? stat.size : undefined; } catch { return undefined; } },
  env: process.env,
  err: text => process.stderr.write(text),
};

/** Splits repeated and comma-separated `--env-file` values into paths, dropping blanks. */
export function envFilePaths(values: readonly string[] | undefined): string[] {
  return (values ?? []).flatMap(value => value.split(",")).map(path => path.trim()).filter(Boolean);
}

/**
 * Checks every file first (so a typo in the second file loads nothing), then applies them in order.
 * Returns the names that were set; never the values.
 */
export function loadEnvFiles(paths: readonly string[], deps: EnvFileDeps = defaultDeps): string[] {
  for (const path of paths) {
    const size = deps.size(path);
    if (size === undefined) throw new UsageError(`--env-file: ${path} was not found or is not a file.`);
    if (size > MAX_ENV_FILE_BYTES) throw new UsageError(`--env-file: ${path} is larger than ${MAX_ENV_FILE_BYTES} bytes; is it a .env file?`);
  }
  const parsed = paths.map(path => ({ path, vars: parseEnv(deps.readText(path)) as Record<string, string> }));
  const names = new Set<string>();
  for (const { path, vars } of parsed) {
    const keys = Object.keys(vars);
    for (const key of keys) { deps.env[key] = vars[key]; names.add(key); }
    deps.err(`Loaded ${keys.length} variable${keys.length === 1 ? "" : "s"} from ${path}.\n`);
  }
  return [...names].sort();
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

/** Adds `--env-file` to a command and loads the files just before its action runs (once, also in --watch mode). */
export function addEnvFileOption(command: Command, deps: EnvFileDeps = defaultDeps): Command {
  return command
    .option("--env-file <path>", "Load variables from this .env file before running (repeatable or comma separated; later files override earlier ones and the shell). Values are never printed", collect)
    .hook("preAction", (_self, action) => {
      const paths = envFilePaths(action.opts<{ envFile?: string[] }>().envFile);
      if (paths.length) loadEnvFiles(paths, deps);
    });
}
