import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import type { Command } from "commander";
import { UsageError } from "./output.js";

/** Collects repeatable and comma-separated `--env-file` paths, rejecting empty entries. */
export function collectEnvFiles(value: string, previous: string[] = []): string[] {
  const parts = value.split(",").map(part => part.trim());
  if (parts.some(part => part.length === 0)) {
    throw new UsageError("--env-file requires a non-empty file path.");
  }
  return [...previous, ...parts];
}

/** Attaches the repeatable, comma-separated `--env-file <path>` option to a command. */
export function addEnvFileOption(command: Command): Command {
  return command.option(
    "--env-file <path>",
    "Load environment variables from a .env file (repeatable, comma-separated; later files override earlier ones)",
    collectEnvFiles,
  );
}

/**
 * Loads explicit `--env-file` paths in order using Node's `util.parseEnv` and merges them on top
 * of `baseEnv` without mutating `baseEnv` or `process.env`. Never auto-loads `.env` when `paths` is empty,
 * and never includes file contents or variable values in errors.
 */
export function loadEnvFiles(paths: readonly string[] | undefined, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!paths || paths.length === 0) return baseEnv;
  const merged: NodeJS.ProcessEnv = { ...baseEnv };
  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    if (!trimmed) throw new UsageError("--env-file requires a non-empty file path.");
    let content: string;
    try {
      content = readFileSync(resolve(trimmed), "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      throw new UsageError(`Cannot read env file '${trimmed}'${code ? ` (${code})` : ""}.`);
    }
    const parsed = parseEnv(content);
    for (const [key, value] of Object.entries(parsed)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}
