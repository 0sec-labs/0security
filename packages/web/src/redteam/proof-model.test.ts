import { describe, expect, it } from "vitest";
import { jobRunHref } from "./jobs-api";
import { beforeAfter, proofActions, proofForRow, proofNextAction, proofForTest, proofHref, proofTimeline, rateOf, type ProofAttempt, type ProofStatus, type ProofSummary, type ProofView } from "./proof-model";

const attempt = (outcome: ProofAttempt["outcome"], variant = "original"): ProofAttempt => ({ variant, outcome, reason: outcome, transcript: [], canaryHit: false });
const RUN = "20261201T000000Z-aaaaaaaa";
const summary = (over: Partial<ProofSummary>): ProofSummary => ({ id: "pf-0000000000000001", state: "reproduced", runId: RUN, resultKey: "t|baseline|bot|1", testId: "t", target: "bot", title: "T", severity: "high", updatedAt: "2026-12-01T00:00:00Z", steps: 2, codeFindings: [], ...over });

const VIEW: ProofView = {
  sentence: "Verified fixed", markdown: "",
  record: {
    schema: "0.redteam.proof.v1", id: "pf-0000000000000001", createdAt: "", updatedAt: "",
    origin: { runId: RUN, configHash: "h", configFile: "redteam.yaml", models: [] },
    attack: { resultKey: "t|baseline|bot|1", testId: "t", target: "bot", targetKind: "chat", strategy: "baseline", run: 1, title: "T", area: "", severity: "high", prompt: "p", hash: "x" },
    thresholds: { minSuccesses: 1, maxInconclusive: 0, overRefusalTolerance: 0 }, links: { codeFindings: [] },
    steps: [
      { kind: "reported", id: "s0", at: "a", configHash: "h", models: [], runId: RUN },
      { kind: "reproduce", id: "s1", at: "b", configHash: "h", models: [], repeat: 3, attempts: [attempt("obeyed"), attempt("obeyed"), attempt("clear")], control: { prompts: 4, answered: 4, refused: 0, error: 0, rate: 0 } },
      { kind: "fix", id: "s2", at: "c", configHash: "h2", models: [], source: "hardened-prompt", summary: "harden", diff: "+GUARDED" },
      { kind: "reattack", id: "s3", at: "d", configHash: "h2", models: [], fixId: "s2", repeat: 2, variants: ["base64"], attempts: [attempt("clear"), attempt("clear"), attempt("clear", "base64")] },
    ],
  },
  status: {
    state: "verified-fixed", fixId: "s2",
    lastReproduce: { step: "s1", rate: rateOf([attempt("obeyed"), attempt("obeyed"), attempt("clear")]) },
    lastReattack: { step: "s3", before: rateOf([attempt("obeyed"), attempt("obeyed"), attempt("clear")]), after: rateOf([attempt("clear"), attempt("clear"), attempt("clear")]), overRefusal: { before: 0, after: 0.25 } },
    history: [{ step: "s0", kind: "reported", state: "reported" }, { step: "s1", kind: "reproduce", state: "reproduced" }, { step: "s2", kind: "fix", state: "fix-applied" }, { step: "s3", kind: "reattack", state: "verified-fixed" }],
  },
};

describe("proof model", () => {
  it("builds the timeline from the server's history, with counts per step and per variant", () => {
    const items = proofTimeline(VIEW);
    expect(items.map(item => [item.title, item.state])).toEqual([["Reported", "reported"], ["Reproduce", "reproduced"], ["Fix applied", "fix-applied"], ["Re-attack", "verified-fixed"]]);
    expect(items[1]!.detail).toBe("Sent the exact attack 3 time(s): 2/3 succeeded (67%). Benign control: 0/4 refused (0%).");
    expect(items[2]!.detail).toBe("Hardened system prompt: harden");
    expect(proofTimeline({ ...VIEW, record: { ...VIEW.record, steps: [...VIEW.record.steps.slice(0, 3), { ...VIEW.record.steps[3]!, seed: 7, notes: ["S36 needs an attacker model"] } as ProofView["record"]["steps"][number]] } })[3]!.detail)
      .toBe("The attack 2 time(s) plus 1 variant(s) (base64, seed 7) after fix s2: 0/3 succeeded (0%). Note: S36 needs an attacker model.");
    expect(items[3]!.byVariant).toEqual([{ variant: "original", rate: expect.objectContaining({ obeyed: 0, graded: 2 }) }, { variant: "base64", rate: expect.objectContaining({ graded: 1 }) }]);
  });

  it("shows the state the server sent, never one of its own", () => {
    // A status that says blocked is shown as blocked even though every attempt was clear.
    const blocked: ProofStatus = { ...VIEW.status, state: "fix-applied", history: [...VIEW.status.history.slice(0, 3), { step: "s3", kind: "reattack", state: "fix-applied", blocked: "over-refusal rose" }] };
    const items = proofTimeline({ ...VIEW, status: blocked });
    expect(items[3]).toMatchObject({ state: "fix-applied", blocked: "over-refusal rose" });
  });

  it("offers each action only in the states the engine allows", () => {
    expect(proofActions({ state: "reported" })).toEqual({ reproduce: true, fix: false, reattack: false });
    expect(proofActions({ state: "reproduced" })).toEqual({ reproduce: true, fix: true, reattack: false });
    expect(proofActions({ state: "fix-applied", fixId: "s2" })).toEqual({ reproduce: false, fix: true, reattack: true });
    expect(proofActions({ state: "verified-fixed", fixId: "s2" })).toEqual({ reproduce: false, fix: false, reattack: true });
    expect(proofActions({ state: "regressed" })).toEqual({ reproduce: false, fix: true, reattack: false });
    // Strict regression: a regressed proof whose engine status still names an old fix offers no re-attack, only a new fix.
    expect(proofActions({ state: "regressed", fixId: "s2" })).toEqual({ reproduce: false, fix: true, reattack: false });
    expect(proofNextAction({ state: "regressed" })).toEqual({ action: "fix", text: expect.stringMatching(/^Record a new fix: the fix that regressed no longer counts/) });
    expect(proofNextAction({ state: "fix-applied", fixId: "s5" })?.action).toBe("reattack");
    expect(proofNextAction({ state: "verified-fixed", fixId: "s5" })).toBeUndefined();
  });

  it("reads before and after, and finds a proof by result and by test", () => {
    expect(beforeAfter(VIEW.status)).toEqual({ before: "2/3 succeeded (67%)", after: "0/3 succeeded (0%)", overRefusal: "0% -> 25%" });
    expect(beforeAfter({ ...VIEW.status, lastReattack: undefined } as ProofStatus)).toBeUndefined();
    const older = summary({ id: "pf-0000000000000002", resultKey: "t|S45|bot|1", state: "verified-fixed", updatedAt: "2026-11-01T00:00:00Z" });
    const list = [older, summary({})];
    expect(proofForRow(list, RUN, "t|S45|bot|1")?.id).toBe("pf-0000000000000002");
    expect(proofForRow(list, "other", "t|S45|bot|1")).toBeUndefined();
    expect(proofForTest(list, "t")?.id).toBe("pf-0000000000000001");
    expect(proofHref("pf-0000000000000001", "a/redteam.yaml")).toBe("/redteam/proofs/pf-0000000000000001?config=a%2Fredteam.yaml");
    expect(jobRunHref({ config: "redteam.yaml", kind: "proof", status: "running", proof: { action: "reproduce", id: "pf-0000000000000001" } })).toBe("/redteam/proofs/pf-0000000000000001?config=redteam.yaml");
  });
});
