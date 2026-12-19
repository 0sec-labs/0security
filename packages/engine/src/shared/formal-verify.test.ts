import { describe, expect, it } from "vitest";
import {
  FORMAL_VERIFY_HARNESS,
  isFormalFinding,
  parseFormalVerifyEvidence,
} from "./formal-verify.js";

const base = {
  schemaVersion: 1 as const,
  harness: FORMAL_VERIFY_HARNESS,
  backend: "z3" as const,
  invariant: "tenant_isolation",
  caseId: "tenant-idor",
  solverStatus: "sat" as const,
  replayOutcome: "replay_confirmed" as const,
  counterexample: { backend: "z3" as const, assignments: { role: "member" } },
  refinementIterations: 0,
  durationMs: 10,
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:00:01.000Z",
  reason: "cross_tenant_allow",
};

describe("parseFormalVerifyEvidence", () => {
  it("accepts a complete replay_confirmed record", () => {
    const parsed = parseFormalVerifyEvidence(base);
    expect(parsed).toBeDefined();
    expect(isFormalFinding(parsed)).toBe(true);
  });

  it("refuses replay_confirmed without counterexample", () => {
    const { counterexample: _, ...rest } = base;
    expect(parseFormalVerifyEvidence(rest)).toBeUndefined();
  });

  it("refuses forged harness ids", () => {
    expect(parseFormalVerifyEvidence({ ...base, harness: "other" })).toBeUndefined();
  });

  it("accepts spurious without treating as finding", () => {
    const parsed = parseFormalVerifyEvidence({
      ...base,
      replayOutcome: "spurious_model_mismatch",
      reason: "real_code_denied",
    });
    expect(parsed).toBeDefined();
    expect(isFormalFinding(parsed)).toBe(false);
  });
});
