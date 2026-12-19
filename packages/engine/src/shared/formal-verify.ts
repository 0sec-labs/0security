/**
 * Refutation-first formal verification: pure evidence model and claim gate.
 *
 * A solver SAT model / counterexample trace is never a finding by itself.
 * Only the harness may emit `replay_confirmed` after the witness reproduced
 * against the real unmodified target code. Timeouts, UNKNOWN, UNSAT, and
 * spurious model mismatches never become findings.
 */
export const FORMAL_VERIFY_HARNESS = "0security-formal-verify/1";

export const FORMAL_BACKENDS = ["z3", "quint", "tlc", "apalache"] as const;
export type FormalBackendId = (typeof FORMAL_BACKENDS)[number];

export const FORMAL_SOLVER_STATUSES = ["sat", "unsat", "unknown", "timeout", "error", "missing"] as const;
export type FormalSolverStatus = (typeof FORMAL_SOLVER_STATUSES)[number];

export const FORMAL_REPLAY_OUTCOMES = [
  "replay_confirmed",
  "spurious_model_mismatch",
  "replay_error",
  "not_attempted",
] as const;
export type FormalReplayOutcome = (typeof FORMAL_REPLAY_OUTCOMES)[number];

/** Concrete SMT assignment for a single-step refutation. */
export interface CounterexampleWitness {
  backend: "z3";
  assignments: Record<string, string | number | boolean>;
  rawModel?: string;
}

/** Ordered multi-step action/state trace from a state-machine checker. */
export interface CounterexampleTrace {
  backend: "quint" | "tlc" | "apalache";
  invariant: string;
  steps: Array<{ action?: string; state: Record<string, unknown> }>;
  rawTrace?: string;
}

export type FormalCounterexample = CounterexampleWitness | CounterexampleTrace;

/** Harness-written evidence attached to a finding. Only `replay_confirmed` may emit. */
export interface FormalVerifyEvidence {
  schemaVersion: 1;
  harness: typeof FORMAL_VERIFY_HARNESS;
  backend: FormalBackendId;
  invariant: string;
  caseId: string;
  solverStatus: FormalSolverStatus;
  replayOutcome: FormalReplayOutcome;
  /** Present when the solver returned SAT with a concrete witness/trace. */
  counterexample?: FormalCounterexample;
  refinementIterations: number;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  /** Short machine-readable cause. */
  reason: string;
  logTail?: string;
}

const LOG_LIMIT = 2048;

function isoMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : t;
}

function parseWitness(value: unknown): CounterexampleWitness | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const w = value as Record<string, unknown>;
  if (w.backend !== "z3" || !w.assignments || typeof w.assignments !== "object" || Array.isArray(w.assignments)) return undefined;
  return {
    backend: "z3",
    assignments: w.assignments as Record<string, string | number | boolean>,
    ...(typeof w.rawModel === "string" ? { rawModel: w.rawModel.slice(0, LOG_LIMIT) } : {}),
  };
}

function parseTrace(value: unknown): CounterexampleTrace | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const t = value as Record<string, unknown>;
  if (t.backend !== "quint" && t.backend !== "tlc" && t.backend !== "apalache") return undefined;
  if (typeof t.invariant !== "string" || !Array.isArray(t.steps)) return undefined;
  return {
    backend: t.backend,
    invariant: t.invariant,
    steps: t.steps as CounterexampleTrace["steps"],
    ...(typeof t.rawTrace === "string" ? { rawTrace: t.rawTrace.slice(0, LOG_LIMIT) } : {}),
  };
}

/**
 * Refuse incomplete or forged positive records. `replay_confirmed` needs a
 * harness id, a counterexample, and matching timestamps.
 */
export function parseFormalVerifyEvidence(value: unknown): FormalVerifyEvidence | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  if (r.schemaVersion !== 1 || r.harness !== FORMAL_VERIFY_HARNESS) return undefined;
  if (!(FORMAL_BACKENDS as readonly string[]).includes(String(r.backend))) return undefined;
  if (!(FORMAL_SOLVER_STATUSES as readonly string[]).includes(String(r.solverStatus))) return undefined;
  if (!(FORMAL_REPLAY_OUTCOMES as readonly string[]).includes(String(r.replayOutcome))) return undefined;
  if (typeof r.invariant !== "string" || typeof r.caseId !== "string" || typeof r.reason !== "string") return undefined;
  if (typeof r.refinementIterations !== "number" || typeof r.durationMs !== "number") return undefined;
  const start = isoMs(r.startedAt);
  const end = isoMs(r.finishedAt);
  if (start === undefined || end === undefined || end < start) return undefined;

  let counterexample: FormalCounterexample | undefined;
  if (r.counterexample !== undefined) {
    counterexample = parseWitness(r.counterexample) ?? parseTrace(r.counterexample);
    if (!counterexample) return undefined;
  }

  if (r.replayOutcome === "replay_confirmed" && !counterexample) return undefined;

  return {
    schemaVersion: 1,
    harness: FORMAL_VERIFY_HARNESS,
    backend: r.backend as FormalBackendId,
    invariant: r.invariant,
    caseId: r.caseId,
    solverStatus: r.solverStatus as FormalSolverStatus,
    replayOutcome: r.replayOutcome as FormalReplayOutcome,
    ...(counterexample ? { counterexample } : {}),
    refinementIterations: r.refinementIterations,
    durationMs: r.durationMs,
    startedAt: r.startedAt as string,
    finishedAt: r.finishedAt as string,
    reason: r.reason,
    ...(typeof r.logTail === "string"
      ? { logTail: r.logTail.length > LOG_LIMIT ? r.logTail.slice(r.logTail.length - LOG_LIMIT) : r.logTail }
      : {}),
  };
}

/** True only when the harness confirmed a replay against real code. */
export function isFormalFinding(evidence: FormalVerifyEvidence | undefined): boolean {
  return evidence?.replayOutcome === "replay_confirmed" && evidence.solverStatus === "sat";
}

export function formalVerifyLine(evidence: FormalVerifyEvidence): string {
  if (evidence.replayOutcome === "replay_confirmed") {
    return `Formal verify: replay-confirmed counterexample (${evidence.backend}, invariant ${evidence.invariant}).`;
  }
  if (evidence.replayOutcome === "spurious_model_mismatch") {
    return `Formal verify: spurious model mismatch dropped (${evidence.backend}); no finding.`;
  }
  if (evidence.solverStatus === "unsat") {
    return `Formal verify: UNSAT for ${evidence.invariant}; no finding.`;
  }
  if (evidence.reason === "no-counterexample-found (sampled)") {
    return `Formal verify: no counterexample found in sampled traces for ${evidence.invariant} (sampled, not a proof); no finding.`;
  }
  if (evidence.reason === "budget_exhausted") {
    return `Formal verify: budget exhausted before ${evidence.invariant} was checked; no finding.`;
  }
  if (evidence.solverStatus === "timeout" || evidence.solverStatus === "unknown") {
    return `Formal verify: ${evidence.solverStatus} for ${evidence.invariant}; no finding.`;
  }
  if (evidence.solverStatus === "missing") {
    return `Formal verify: solver ${evidence.backend} not available; no finding.`;
  }
  return `Formal verify: ${evidence.reason}; no finding.`;
}
