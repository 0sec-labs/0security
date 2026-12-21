/**
 * Bounded model-refinement loop. Spurious counterexamples can inject missing
 * constraints (up to maxRefinements) before the case is dropped.
 */
import type { SolverQuery } from "./port.js";

export interface RefinementHook {
  /**
   * Given a spurious counterexample's observations, return a refined query
   * (e.g. SMT with an extra assertion). Return undefined to stop refining.
   */
  refine(input: {
    query: SolverQuery;
    iteration: number;
    observations?: Record<string, unknown>;
    reason: string;
  }): SolverQuery | undefined;
}

const CHECK_SAT = "(check-sat)";

/** Find the first `(check-sat)` token outside SMT-LIB line comments and string literals. */
function findCheckSatIndex(source: string): number {
  let inString = false;
  let inComment = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (inComment) {
      if (ch === "\n") inComment = false;
      continue;
    }
    if (inString) {
      if (ch === '"') {
        if (source[i + 1] === '"') i += 1;
        else inString = false;
      }
      continue;
    }
    if (ch === ";") {
      inComment = true;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (source.startsWith(CHECK_SAT, i)) return i;
  }
  return -1;
}

/** Append an SMT assertion to an existing SMT query. */
export function appendSmtAssertion(query: SolverQuery, assertion: string): SolverQuery | undefined {
  if (query.kind !== "smt") return undefined;
  const idx = findCheckSatIndex(query.source);
  if (idx < 0) {
    return { ...query, source: `${query.source.trimEnd()}\n(assert ${assertion})\n${CHECK_SAT}\n` };
  }
  return {
    ...query,
    source: `${query.source.slice(0, idx)}(assert ${assertion})\n${query.source.slice(idx)}`,
  };
}

export const DEFAULT_MAX_REFINEMENTS = 3;
