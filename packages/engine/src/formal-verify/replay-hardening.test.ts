/**
 * Review fixes: no substituted replays, demo-only targets, spec loading, budgets,
 * sampled results and the opt-in for `quint verify`. Runs without any solver installed.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CounterexampleTrace, CounterexampleWitness } from "../shared/formal-verify.js";
import { formalVerifyLine } from "../shared/formal-verify.js";
import { formalCasesById, loadSpec } from "./cases.js";
import { findingFromFormalEvidence } from "./findings.js";
import { FormalTargetUnsupportedError, loadFormalTarget } from "./load-target.js";
import { runFormalVerify } from "./orchestrator.js";
import type { SolverBackend, SolverProbe, SolverQuery, SolverResult } from "./port.js";
import { SolverRegistry } from "./registry.js";
import { parseStateMachineOutput, SAMPLED_NO_COUNTEREXAMPLE } from "./state-machine-parse.js";
import { QuintBackend, QUINT_VERIFY_ENV } from "./state-machine-runner.js";
import type { FormalCase } from "./types.js";

const ctx = (caseId: string, variant = "vulnerable") => ({ caseId, invariant: "inv", targetDir: "/tmp", variant });
const one = (id: string) => formalCasesById([id])[0]!;
const witness = (assignments: CounterexampleWitness["assignments"]): CounterexampleWitness => ({ backend: "z3", assignments });
const trace = (steps: CounterexampleTrace["steps"]): CounterexampleTrace => ({ backend: "quint", invariant: "inv", steps });

class FakeBackend implements SolverBackend {
  constructor(
    readonly id: SolverBackend["id"],
    private readonly respond: (q: SolverQuery) => Promise<SolverResult> | SolverResult,
  ) {}
  async probe(): Promise<SolverProbe> {
    return { id: this.id, available: true, detail: "fake" };
  }
  async check(query: SolverQuery): Promise<SolverResult> {
    return this.respond(query);
  }
}

function smtCase(id: string, overrides: Partial<FormalCase> = {}): FormalCase {
  return {
    id,
    title: id,
    description: id,
    kind: "smt",
    backend: "z3",
    invariant: "inv",
    buildQuery: ({ timeoutMs }) => ({ kind: "smt", source: "(check-sat)", timeoutMs }),
    replay: async () => ({ outcome: "replay_confirmed", reason: "x" }),
    ...overrides,
  };
}

describe("replay never substitutes a violating input", () => {
  it("path traversal: a witness without `normalized` is a replay error", async () => {
    const r = await one("path-traversal").replay(witness({ raw: "p_safe" }), ctx("path-traversal"));
    expect(r.outcome).toBe("replay_error");
    expect(r.reason).toBe("witness_missing_values");
  });

  it("path traversal: a safe witness is not turned into the escape path", async () => {
    const r = await one("path-traversal").replay(witness({ raw: "p_safe", normalized: "p_safe" }), ctx("path-traversal"));
    expect(r.outcome).toBe("spurious_model_mismatch");
  });

  it("path traversal: the solver's (raw, normalized) pair replays on the vulnerable handler", async () => {
    const r = await one("path-traversal").replay(witness({ raw: "p_safe", normalized: "p_escape" }), ctx("path-traversal"));
    expect(r.outcome).toBe("replay_confirmed");
    expect(r.observations?.raw).toBe("/safe/../secret/key");
  });

  it("tenant IDOR: missing assignments are not defaulted", async () => {
    const r = await one("tenant-idor").replay(witness({ role: "member" }), ctx("tenant-idor"));
    expect(r.outcome).toBe("replay_error");
  });

  it("wallet: a trace with no steps is a replay error, not a confirmed double-redeem", async () => {
    const r = await one("wallet-double-spend").replay(trace([]), ctx("wallet-double-spend"));
    expect(r.outcome).toBe("replay_error");
    expect(r.reason).toBe("trace_without_replayable_steps");
  });

  it("wallet: one redeem is replayed as one redeem (no padding to two)", async () => {
    const r = await one("wallet-double-spend").replay(
      trace([{ action: "init", state: {} }, { action: "redeem", state: {} }]),
      ctx("wallet-double-spend"),
    );
    expect(r.outcome).toBe("spurious_model_mismatch");
  });

  it("wallet: an unknown action name is a replay error", async () => {
    const r = await one("wallet-double-spend").replay(trace([{ action: "teleport", state: {} }]), ctx("wallet-double-spend"));
    expect(r.outcome).toBe("replay_error");
    expect(r.reason).toBe("unknown_trace_action");
  });

  it("wallet: a real double-redeem trace replays", async () => {
    const r = await one("wallet-double-spend").replay(
      trace([{ action: "redeem", state: {} }, { action: "redeem", state: {} }]),
      ctx("wallet-double-spend"),
    );
    expect(r.outcome).toBe("replay_confirmed");
  });

  it("mfa: a trace without open_session is not replaced by password+open_session", async () => {
    const r = await one("mfa-session").replay(trace([{ action: "password", state: {} }]), ctx("mfa-session"));
    expect(r.outcome).toBe("spurious_model_mismatch");
    const empty = await one("mfa-session").replay(trace([{ state: { note: "x" } }]), ctx("mfa-session"));
    expect(empty.outcome).toBe("replay_error");
  });
});

describe("state-machine output parsing", () => {
  it("a violation without a parseable trace is an error, never sat", () => {
    const r = parseStateMachineOutput("[violation] Found an issue (12ms).\nUse --seed=0x1 to reproduce.", false, "quint", "inv");
    expect(r.status).toBe("error");
    expect(r.trace).toBeUndefined();
  });

  it("text that merely mentions a counterexample is not sat", () => {
    expect(parseStateMachineOutput("searching for a counterexample...", false, "quint", "inv").status).toBe("error");
  });

  it("a violation with [State N] blocks is sat with those steps", () => {
    const out = "[State 0] { balance: 0 }\n[State 1] { balance: 10 }\n[State 2] { balance: 20 }\n[violation] Found an issue";
    const r = parseStateMachineOutput(out, false, "quint", "inv");
    expect(r.status).toBe("sat");
    expect(r.trace?.steps).toHaveLength(3);
  });

  it("a sampled run with no violation is not UNSAT", () => {
    const r = parseStateMachineOutput("[ok] No violation found (100 samples).", false, "quint", "inv", "sampled");
    expect(r.status).toBe("unknown");
    expect(r.sampled).toBe(true);
    expect(r.detail).toBe(SAMPLED_NO_COUNTEREXAMPLE);
    expect(parseStateMachineOutput("[ok] No violation found", false, "quint", "inv").status).toBe("unsat");
  });

  it("a bare 'passed' is not read as UNSAT", () => {
    expect(parseStateMachineOutput("typecheck passed", false, "quint", "inv").status).not.toBe("unsat");
  });
});

describe("orchestrator", () => {
  it("sat with an empty trace never reaches replay", async () => {
    let replayed = false;
    const registry = new SolverRegistry({
      quint: new FakeBackend("quint", () => ({ status: "sat", backend: "quint", durationMs: 1, trace: trace([]) })),
    });
    const report = await runFormalVerify(
      {
        targetDir: "/tmp",
        cases: [
          smtCase("sm", {
            kind: "state-machine",
            backend: "quint",
            buildQuery: ({ timeoutMs }) => ({ kind: "state-machine", inline: "x", invariant: "inv", timeoutMs }),
            replay: async () => {
              replayed = true;
              return { outcome: "replay_confirmed", reason: "x" };
            },
          }),
        ],
      },
      registry,
    );
    expect(replayed).toBe(false);
    expect(report.results[0]!.evidence.reason).toBe("sat_without_replayable_trace");
    expect(report.summary.confirmed).toBe(0);
  });

  it("a case whose setup throws fails alone; the next case still runs", async () => {
    const registry = new SolverRegistry({
      z3: new FakeBackend("z3", () => ({ status: "unsat", backend: "z3", durationMs: 1 })),
    });
    const broken = smtCase("broken", {
      buildQuery: () => {
        throw new Error("formal spec missing.qnt not found");
      },
    });
    const report = await runFormalVerify({ targetDir: "/tmp", cases: [broken, smtCase("ok")] }, registry);
    expect(report.results[0]!.evidence.reason).toBe("case_setup_failed");
    expect(report.results[0]!.detail).toMatch(/missing\.qnt/);
    expect(report.results[1]!.solverStatus).toBe("unsat");
  });

  it("caps each solver call at the remaining budget and stops waiting for a hung backend", async () => {
    const seen: number[] = [];
    const registry = new SolverRegistry({
      z3: new FakeBackend("z3", (q) => {
        seen.push(q.timeoutMs);
        return new Promise(() => {}); // never settles
      }),
    });
    const started = Date.now();
    const report = await runFormalVerify(
      { targetDir: "/tmp", cases: [smtCase("hang")], budgetMs: 200, timeoutMs: 60_000 },
      registry,
    );
    expect(seen[0]).toBeLessThanOrEqual(200);
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(report.results[0]!.solverStatus).toBe("timeout");
    expect(report.results[0]!.evidence.reason).toBe("budget_exhausted");
  }, 15_000);

  it("counts sampled results apart from UNSAT", async () => {
    const registry = new SolverRegistry({
      quint: new FakeBackend("quint", () => ({ status: "unknown", backend: "quint", durationMs: 1, detail: SAMPLED_NO_COUNTEREXAMPLE })),
    });
    const report = await runFormalVerify(
      {
        targetDir: "/tmp",
        cases: [
          smtCase("sm", {
            kind: "state-machine",
            backend: "quint",
            buildQuery: ({ timeoutMs }) => ({ kind: "state-machine", inline: "x", invariant: "inv", timeoutMs }),
          }),
        ],
      },
      registry,
    );
    expect(report.summary.unsat).toBe(0);
    expect(report.summary.sampled).toBe(1);
    expect(formalVerifyLine(report.results[0]!.evidence)).toMatch(/sampled, not a proof/);
  });
});

describe("targets and demo", () => {
  it("refuses a target folder without --demo", () => {
    expect(() => loadFormalTarget("/tmp")).toThrow(FormalTargetUnsupportedError);
    expect(() => loadFormalTarget("/tmp")).toThrow(/cannot model your code/);
  });

  it("demo loads the bundled cases", () => {
    const loaded = loadFormalTarget(undefined, { demo: true });
    expect(loaded.demo).toBe(true);
    expect(loaded.cases.length).toBe(7);
  });

  it("demo evidence never becomes a finding", async () => {
    const registry = new SolverRegistry({
      z3: new FakeBackend("z3", () => ({ status: "sat", backend: "z3", durationMs: 1, witness: witness({ x: 1 }) })),
    });
    const report = await runFormalVerify({ targetDir: "/tmp", cases: [smtCase("c")], demo: true }, registry);
    expect(report.demo).toBe(true);
    expect(report.summary.confirmed).toBe(1);
    expect(findingFromFormalEvidence(report.results[0]!.evidence, smtCase("c"), { demo: true })).toBeUndefined();
    const real = findingFromFormalEvidence(report.results[0]!.evidence, smtCase("c"), { demo: false });
    expect(real?.evidence.analysis).not.toMatch(/real target/);
  });

  it("loads every bundled spec", () => {
    for (const name of ["wallet-vulnerable.qnt", "wallet-patched.qnt", "mfa-vulnerable.qnt", "mfa-patched.qnt"]) {
      expect(loadSpec(name)).toMatch(/module /);
    }
    expect(() => loadSpec("nope.qnt")).toThrow(/not found/);
  });
});

describe.skipIf(process.platform === "win32")("quint backend", () => {
  let dir: string | undefined;
  const saved = process.env[QUINT_VERIFY_ENV];
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    if (saved === undefined) delete process.env[QUINT_VERIFY_ENV];
    else process.env[QUINT_VERIFY_ENV] = saved;
  });

  function fakeQuint(): { bin: string; log: string } {
    dir = mkdtempSync(join(tmpdir(), "0-fake-quint-"));
    const log = join(dir, "calls.log");
    const bin = join(dir, "quint");
    writeFileSync(bin, `#!/bin/sh\necho "$1" >> "${log}"\necho "[ok] No violation found (100 samples)."\n`);
    chmodSync(bin, 0o755);
    return { bin, log };
  }

  it("does not run `quint verify` (which may download Apalache) unless opted in", async () => {
    delete process.env[QUINT_VERIFY_ENV];
    const { bin, log } = fakeQuint();
    const r = await new QuintBackend(bin).check({ kind: "state-machine", inline: "module m {}", invariant: "inv", timeoutMs: 5_000 });
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["run"]);
    expect(r.status).toBe("unknown");
    expect(r.detail).toBe(SAMPLED_NO_COUNTEREXAMPLE);
  });

  it("runs `quint verify` after the simulator when ZERO_QUINT_VERIFY=1", async () => {
    process.env[QUINT_VERIFY_ENV] = "1";
    const { bin, log } = fakeQuint();
    const r = await new QuintBackend(bin).check({ kind: "state-machine", inline: "module m {}", invariant: "inv", timeoutMs: 5_000 });
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["run", "verify"]);
    expect(r.status).toBe("unsat");
  });
});
