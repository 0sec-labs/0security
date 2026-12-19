/**
 * Orchestrator / case types for refutation-first formal verification.
 */
import type {
  FormalBackendId,
  FormalCounterexample,
  FormalReplayOutcome,
  FormalSolverStatus,
  FormalVerifyEvidence,
} from "../shared/formal-verify.js";
import type { ReplayFn } from "./replay-gate.js";
import type { RefinementHook } from "./refine.js";
import type { SolverQuery } from "./port.js";

export type FormalCaseKind = "smt" | "state-machine";

export interface FormalCase {
  id: string;
  title: string;
  description: string;
  kind: FormalCaseKind;
  /** Preferred backend; `auto` picks from available solvers. */
  backend: FormalBackendId | "auto";
  invariant: string;
  severity?: "critical" | "high" | "medium" | "low" | "info";
  category?: string;
  /** Build the initial solver query (may close over fixture options). */
  buildQuery(ctx: { timeoutMs: number; variant?: string }): SolverQuery;
  /** Replay the counterexample against real target code. */
  replay: ReplayFn;
  /** Optional refinement when replay is spurious. */
  refinement?: RefinementHook;
}

export interface FormalVerifyOptions {
  /** Restrict to these case ids when set. */
  caseIds?: string[];
  backend?: FormalBackendId | "auto";
  maxRefinements?: number;
  timeoutMs?: number;
  /** Wall-clock budget for the whole run. */
  budgetMs?: number;
  /** Target directory (fixture root or app). */
  targetDir: string;
  /** "vulnerable" | "patched" | custom. */
  variant?: string;
  /** Preloaded cases (tests / CLI target loader). */
  cases: FormalCase[];
  /** The cases are the bundled demo: they replay against example handlers, not the user's code. */
  demo?: boolean;
}

export interface FormalCaseResult {
  caseId: string;
  title: string;
  backend?: FormalBackendId;
  solverStatus: FormalSolverStatus;
  replayOutcome: FormalReplayOutcome;
  refinementIterations: number;
  durationMs: number;
  counterexample?: FormalCounterexample;
  evidence: FormalVerifyEvidence;
  /** Finding emitted only when replay_confirmed. */
  findingEmitted: boolean;
  detail?: string;
}

export interface FormalVerifyReport {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  targetDir: string;
  variant?: string;
  /** Set when the run used the bundled demo cases (example handlers shipped with 0). */
  demo?: boolean;
  solvers: Array<{ id: FormalBackendId; available: boolean; version?: string; detail?: string }>;
  results: FormalCaseResult[];
  findings: FormalVerifyEvidence[];
  summary: {
    cases: number;
    sat: number;
    unsat: number;
    /** A random simulator sampled traces and found no violation: not a proof, not counted in unsat. */
    sampled: number;
    confirmed: number;
    spurious: number;
    skipped: number;
  };
}
