/**
 * Refutation-first formal verification (Z3 SMT + Quint/TLC/Apalache + replay gate).
 */
export { probeAllSolvers, probeSolver, pickBackend, resolveSolverBinary } from "./capability.js";
export { Z3Backend } from "./z3-runner.js";
export { parseZ3Output, parseModelAssignments, parseSmtAtom } from "./z3-parse.js";
export {
  smtRefutationScript,
  tenantIsolationSmt,
  jwtMiddlewareSmt,
  billingArithmeticSmt,
  pathTraversalSmt,
} from "./z3-templates.js";
export { QuintBackend, TlcBackend, ApalacheBackend, QUINT_VERIFY_ENV, quintVerifyAllowed } from "./state-machine-runner.js";
export { parseStateMachineOutput, SAMPLED_NO_COUNTEREXAMPLE } from "./state-machine-parse.js";
export { runReplayGate } from "./replay-gate.js";
export type { ReplayFn, ReplayResult, ReplayContext } from "./replay-gate.js";
export { appendSmtAssertion, DEFAULT_MAX_REFINEMENTS } from "./refine.js";
export type { RefinementHook } from "./refine.js";
export { SolverRegistry } from "./registry.js";
export { runFormalVerify } from "./orchestrator.js";
export { BUILTIN_FORMAL_CASES, formalCasesById, formalSpecDirs, loadSpec } from "./cases.js";
export { loadFormalTarget, FormalTargetUnsupportedError, FORMAL_TARGET_UNSUPPORTED_MESSAGE } from "./load-target.js";
export type { LoadedFormalTarget } from "./load-target.js";
export { findingFromFormalEvidence } from "./findings.js";
export type { SolverBackend, SolverProbe, SolverQuery, SolverResult, SmtQuery, StateMachineQuery } from "./port.js";
export type { FormalCase, FormalCaseResult, FormalVerifyOptions, FormalVerifyReport, FormalCaseKind } from "./types.js";
