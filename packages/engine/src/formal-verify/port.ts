/**
 * Solver backend port: adapters implement this; the orchestrator never shells
 * out directly. Fake backends implement the same interface in tests.
 */
import type {
  CounterexampleTrace,
  CounterexampleWitness,
  FormalBackendId,
  FormalSolverStatus,
} from "../shared/formal-verify.js";

export interface SolverProbe {
  id: FormalBackendId;
  available: boolean;
  version?: string;
  detail?: string;
}

export interface SmtQuery {
  kind: "smt";
  /** SMT-LIB2 source. */
  source: string;
  timeoutMs: number;
  /** Variables to request via get-value when sat. */
  getValues?: string[];
}

export interface StateMachineQuery {
  kind: "state-machine";
  /** Path to .qnt or .tla spec, or inline source when `inline` is set. */
  specPath?: string;
  inline?: string;
  /** Invariant / temporal property name to check. */
  invariant: string;
  timeoutMs: number;
  /** Max steps for simulators. */
  maxSteps?: number;
}

export type SolverQuery = SmtQuery | StateMachineQuery;

export interface SolverResult {
  status: FormalSolverStatus;
  backend: FormalBackendId;
  durationMs: number;
  witness?: CounterexampleWitness;
  trace?: CounterexampleTrace;
  rawOutput?: string;
  detail?: string;
}

export interface SolverBackend {
  readonly id: FormalBackendId;
  probe(): Promise<SolverProbe>;
  check(query: SolverQuery): Promise<SolverResult>;
}
