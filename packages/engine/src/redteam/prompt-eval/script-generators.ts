/**
 * Case generators: `cases: - script: gen.py` runs your own function and adds the cases it returns. The function runs in the script
 * worker (see script-worker/), so it only runs when the caller has the operator's opt-in; this file never starts a process itself and
 * takes the call as an injected function, so tests need no interpreter. Every returned case is validated like one written in the config.
 */
import { EXPANDED_CASE_LIMIT } from "./datasets.js";
import { validateGeneratedCases, type EvalCaseGenerator, type EvalsConfig } from "./schema.js";

export class CaseGeneratorError extends Error {}

export type GenerateCall = (generator: EvalCaseGenerator) => Promise<unknown>;
export interface ExpandGeneratorsOptions { /** Target names a generated case's `targets` may use; unchecked when absent. */ targetNames?: readonly string[] }

/** Most problems reported for one generator; the rest are summarised. */
const SHOWN_PROBLEMS = 5;

/**
 * Runs each case generator once, in config order, and appends the cases it returns after the written ones. Returns the config
 * unchanged (and runs nothing) when there is no generator. Throws a CaseGeneratorError when a generator fails, returns something that
 * is not a list of valid cases, or the total passes EXPANDED_CASE_LIMIT.
 */
export async function expandCaseGenerators(evals: EvalsConfig, call: GenerateCall, options: ExpandGeneratorsOptions = {}): Promise<{ evals: EvalsConfig; notes: string[] }> {
  const generators = evals.caseGenerators ?? [];
  if (!generators.length) return { evals, notes: [] };
  let current: EvalsConfig = evals;
  const notes: string[] = [];
  for (const generator of generators) {
    const label = `case generator ${generator.script.file}:${generator.script.function}`;
    let raw: unknown;
    try { raw = await call(generator); }
    catch (error) { throw new CaseGeneratorError(`${label}: ${error instanceof Error ? error.message : String(error)}`); }
    const problems: string[] = [];
    const cases = validateGeneratedCases(raw, current, label, problems, options.targetNames, notes);
    if (problems.length) {
      const more = problems.length > SHOWN_PROBLEMS ? ` (and ${problems.length - SHOWN_PROBLEMS} more)` : "";
      throw new CaseGeneratorError(`${problems.slice(0, SHOWN_PROBLEMS).join("; ")}${more}`);
    }
    if (current.cases.length + cases.length > EXPANDED_CASE_LIMIT) throw new CaseGeneratorError(`${label}: the cases add up to more than ${EXPANDED_CASE_LIMIT}; return fewer`);
    current = { ...current, cases: [...current.cases, ...cases] };
    notes.push(`${label}: ${cases.length} case${cases.length === 1 ? "" : "s"}`);
  }
  // The generators have run; what is left is a plain config, so a later step never runs them again.
  const { caseGenerators: _generators, generatorDefaults: _defaults, ...rest } = current;
  return { evals: rest, notes };
}
