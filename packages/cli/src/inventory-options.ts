/**
 * The operator's choices about extra entry-point matchers for a scan. They come from two command-line flags and nowhere else:
 * not from the scanned folder, not from a project or user configuration file, not from the environment. A change under review
 * must not be able to add matchers that change which code a scan looks at.
 */
import { readFileSync } from "node:fs";
import { loadMatcherFile, loadRepoMatchers, type InventoryOptions } from "@0/engine";
import { UsageError } from "./commands/output.js";

export interface MatcherFlags {
  matchers?: string | undefined; repoMatchers?: boolean | undefined;
  /** Files per "other files" group (`--other-group-size`); unset keeps the default of 25. */
  otherGroupSize?: number | undefined;
}

/** Files in one group of source files that hold no entry point, unless `--other-group-size` says otherwise. */
export const DEFAULT_OTHER_GROUP_SIZE = 25;
export const MIN_OTHER_GROUP_SIZE = 5;
/** A batch prompt names at most 40 files of one unit (MAX_BATCH_FILES_LISTED in the engine), so a group never holds more. */
export const MAX_OTHER_GROUP_SIZE = 40;

/** The `--other-group-size` value as a number, or undefined when the flag is absent. Throws UsageError outside 5 to 40. */
export function parseOtherGroupSize(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const size = typeof value === "number" ? value : /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  if (!Number.isInteger(size) || size < MIN_OTHER_GROUP_SIZE || size > MAX_OTHER_GROUP_SIZE) {
    throw new UsageError(`--other-group-size must be a whole number from ${MIN_OTHER_GROUP_SIZE} to ${MAX_OTHER_GROUP_SIZE}.`);
  }
  return size;
}

/** Check `--other-group-size` before any work starts. A resume continues the units the scan saved, so a new size is refused there. */
export function checkOtherGroupSize(value: string | undefined, resuming: boolean): void {
  parseOtherGroupSize(value);
  if (value !== undefined && resuming) throw new UsageError("--other-group-size applies to a new scan; --resume continues the groups the scan was planned with. Drop one of them.");
}

/** Only the inventory flags of a scan's options: the matcher flags and the other-files group size. */
export const matcherFlags = (options: Omit<MatcherFlags, "otherGroupSize"> & { otherGroupSize?: string | number | undefined }): MatcherFlags => {
  const otherGroupSize = parseOtherGroupSize(options.otherGroupSize);
  return {
    ...(options.matchers !== undefined ? { matchers: options.matchers } : {}),
    ...(options.repoMatchers ? { repoMatchers: true } : {}),
    ...(otherGroupSize !== undefined ? { otherGroupSize } : {}),
  };
};

/** The inventory options for a scan: the files in scope, the matcher flags and the other-files group size. */
export function inventoryOptions(scope: readonly string[] | undefined, flags: MatcherFlags = {}): InventoryOptions {
  return {
    ...(scope ? { only: new Set(scope) } : {}),
    ...(flags.matchers !== undefined ? { matchersFile: flags.matchers } : {}),
    ...(flags.repoMatchers ? { includeRepoMatchers: true } : {}),
    ...(flags.otherGroupSize !== undefined ? { otherChunk: flags.otherGroupSize } : {}),
  };
}

/**
 * Before any work starts, load the matcher files the flags name so a bad file is a usage error, not a failure halfway through.
 * `--repo-matchers` prints a warning: whoever can change the folder can change which code the scan looks at.
 */
export function checkMatchers(folder: string, flags: Pick<MatcherFlags, "matchers" | "repoMatchers">, err: (text: string) => void): void {
  if (flags.matchers !== undefined) {
    try { loadMatcherFile(flags.matchers); } catch (error) { throw new UsageError(`matchers file ${flags.matchers}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  if (flags.repoMatchers) {
    err("warning: --repo-matchers reads .0/matchers.yaml from the folder being scanned. Whoever can change that folder (a pull request under review) can add matchers that decide which code the scan treats as an entry point. In CI keep the file in a trusted place and pass it with --matchers instead. Matchers from a file are bounded in number of units, line length and time, and cannot replace the built-in ones.");
    try { if (loadRepoMatchers(folder) === undefined) err("warning: --repo-matchers: no .0/matchers.{yaml,yml,json} was found in the scanned folder; only the built-in matchers are used"); }
    catch (error) { throw new UsageError(`--repo-matchers: ${error instanceof Error ? error.message : String(error)}`); }
  }
}

/** The most files `--only-files` takes: a list is a hand-made scope, not a way to name a whole repository. */
const MAX_ONLY_FILES = 5000;

export function readOnlyFiles(list: string): string[] {
  let text: string;
  try { text = readFileSync(list, "utf8"); } catch { throw new UsageError(`--only-files ${list}: the list cannot be read.`); }
  const files = [...new Set(text.split("\n").map(line => line.trim().replace(/^\.\//, "")).filter(line => line && !line.startsWith("#")))];
  if (!files.length) throw new UsageError(`--only-files ${list}: the list names no file.`);
  if (files.length > MAX_ONLY_FILES) throw new UsageError(`--only-files takes at most ${MAX_ONLY_FILES} files.`);
  const bad = files.find(file => file.startsWith("/") || file.includes("\\") || file.split("/").includes(".."));
  if (bad) throw new UsageError(`--only-files: '${bad}' is not a path inside the folder (use paths relative to it, with forward slashes).`);
  return files;
}

/**
 * The files a scan is limited to: the ones that differ from `--diff <ref>`, or the ones `--only-files <list>` names (one
 * path per line relative to the folder, blank lines and `#` lines ignored). Undefined when neither is given.
 * The list is read from the operator's own file, never from the scanned folder; paths that leave the folder are refused.
 */
export async function scanScope(folder: string, label: string, options: { diff?: string | undefined; onlyFiles?: string | undefined }, diffFiles: (folder: string, ref: string) => Promise<string[]>): Promise<string[] | undefined> {
  if (options.onlyFiles !== undefined) {
    if (options.diff) throw new UsageError("--only-files and --diff both limit the scan to some files; use one.");
    return readOnlyFiles(options.onlyFiles);
  }
  if (!options.diff) return undefined;
  const snapshotPaths = folder === "/workspace" ? (await import("./workbench-pinned-source.js")).workbenchDiffPaths(folder, options.diff) : undefined;
  if (snapshotPaths) return snapshotPaths;
  try { return await diffFiles(folder, options.diff); }
  catch { throw new UsageError(`'${options.diff}' is not a git ref in ${label}, or the folder is not a git work tree.`); }
}
