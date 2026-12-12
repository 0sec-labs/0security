/**
 * Lifecycle hooks for `redteam run --config` and `redteam evals`: the config's `hooks:` block plus `-x file:function`, called through the
 * script worker (engine script-worker/hooks.ts). A failing hook is a warning; with --strict it makes the exit code 2. Hooks run the
 * operator's own code with no sandbox, so they need --unsafe-no-isolation like script assertions do.
 */
import { HookConfigError, mergeHooks, type HooksConfig } from "@0/engine";
import { UsageError } from "./output.js";

export interface HookCliOptions {
  /** `-x file:function`, repeatable. */
  extension?: string[];
  /** A hook failure makes the exit code 2. */
  strict?: boolean;
}

/** The config's hooks followed by the -x ones; a bad -x value is a usage error. */
export function resolveHooks(config: HooksConfig | undefined, options: HookCliOptions): HooksConfig {
  try { return mergeHooks(config, options.extension ?? []); }
  catch (error) { if (error instanceof HookConfigError) throw new UsageError(error.message); throw error; }
}

export const HOOKS_WARNING = "warning: hooks run your own code on this machine with this user's access and are not sandboxed; they see a copy of the results and cannot change them.";

/** The exit code after hooks: with --strict, any failed hook turns it into 2. */
export function strictExit(code: number, failures: number, strict: boolean | undefined, err: (text: string) => void): number {
  if (!strict || !failures) return code;
  err(`--strict: ${failures} hook call(s) failed, so the exit code is 2.`);
  return 2;
}
