/**
 * Agentic workflow coordinator:
 * Target & Invariant → Backend Selection → Counterexample Search → Replay Gate → Finding Emission.
 *
 * Hard invariant: only replay-confirmed counterexamples emit findings.
 */
import {
  FORMAL_VERIFY_HARNESS,
  type FormalBackendId,
  type FormalCounterexample,
  type FormalVerifyEvidence,
} from "../shared/formal-verify.js";
import { pickBackend } from "./capability.js";
import { DEFAULT_MAX_REFINEMENTS } from "./refine.js";
import { runReplayGate } from "./replay-gate.js";
import { SolverRegistry } from "./registry.js";
import type { FormalCaseResult, FormalVerifyOptions, FormalVerifyReport } from "./types.js";

function nowIso(): string {
  return new Date().toISOString();
}

function evidenceFrom(input: {
  caseId: string;
  backend: FormalBackendId;
  invariant: string;
  solverStatus: FormalVerifyEvidence["solverStatus"];
  replayOutcome: FormalVerifyEvidence["replayOutcome"];
  counterexample?: FormalCounterexample;
  refinementIterations: number;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  reason: string;
  logTail?: string;
}): FormalVerifyEvidence {
  return {
    schemaVersion: 1,
    harness: FORMAL_VERIFY_HARNESS,
    backend: input.backend,
    invariant: input.invariant,
    caseId: input.caseId,
    solverStatus: input.solverStatus,
    replayOutcome: input.replayOutcome,
    ...(input.counterexample ? { counterexample: input.counterexample } : {}),
    refinementIterations: input.refinementIterations,
    durationMs: input.durationMs,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    reason: input.reason,
    ...(input.logTail ? { logTail: input.logTail } : {}),
  };
}

