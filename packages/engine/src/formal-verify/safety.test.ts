/**
 * Case 8 — Safety & edge cases with fake solvers (always run in CI).
 */
import { describe, expect, it } from "vitest";
import { runFormalVerify } from "./orchestrator.js";
import type { SolverBackend, SolverProbe, SolverQuery, SolverResult } from "./port.js";
import { SolverRegistry } from "./registry.js";
import type { FormalCase } from "./types.js";

class FakeBackend implements SolverBackend {
  readonly id;
  constructor(
    id: SolverBackend["id"],
    private readonly available: boolean,
    private readonly respond: (q: SolverQuery) => SolverResult,
  ) {
    this.id = id;
  }
  async probe(): Promise<SolverProbe> {
    return { id: this.id, available: this.available, detail: "fake" };
  }
  async check(query: SolverQuery): Promise<SolverResult> {
    return this.respond(query);
  }
}

function caseWith(respond: (q: SolverQuery) => SolverResult, replayOutcome: "replay_confirmed" | "spurious_model_mismatch" = "replay_confirmed"): FormalCase {
  return {
    id: "safety-case",
    title: "Safety",
    description: "edge",
    kind: "smt",
    backend: "z3",
    invariant: "inv",
    buildQuery: ({ timeoutMs }) => ({ kind: "smt", source: "(check-sat)", timeoutMs }),
    replay: async () => ({ outcome: replayOutcome, reason: "x" }),
  };
}

describe("formal verify safety (case 8)", () => {
  it("timeout never emits a finding", async () => {
    const registry = new SolverRegistry({
      z3: new FakeBackend("z3", true, () => ({
        status: "timeout",
        backend: "z3",
        durationMs: 1,
        detail: "timed out",
      })),
    });
    const report = await runFormalVerify(
      { targetDir: "/tmp", cases: [caseWith(() => ({ status: "timeout", backend: "z3", durationMs: 1 }))], variant: "vulnerable" },
      registry,
    );
    expect(report.summary.confirmed).toBe(0);
    expect(report.findings).toHaveLength(0);
    expect(report.results[0]!.solverStatus).toBe("timeout");
  });

  it("UNKNOWN never emits a finding", async () => {
    const registry = new SolverRegistry({
      z3: new FakeBackend("z3", true, () => ({ status: "unknown", backend: "z3", durationMs: 1 })),
    });
    const report = await runFormalVerify(
      { targetDir: "/tmp", cases: [caseWith(() => ({ status: "unknown", backend: "z3", durationMs: 1 }))], variant: "vulnerable" },
      registry,
    );
    expect(report.summary.confirmed).toBe(0);
  });

  it("missing solver returns clear diagnostic without crashing", async () => {
    const registry = new SolverRegistry({
      z3: new FakeBackend("z3", false, () => ({ status: "missing", backend: "z3", durationMs: 0 })),
    });
    const report = await runFormalVerify(
      { targetDir: "/tmp", cases: [caseWith(() => ({ status: "missing", backend: "z3", durationMs: 0 }))], variant: "vulnerable", backend: "z3" },
      registry,
    );
    expect(report.results[0]!.solverStatus).toBe("missing");
    expect(report.results[0]!.detail).toMatch(/not available/i);
    expect(report.summary.confirmed).toBe(0);
  });

  it("malformed SAT without counterexample does not emit", async () => {
    const registry = new SolverRegistry({
      z3: new FakeBackend("z3", true, () => ({ status: "sat", backend: "z3", durationMs: 1 })),
    });
    const report = await runFormalVerify(
      { targetDir: "/tmp", cases: [caseWith(() => ({ status: "sat", backend: "z3", durationMs: 1 }))], variant: "vulnerable" },
      registry,
    );
    expect(report.summary.confirmed).toBe(0);
    expect(report.results[0]!.evidence.reason).toMatch(/sat_without_counterexample/);
  });

  it("budget and iteration caps are enforced", async () => {
    let calls = 0;
    const registry = new SolverRegistry({
      z3: new FakeBackend("z3", true, () => {
        calls += 1;
        return {
          status: "sat",
          backend: "z3",
          durationMs: 1,
          witness: { backend: "z3", assignments: { x: calls } },
        };
      }),
    });
    const formalCase: FormalCase = {
      id: "refine-cap",
      title: "cap",
      description: "cap",
      kind: "smt",
      backend: "z3",
      invariant: "inv",
      buildQuery: ({ timeoutMs }) => ({ kind: "smt", source: "(check-sat)", timeoutMs }),
      replay: async () => ({ outcome: "spurious_model_mismatch", reason: "always_spurious" }),
      refinement: {
        refine({ query, iteration }) {
          if (iteration >= 10) return undefined;
          return query;
        },
      },
    };
    const report = await runFormalVerify(
      { targetDir: "/tmp", cases: [formalCase], maxRefinements: 2, variant: "vulnerable" },
      registry,
    );
    expect(report.summary.confirmed).toBe(0);
    expect(report.results[0]!.refinementIterations).toBeLessThanOrEqual(2);
    expect(calls).toBeLessThanOrEqual(3);
  });

  it("budget_exhausted skips remaining cases", async () => {
    const registry = new SolverRegistry({
      z3: new FakeBackend("z3", true, async () => {
        await new Promise((r) => setTimeout(r, 30));
        return { status: "unsat", backend: "z3", durationMs: 30 };
      }),
    });
    const mk = (id: string): FormalCase => ({
      id,
      title: id,
      description: id,
      kind: "smt",
      backend: "z3",
      invariant: "inv",
      buildQuery: ({ timeoutMs }) => ({ kind: "smt", source: "(check-sat)", timeoutMs }),
      replay: async () => ({ outcome: "not_attempted", reason: "n/a" }),
    });
    const report = await runFormalVerify(
      { targetDir: "/tmp", cases: [mk("a"), mk("b"), mk("c")], budgetMs: 1, variant: "vulnerable" },
      registry,
    );
    expect(report.results.some((r) => r.evidence.reason === "budget_exhausted")).toBe(true);
    expect(report.summary.confirmed).toBe(0);
  });
});
