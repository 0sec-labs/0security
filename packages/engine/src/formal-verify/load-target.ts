/**
 * Load what `0 verify` runs.
 *
 * 0 cannot yet build formal models of, or replay counterexamples against, a user's own
 * code: every built-in case models and replays against example handlers bundled with 0.
 * So a target directory is refused, and the bundled cases run only as an explicit demo.
 */
import { resolve } from "node:path";
import { formalCasesById, BUILTIN_FORMAL_CASES } from "./cases.js";
import type { FormalCase } from "./types.js";

export interface LoadedFormalTarget {
  targetDir: string;
  /** Always true today: the cases are the bundled demo. */
  demo: true;
  cases: FormalCase[];
  variant?: string;
}

/** Raised when `0 verify` is pointed at code it has no model of. */
export class FormalTargetUnsupportedError extends Error {}

export const FORMAL_TARGET_UNSUPPORTED_MESSAGE =
  "0 verify cannot model your code yet: there is no formal target definition for this folder, so nothing was checked. " +
  "The built-in cases model and replay against example handlers shipped with 0, not your code. " +
  "Run `0security verify --demo` to see them.";

const VALID_FORMAL_VARIANTS = ["vulnerable", "patched"] as const;

export function loadFormalTarget(
  targetPath: string | undefined,
  options?: { caseIds?: string[]; variant?: string; demo?: boolean },
): LoadedFormalTarget {
  if (!options?.demo) throw new FormalTargetUnsupportedError(FORMAL_TARGET_UNSUPPORTED_MESSAGE);
  const variant = options.variant ?? "vulnerable";
  if (!(VALID_FORMAL_VARIANTS as readonly string[]).includes(variant)) {
    throw new Error(`unknown formal variant: ${variant} (expected one of: ${VALID_FORMAL_VARIANTS.join(", ")})`);
  }
  const targetDir = resolve(targetPath ?? ".");
  const caseIds = options.caseIds;
  const cases = caseIds?.length ? formalCasesById(caseIds) : BUILTIN_FORMAL_CASES;
  if (caseIds?.length && cases.length === 0) {
    throw new Error(`no formal cases matched: ${caseIds.join(", ")}`);
  }
  return { targetDir, demo: true, cases, variant };
}
