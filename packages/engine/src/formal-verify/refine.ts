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

/** Append an SMT assertion to an existing SMT query. */
export function appendSmtAssertion(query: SolverQuery, assertion: string): SolverQuery | undefined {
  if (query.kind !== "smt") return undefined;
  const source = query.source.replace(
    /\(check-sat\)/,
    `(assert ${assertion})\n(check-sat)`,
  );
  if (source === query.source) {
    return { ...query, source: `${query.source.trimEnd()}\n(assert ${assertion})\n(check-sat)\n` };
  }
  return { ...query, source };
}

export const DEFAULT_MAX_REFINEMENTS = 3;
