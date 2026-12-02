import { describe, expect, it } from "vitest";
import { elapsedText, exitMeaning, spendLine, withHeartbeat } from "./scan-progress.js";

describe("exitMeaning", () => {
  it("explains exit 3 as partial", () => expect(exitMeaning({ code: 3, notReviewed: 24, total: 58 })).toBe(" Exit 3 = partial: the scan did not fail, but 24 of 58 batches are not reviewed, so the findings cover only the reviewed part."));
  it("explains 143 and 130 for a signal instead of calling the run partial", () => {
    expect(exitMeaning({ code: 3, signal: "SIGTERM", notReviewed: 48, total: 48 })).toContain("Exit 143 = stopped by SIGTERM");
    expect(exitMeaning({ code: 3, signal: "SIGINT", notReviewed: 1, total: 2 })).toContain("Exit 130 = stopped by SIGINT");
    expect(exitMeaning({ code: 3, signal: "SIGTERM", notReviewed: 1, total: 2 })).not.toContain("Exit 3");
  });
  it("says nothing for a run that exits 0 or 1", () => {
    expect(exitMeaning({ code: 0, notReviewed: 0, total: 3 })).toBe("");
    expect(exitMeaning({ code: 1, notReviewed: 0, total: 3 })).toBe("");
  });
});

describe("spendLine", () => {
  it("says the budget belongs to this command, what is left of it and what the whole scan has spent", () => {
    const line = spendLine({ commandUsd: 1.0022, budgetUsd: 1, scanUsd: 3.5, reviewed: 9, total: 48, elapsedSeconds: 3612, exit: "" });
    expect(line).toBe("Spent $1.0022 of the $1 budget of this command ($0 left in it; --budget is for one command, not the whole scan); $3.5 in all runs of this scan ($2.4978 in earlier runs); 9 of 48 batches reviewed; took 60 min.");
  });
  it("leaves the all-runs part out for a first run", () => {
    const line = spendLine({ commandUsd: 1.79, budgetUsd: 6, scanUsd: 1.79, reviewed: 34, total: 58, elapsedSeconds: 3605, exit: " Exit 3 = partial." });
    expect(line).not.toContain("in all runs");
    expect(line).toContain("($4.21 left in it;");
    expect(line.endsWith("Exit 3 = partial.")).toBe(true);
  });
});

describe("elapsedText", () => {
  it("is short and plain", () => {
    expect(elapsedText(40)).toBe("40 s");
    expect(elapsedText(95)).toBe("1 min 35 s");
    expect(elapsedText(3720)).toBe("62 min");
  });
});

describe("withHeartbeat", () => {
  it("prints while the work is silent and stops when it ends", async () => {
    const log: string[] = [];
    const result = await withHeartbeat(log.push.bind(log), () => "reading 3 threads", async () => { await new Promise(resolve => setTimeout(resolve, 70)); return 7; }, 20);
    expect(result).toBe(7);
    expect(log.length).toBeGreaterThanOrEqual(2);
    expect(log[0]).toBe("still working: reading 3 threads");
    const count = log.length;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(log).toHaveLength(count);
  });
  it("stops the timer when the work throws", async () => {
    const log: string[] = [];
    await expect(withHeartbeat(log.push.bind(log), () => "x", async () => { throw new Error("boom"); }, 10)).rejects.toThrow("boom");
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(log).toEqual([]);
  });
});
