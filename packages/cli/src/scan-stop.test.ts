import { describe, expect, it } from "vitest";
import { interruptLine, stopReasonText, stopStatusOf, type StopStatus } from "./scan-stop.js";

describe("stopStatusOf: one status per run", () => {
  it("names every status", () => {
    expect(stopStatusOf({ complete: true })).toBe("completed");
    expect(stopStatusOf({ budgetHit: true })).toBe("budget_exhausted");
    expect(stopStatusOf({ tooSmall: true })).toBe("budget_exhausted");
    expect(stopStatusOf({ ceilingBatches: [3] })).toBe("ceiling_stop");
    expect(stopStatusOf({ timedOut: true })).toBe("timed_out");
    expect(stopStatusOf({ failures: ["boom"] })).toBe("failed");
    expect(stopStatusOf({ interrupted: true })).toBe("interrupted");
  });

  it("lets the clock win over a per-batch ceiling that was also hit (the resume run that blamed the ceiling)", () => {
    expect(stopStatusOf({ timedOut: true, ceilingBatches: [18] })).toBe("timed_out");
  });

  it("lets an interrupt win over everything and the budget win over the clock", () => {
    expect(stopStatusOf({ interrupted: true, timedOut: true, budgetHit: true, ceilingBatches: [1], failures: ["x"] })).toBe("interrupted");
    expect(stopStatusOf({ budgetHit: true, timedOut: true })).toBe("budget_exhausted");
  });
});

describe("stopReasonText: the reason follows the status and only its facts", () => {
  const facts = { budgetUsd: 3, spentUsd: 2.98, timeoutSeconds: 1800, timeoutExplicit: true, ceilingBatches: [18], batchCeilingUsd: 1, failures: ["UND_ERR_SOCKET"], signal: "SIGTERM" };
  const text = (status: StopStatus) => stopReasonText(status, facts);

  it("says time for timed_out and never mentions a ceiling or a budget", () => {
    expect(text("timed_out")).toBe("the whole-scan time limit of 1800s (--timeout), not the budget");
    expect(text("timed_out")).not.toMatch(/ceiling|not used up/);
  });
  it("says ceiling for ceiling_stop, with the unspent budget", () => expect(text("ceiling_stop")).toBe("batch 18 reaching the per-batch ceiling of $1; the budget was not used up ($2.98 of $3 spent)"));
  it("says budget for budget_exhausted", () => expect(text("budget_exhausted")).toBe("the $3 budget ($2.98 spent; the $0.02 left is too little for another batch)"));
  it("says the batch failure for failed", () => expect(text("failed")).toBe("a failed batch: UND_ERR_SOCKET"));
  it("names the signal for interrupted", () => expect(text("interrupted")).toMatch(/^SIGTERM/));
  it("says nothing is left for completed", () => expect(text("completed")).toMatch(/every batch is reviewed/));
  it("says the limit was worked out when --timeout was not typed", () => expect(stopReasonText("timed_out", { budgetUsd: 3, timeoutSeconds: 6960, timeoutExplicit: false })).toContain("worked out from the size of the scan"));
});

describe("interruptLine", () => {
  it("is one line with the progress, the spend and the exact command", () => {
    const line = interruptLine({ reviewed: 12, total: 58, spentUsd: 1.5, budgetUsd: 4, command: "0security scan /a --resume scan-1" });
    expect(line).toBe("scan interrupted: 12 of 58 batches reviewed, spent $1.5 of $4, resume with: 0security scan /a --resume scan-1");
    expect(line).not.toContain("\n");
  });
});
