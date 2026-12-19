/**
 * Mandatory replay & witness gate.
 *
 * Solver SAT models never emit findings. Only a successful replay against the
 * real unmodified target code yields `replay_confirmed`.
 */
import type {
  FormalCounterexample,
  FormalReplayOutcome,
} from "../shared/formal-verify.js";

export interface ReplayContext {
  caseId: string;
  invariant: string;
  /** Absolute path to the target under test (vulnerable or patched tree). */
  targetDir: string;
  /** Optional: "vulnerable" | "patched" fixture variant. */
  variant?: string;
}

export interface ReplayResult {
  outcome: FormalReplayOutcome;
  reason: string;
  detail?: string;
  /** Observed values from the real code, for refinement. */
  observations?: Record<string, unknown>;
}

/**
 * Replay a counterexample against real code. Implementations call the target
 * handlers/services directly (no LLM, no network required for unit fixtures).
 */
export type ReplayFn = (
  counterexample: FormalCounterexample,
  ctx: ReplayContext,
) => Promise<ReplayResult> | ReplayResult;

export async function runReplayGate(
  counterexample: FormalCounterexample,
  replay: ReplayFn,
  ctx: ReplayContext,
): Promise<ReplayResult> {
  try {
    const result = await replay(counterexample, ctx);
    if (result.outcome === "replay_confirmed" || result.outcome === "spurious_model_mismatch") {
      return result;
    }
    if (result.outcome === "replay_error") return result;
    return { outcome: "not_attempted", reason: result.reason || "replay returned not_attempted" };
  } catch (error) {
    return {
      outcome: "replay_error",
      reason: "replay_threw",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