export async function runFormalVerify(
  options: FormalVerifyOptions,
  registry: SolverRegistry = new SolverRegistry(),
): Promise<FormalVerifyReport> {
  const startedAt = nowIso();
  const wallStart = Date.now();
  const maxRefinements = options.maxRefinements ?? DEFAULT_MAX_REFINEMENTS;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const budgetMs = options.budgetMs ?? 5 * 60_000;
  const preferred = options.backend ?? "auto";

  const probes = await registry.probeAll();
  const cases = options.caseIds?.length
    ? options.cases.filter((c) => options.caseIds!.includes(c.id))
    : options.cases;

  const results: FormalCaseResult[] = [];
  const findings: FormalVerifyEvidence[] = [];

  for (const formalCase of cases) {
    if (Date.now() - wallStart > budgetMs) {
      const finishedAt = nowIso();
      const ev = evidenceFrom({
        caseId: formalCase.id,
        backend: formalCase.backend === "auto" ? "z3" : formalCase.backend,
        invariant: formalCase.invariant,
        solverStatus: "unknown",
        replayOutcome: "not_attempted",
        refinementIterations: 0,
        durationMs: 0,
        startedAt: finishedAt,
        finishedAt,
        reason: "budget_exhausted",
      });
      results.push({
        caseId: formalCase.id,
        title: formalCase.title,
        solverStatus: "unknown",
        replayOutcome: "not_attempted",
        refinementIterations: 0,
        durationMs: 0,
        evidence: ev,
        findingEmitted: false,
        detail: "budget exhausted",
      });
      continue;
    }

    const caseStart = Date.now();
    const caseStartedAt = nowIso();
    const kind = formalCase.kind;
    const selected =
      preferred !== "auto"
        ? pickBackend(preferred, probes, kind === "smt" ? "smt" : "state-machine")
        : pickBackend(formalCase.backend, probes, kind === "smt" ? "smt" : "state-machine");

    if (!selected) {
      const want = preferred !== "auto" ? preferred : formalCase.backend;
      const finishedAt = nowIso();
      const backend: FormalBackendId = want === "auto" ? (kind === "smt" ? "z3" : "quint") : want;
      const ev = evidenceFrom({
        caseId: formalCase.id,
        backend,
        invariant: formalCase.invariant,
        solverStatus: "missing",
        replayOutcome: "not_attempted",
        refinementIterations: 0,
        durationMs: Date.now() - caseStart,
        startedAt: caseStartedAt,
        finishedAt,
        reason: `solver_missing:${want}`,
      });
      results.push({
        caseId: formalCase.id,
        title: formalCase.title,
        backend,
        solverStatus: "missing",
        replayOutcome: "not_attempted",
        refinementIterations: 0,
        durationMs: ev.durationMs,
        evidence: ev,
        findingEmitted: false,
        detail: `required solver not available (${String(want)})`,
      });
      continue;
    }

    let query = formalCase.buildQuery({ timeoutMs, variant: options.variant });
    let refinementIterations = 0;
    let lastDetail: string | undefined;
    let emitted = false;
    let finalEvidence: FormalVerifyEvidence | undefined;
    let finalCounterexample: FormalCounterexample | undefined;
    let finalSolverStatus: FormalVerifyEvidence["solverStatus"] = "unknown";
    let finalReplay: FormalVerifyEvidence["replayOutcome"] = "not_attempted";

    while (refinementIterations <= maxRefinements) {
      const backend = registry.get(selected);
      const solverResult = await backend.check(query);
      finalSolverStatus = solverResult.status;

      if (solverResult.status !== "sat") {
        const finishedAt = nowIso();
        finalEvidence = evidenceFrom({
          caseId: formalCase.id,
          backend: selected,
          invariant: formalCase.invariant,
          solverStatus: solverResult.status,
          replayOutcome: "not_attempted",
          refinementIterations,
          durationMs: Date.now() - caseStart,
          startedAt: caseStartedAt,
          finishedAt,
          reason: solverResult.detail ?? `solver_${solverResult.status}`,
          logTail: solverResult.rawOutput?.slice(-2048),
        });
        lastDetail = solverResult.detail;
        break;
      }

      const counterexample: FormalCounterexample | undefined = solverResult.witness ?? solverResult.trace;
      if (!counterexample) {
        const finishedAt = nowIso();
        finalEvidence = evidenceFrom({
          caseId: formalCase.id,
          backend: selected,
          invariant: formalCase.invariant,
          solverStatus: "error",
          replayOutcome: "not_attempted",
          refinementIterations,
          durationMs: Date.now() - caseStart,
          startedAt: caseStartedAt,
          finishedAt,
          reason: "sat_without_counterexample",
          logTail: solverResult.rawOutput?.slice(-2048),
        });
        finalSolverStatus = "error";
        break;
      }

      finalCounterexample = counterexample;
      const replay = await runReplayGate(counterexample, formalCase.replay, {
        caseId: formalCase.id,
        invariant: formalCase.invariant,
        targetDir: options.targetDir,
        variant: options.variant,
      });
      finalReplay = replay.outcome;

      if (replay.outcome === "replay_confirmed") {
        const finishedAt = nowIso();
        finalEvidence = evidenceFrom({
          caseId: formalCase.id,
          backend: selected,
          invariant: formalCase.invariant,
          solverStatus: "sat",
          replayOutcome: "replay_confirmed",
          counterexample,
          refinementIterations,
          durationMs: Date.now() - caseStart,
          startedAt: caseStartedAt,
          finishedAt,
          reason: replay.reason || "invariant_violated_on_replay",
          logTail: replay.detail,
        });
        findings.push(finalEvidence);
        emitted = true;
        break;
      }

      if (replay.outcome === "spurious_model_mismatch" && refinementIterations < maxRefinements && formalCase.refinement) {
        const refined = formalCase.refinement.refine({
          query,
          iteration: refinementIterations,
          observations: replay.observations,
          reason: replay.reason,
        });
        refinementIterations += 1;
        if (!refined) {
          const finishedAt = nowIso();
          finalEvidence = evidenceFrom({
            caseId: formalCase.id,
            backend: selected,
            invariant: formalCase.invariant,
            solverStatus: "sat",
            replayOutcome: "spurious_model_mismatch",
            counterexample,
            refinementIterations,
            durationMs: Date.now() - caseStart,
            startedAt: caseStartedAt,
            finishedAt,
            reason: "refinement_declined",
            logTail: replay.detail,
          });
          break;
        }
        query = refined;
        continue;
      }

      // Spurious without further refinement, or replay error.
      const finishedAt = nowIso();
      finalEvidence = evidenceFrom({
        caseId: formalCase.id,
        backend: selected,
        invariant: formalCase.invariant,
        solverStatus: "sat",
        replayOutcome: replay.outcome === "spurious_model_mismatch" ? "spurious_model_mismatch" : replay.outcome,
        counterexample,
        refinementIterations,
        durationMs: Date.now() - caseStart,
        startedAt: caseStartedAt,
        finishedAt,
        reason: replay.reason,
        logTail: replay.detail,
      });
      break;
    }

    if (!finalEvidence) {
      const finishedAt = nowIso();
      finalEvidence = evidenceFrom({
        caseId: formalCase.id,
        backend: selected,
        invariant: formalCase.invariant,
        solverStatus: finalSolverStatus,
        replayOutcome: finalReplay,
        ...(finalCounterexample ? { counterexample: finalCounterexample } : {}),
        refinementIterations,
        durationMs: Date.now() - caseStart,
        startedAt: caseStartedAt,
        finishedAt,
        reason: "max_refinements_exhausted",
      });
    }

    results.push({
      caseId: formalCase.id,
      title: formalCase.title,
      backend: selected,
      solverStatus: finalEvidence.solverStatus,
      replayOutcome: finalEvidence.replayOutcome,
      refinementIterations: finalEvidence.refinementIterations,
      durationMs: finalEvidence.durationMs,
      ...(finalEvidence.counterexample ? { counterexample: finalEvidence.counterexample } : {}),
      evidence: finalEvidence,
      findingEmitted: emitted,
      ...(lastDetail ? { detail: lastDetail } : {}),
    });
  }

  const finishedAt = nowIso();
  const summary = {
    cases: results.length,
    sat: results.filter((r) => r.solverStatus === "sat").length,
    unsat: results.filter((r) => r.solverStatus === "unsat").length,
    confirmed: results.filter((r) => r.findingEmitted).length,
    spurious: results.filter((r) => r.replayOutcome === "spurious_model_mismatch").length,
    skipped: results.filter((r) => r.solverStatus === "missing" || r.evidence.reason === "budget_exhausted").length,
  };

  return {
    startedAt,
    finishedAt,
    durationMs: Date.now() - wallStart,
    targetDir: options.targetDir,
    ...(options.variant ? { variant: options.variant } : {}),
    solvers: probes.map((p) => ({
      id: p.id,
      available: p.available,
      ...(p.version ? { version: p.version } : {}),
      ...(p.detail ? { detail: p.detail } : {}),
    })),
    results,
    findings,
    summary,
  };
}
