/**
 * The operator's choices about extra entry-point matchers for a scan. They come from two command-line flags and nowhere else:
 * not from the scanned folder, not from a project or user configuration file, not from the environment. A change under review
 * must not be able to add matchers that change which code a scan looks at.
 */
import { loadMatcherFile, loadRepoMatchers, type InventoryOptions } from "@0/engine";
import { UsageError } from "./commands/output.js";

export interface MatcherFlags { matchers?: string | undefined; repoMatchers?: boolean | undefined }

/** Only the matcher flags of a scan's options. */
export const matcherFlags = (options: MatcherFlags): MatcherFlags => ({
  ...(options.matchers !== undefined ? { matchers: options.matchers } : {}),
  ...(options.repoMatchers ? { repoMatchers: true } : {}),
});

/** The inventory options for a scan: the files in scope and the matcher flags. */
export function inventoryOptions(scope: readonly string[] | undefined, flags: MatcherFlags = {}): InventoryOptions {
  return {
    ...(scope ? { only: new Set(scope) } : {}),
    ...(flags.matchers !== undefined ? { matchersFile: flags.matchers } : {}),
    ...(flags.repoMatchers ? { includeRepoMatchers: true } : {}),
  };
}

/**
 * Before any work starts, load the matcher files the flags name so a bad file is a usage error, not a failure halfway through.
 * `--repo-matchers` prints a warning: whoever can change the folder can change which code the scan looks at.
 */
export function checkMatchers(folder: string, flags: MatcherFlags, err: (text: string) => void): void {
  if (flags.matchers !== undefined) {
    try { loadMatcherFile(flags.matchers); } catch (error) { throw new UsageError(`--matchers ${flags.matchers}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  if (flags.repoMatchers) {
    err("warning: --repo-matchers reads .0/matchers.yaml from the folder being scanned. Whoever can change that folder (a pull request under review) can add matchers that decide which code the scan treats as an entry point. In CI keep the file in a trusted place and pass it with --matchers instead. Matchers from a file are bounded in number of units, line length and time, and cannot replace the built-in ones.");
    try { if (loadRepoMatchers(folder) === undefined) err("warning: --repo-matchers: no .0/matchers.{yaml,yml,json} was found in the scanned folder; only the built-in matchers are used"); }
    catch (error) { throw new UsageError(`--repo-matchers: ${error instanceof Error ? error.message : String(error)}`); }
  }
}
