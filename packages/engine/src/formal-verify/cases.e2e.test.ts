/**
 * End-to-end formal verification across security cases 1–7.
 * Real solvers run when installed; otherwise SMT/state cases that need them are skipped.
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { findingFromFormalEvidence } from "./findings.js";
import { BUILTIN_FORMAL_CASES, formalCasesById } from "./cases.js";
import { runFormalVerify } from "./orchestrator.js";
import { SolverRegistry } from "./registry.js";
import { parseZ3Output } from "./z3-parse.js";
import { Z3Backend } from "./z3-runner.js";
import { resolveSolverBinary } from "./capability.js";

const hasZ3 = !!resolveSolverBinary("z3") && spawnSync(resolveSolverBinary("z3")!, ["--version"], { encoding: "utf8" }).status === 0;
const hasQuint = !!resolveSolverBinary("quint");

describe("formal verify parsers (always)", () => {
  it("exposes all seven built-in scenario cases", () => {
    expect(BUILTIN_FORMAL_CASES.map((c) => c.id)).toEqual([
      "tenant-idor",
      "jwt-middleware",
      "billing-arithmetic",
      "path-traversal",
      "wallet-double-spend",
      "mfa-session",
      "spurious-refine",
    ]);
  });
});

describe.skipIf(!hasZ3)("formal verify Z3 cases (1–4, 7) with real z3", () => {
  const registry = new SolverRegistry();

  async function runVariant(variant: "vulnerable" | "patched", ids: string[]) {
    return runFormalVerify(
      {
        targetDir: process.cwd(),
        cases: formalCasesById(ids),
        variant,
        backend: "z3",
        timeoutMs: 20_000,
        maxRefinements: 3,
      },
      registry,
    );
  }

  it("case 1: tenant IDOR — vulnerable finds, patched UNSAT/0 findings", async () => {
    const vuln = await runVariant("vulnerable", ["tenant-idor"]);
    expect(vuln.summary.confirmed).toBe(1);
    expect(vuln.results[0]!.solverStatus).toBe("sat");
    expect(vuln.results[0]!.replayOutcome).toBe("replay_confirmed");
    const finding = findingFromFormalEvidence(vuln.results[0]!.evidence, formalCasesById(["tenant-idor"])[0]!, { demo: false });
    expect(finding?.formalVerify?.replayOutcome).toBe("replay_confirmed");

    const patched = await runVariant("patched", ["tenant-idor"]);
    expect(patched.summary.confirmed).toBe(0);
    expect(patched.results[0]!.solverStatus).toBe("unsat");
  }, 60_000);

  it("case 2: JWT middleware — vulnerable finds, patched 0 findings", async () => {
    const vuln = await runVariant("vulnerable", ["jwt-middleware"]);
    expect(vuln.summary.confirmed).toBe(1);
    const patched = await runVariant("patched", ["jwt-middleware"]);
    expect(patched.summary.confirmed).toBe(0);
    expect(patched.results[0]!.solverStatus).toBe("unsat");
  }, 60_000);

  it("case 3: billing arithmetic — vulnerable finds, patched 0 findings", async () => {
    const vuln = await runVariant("vulnerable", ["billing-arithmetic"]);
    expect(vuln.summary.confirmed).toBe(1);
    expect(vuln.results[0]!.counterexample && "assignments" in vuln.results[0]!.counterexample!).toBe(true);
    const patched = await runVariant("patched", ["billing-arithmetic"]);
    expect(patched.summary.confirmed).toBe(0);
  }, 60_000);

  it("case 4: path traversal — vulnerable finds, patched 0 findings", async () => {
    const vuln = await runVariant("vulnerable", ["path-traversal"]);
    expect(vuln.summary.confirmed).toBe(1);
    const patched = await runVariant("patched", ["path-traversal"]);
    expect(patched.summary.confirmed).toBe(0);
  }, 60_000);

  it("case 7: spurious counterexample rejected; refinement converges <=3", async () => {
    const report = await runVariant("vulnerable", ["spurious-refine"]);
    expect(report.summary.confirmed).toBe(0);
    expect(report.results[0]!.refinementIterations).toBeGreaterThanOrEqual(1);
    expect(report.results[0]!.refinementIterations).toBeLessThanOrEqual(3);
    // After refinement, expect UNSAT (or final spurious with no emit).
    expect(report.results[0]!.findingEmitted).toBe(false);
    expect(["unsat", "sat"]).toContain(report.results[0]!.solverStatus);
    if (report.results[0]!.solverStatus === "sat") {
      expect(report.results[0]!.replayOutcome).toBe("spurious_model_mismatch");
    }
  }, 60_000);

  it("Z3Backend probe works", async () => {
    const probe = await new Z3Backend().probe();
    expect(probe.available).toBe(true);
  });
});

describe.skipIf(!hasQuint)("formal verify Quint cases (5–6) with real quint", () => {
  const registry = new SolverRegistry();

  async function runVariant(variant: "vulnerable" | "patched", ids: string[]) {
    return runFormalVerify(
      {
        targetDir: process.cwd(),
        cases: formalCasesById(ids),
        variant,
        backend: "quint",
        timeoutMs: 45_000,
        maxRefinements: 3,
      },
      registry,
    );
  }

  it("case 5: wallet double-spend — vulnerable finds, patched 0 findings", async () => {
    const vuln = await runVariant("vulnerable", ["wallet-double-spend"]);
    expect(vuln.results[0]!.solverStatus).toBe("sat");
    expect(vuln.summary.confirmed).toBe(1);
    const patched = await runVariant("patched", ["wallet-double-spend"]);
    expect(patched.summary.confirmed).toBe(0);
    expect(patched.results[0]!.solverStatus).toBe("unsat");
  }, 120_000);

  it("case 6: MFA session bypass — vulnerable finds, patched 0 findings", async () => {
    const vuln = await runVariant("vulnerable", ["mfa-session"]);
    expect(vuln.results[0]!.solverStatus).toBe("sat");
    expect(vuln.summary.confirmed).toBe(1);
    const patched = await runVariant("patched", ["mfa-session"]);
    expect(patched.summary.confirmed).toBe(0);
    expect(patched.results[0]!.solverStatus).toBe("unsat");
  }, 120_000);
});

describe("formal verify mock-solver contracts (CI-safe)", () => {
  it("parseZ3Output never invents sat from empty", () => {
    expect(parseZ3Output("", false).status).toBe("error");
  });

  it("patched tenant SMT is unsat when z3 available (contract)", async () => {
    if (!hasZ3) return;
    const { tenantIsolationSmt } = await import("./z3-templates.js");
    const { source, getValues } = tenantIsolationSmt({ buggyAllow: false });
    const result = await new Z3Backend().check({ kind: "smt", source, timeoutMs: 10_000, getValues });
    expect(result.status).toBe("unsat");
  });
});
