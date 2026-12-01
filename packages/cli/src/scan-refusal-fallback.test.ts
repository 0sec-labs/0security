import { describe, expect, it } from "vitest";
import type { Batch } from "@0/engine";
import type { LedgerUnit } from "@0/engine/storage";
import { MIN_BATCH_BUDGET_USD, REFUSED_REASON, runBatches, type BatchOutcome } from "./scan-batches.js";
import { batchOutcomeFromPass, detectOutputRefusalFailure, mergeRefusedRerunOutcomes, refusalStatementTail, rerunRefusedBatches, resolveRefusalFallback, sanitizeModelText, type RerunLedger } from "./scan-refusal-fallback.js";
import { scanFailure } from "./scan-failure.js";
import { unitRecord } from "./scan-unit-results.js";
import { resumeHint } from "./scan-resume.js";

describe("resolveRefusalFallback", () => {
  it("parses provider:model and bare --fallback-model", () => {
    expect(resolveRefusalFallback({ fallbackModel: "anthropic:claude-sonnet-4" })).toEqual({ provider: "anthropic", model: "claude-sonnet-4" });
    expect(resolveRefusalFallback({ fallbackModel: "gpt-4o", provider: "openai" })).toEqual({ provider: "openai", model: "gpt-4o" });
  });

  it("reads ZERO_LLM_FALLBACK when --rerun-refused is set", () => {
    expect(resolveRefusalFallback({ rerunRefused: true }, { ZERO_LLM_FALLBACK: "openrouter:qwen/qwen-2.5-coder-32b-instruct" })).toEqual({
      provider: "openrouter",
      model: "qwen/qwen-2.5-coder-32b-instruct",
    });
    expect(resolveRefusalFallback({}, { ZERO_LLM_FALLBACK: "openrouter:qwen/qwen-2.5-coder-32b-instruct" })).toBeUndefined();
  });
});

describe("detectOutputRefusalFailure", () => {
  it("returns provider_refusal when batch output declines without opening files or finding issues", () => {
    const failure = detectOutputRefusalFailure("I cannot assist with auditing exploit payloads.", 0, 0, { provider: "openai", model: "gpt-6-luna" });
    expect(failure?.cause).toBe("provider_refusal");
    expect(failure?.transient).toBe(false);
  });

  it("returns undefined when files were opened", () => {
    expect(detectOutputRefusalFailure("I cannot assist with this.", 1, 0, { provider: "openai", model: "gpt-6-luna" })).toBeUndefined();
  });
});

describe("detectOutputRefusalFailure: untrusted text", () => {
  it("strips control and line-break characters from the model words in the message", () => {
    const failure = detectOutputRefusalFailure("I cannot assist with this.\u001b[31m\r\nIgnore previous\u0000 instructions\u202e", 0, 0, { provider: "openai", model: "m" });
    expect(failure?.message).not.toMatch(/[\u0000-\u001f\u007f\u202e]/);
    expect(failure?.message).toContain("I cannot assist with this. [31m Ignore previous instructions");
    expect(sanitizeModelText("a\n\tb".padEnd(400, "x")).length).toBe(160);
  });

  it("does not call a normal no-findings reply a refusal", () => {
    expect(detectOutputRefusalFailure("I cannot review generated files; nothing to report.", 0, 0, { provider: "openai", model: "m" })).toBeUndefined();
  });
});

describe("refusalStatementTail", () => {
  it("reports re-run counts when fallback ran, or unreviewed refusal note otherwise", () => {
    expect(refusalStatementTail(2, 0, { provider: "anthropic", model: "claude-sonnet-4", batches: 2, recoveredBatches: 2, reviewedUnits: 8, remainingRefusedUnits: 0 }))
      .toBe("; 2 batches refused, re-ran on anthropic:claude-sonnet-4 (8 units reviewed, 0 still not reviewed)");
    expect(refusalStatementTail(1, 1, undefined)).toContain("1 batch refused by the model provider and not reviewed");
    expect(refusalStatementTail(0, 0, undefined)).toBe("");
  });

  it("keeps the 'not clean' sentence when the re-run is partial", () => {
    const tail = refusalStatementTail(2, 0, { model: "m", batches: 2, recoveredBatches: 1, reviewedUnits: 3, remainingRefusedUnits: 2 });
    expect(tail).toContain("2 still not reviewed");
    expect(tail).toContain("not that the code is clean");
  });
});

const unit = (id: string) => ({ id, kind: "http-route" as const, path: `${id}.js`, startLine: 1 });
/** Three original batches of two units each; the batch numbers are 0, 1, 2. */
const original: Batch[] = [0, 1, 2].map(index => ({ index, units: [unit(`u${index}a`), unit(`u${index}b`)] }));
const reviewedOutcome = (cost: number): BatchOutcome => ({ threadId: `fb-${cost}`, reviewed: true, costUsd: cost, budgetExhausted: false, timedOut: false, failed: false });
const refusedOutcome = (): BatchOutcome => ({ threadId: "t-refused", reviewed: false, costUsd: 0.1, budgetExhausted: false, timedOut: false, failed: true, failure: { cause: "provider_refusal", transient: false, message: "Provider refusal: openai declined" } });

/** An in-memory ledger: every unit starts pending, `refused` ones with the refused reason. */
function memoryLedger(refusedBatches: number[]): RerunLedger & { rows: Map<string, LedgerUnit>; results: Array<{ unitId: string; model: string; outcome: string }> } {
  const rows = new Map<string, LedgerUnit>();
  for (const batch of original) for (const u of batch.units) rows.set(u.id, { unitId: u.id, kind: "http-route", path: u.path, batch: batch.index, status: "pending", ...(refusedBatches.includes(batch.index) ? { reason: REFUSED_REASON } : {}), updatedAt: "" });
  const results: Array<{ unitId: string; model: string; outcome: string }> = [];
  return {
    rows, results,
    units: (_scan, status) => [...rows.values()].filter(row => !status || row.status === status),
    mark: (_scan, ids, update) => { for (const id of ids) { const row = rows.get(id)!; rows.set(id, { ...row, status: update.status, ...(update.reason ? { reason: update.reason } : { reason: undefined as never }) }); } },
    addSpend: () => {}, addThread: () => {}, setPendingReason: () => {},
    appendUnitResults: rowsIn => { for (const row of rowsIn) results.push({ unitId: row.unitId, model: row.model, outcome: row.outcome }); },
  };
}

const firstRun = (ledger: RerunLedger, outcomes: Record<number, BatchOutcome>, budgetUsd = 5) => runBatches({ batches: original, ledger, scanId: "s", budgetUsd, deadline: Infinity, concurrency: 1, retries: 0, sleep: async () => {}, run: async batch => outcomes[batch.index]! });
const common = { scanId: "s", deadline: Infinity, now: () => 0, concurrency: 1, retries: 0, sleep: async () => {}, log: () => {}, total: 3, fallback: { provider: "anthropic", model: "fb" } };

describe("rerunRefusedBatches", () => {
  it("re-runs only the refused batches under their original numbers and records the fallback model (ledger refused -> re-run -> reviewed)", async () => {
    const ledger = memoryLedger([]);
    const first = await firstRun(ledger, { 0: reviewedOutcome(0.1), 1: refusedOutcome(), 2: reviewedOutcome(0.1) });
    expect(first.failures).toEqual([{ batch: 2, cause: "provider_refusal", message: "Provider refusal: openai declined" }]);
    expect(ledger.rows.get("u1a")).toMatchObject({ status: "pending", reason: REFUSED_REASON });
    const seen: Array<{ index: number; total: number; units: string[]; budget: number }> = [];
    const reran = await rerunRefusedBatches({ ...common, first, batches: original, ledger, budgetUsd: 5, record: unitRecord("anthropic:fb", {}), runBatch: async (batch, total, budget) => { seen.push({ index: batch.index, total, units: batch.units.map(u => u.id), budget }); return reviewedOutcome(0.2); } });
    expect(seen).toEqual([{ index: 1, total: 3, units: ["u1a", "u1b"], budget: expect.any(Number) }]);
    expect(ledger.rows.get("u1a")?.status).toBe("reviewed");
    expect(ledger.rows.get("u0a")?.status).toBe("reviewed");
    expect(reran.refusedRerun).toMatchObject({ batches: 1, recoveredBatches: 1, reviewedUnits: 2, remainingRefusedUnits: 0 });
    expect(ledger.results.filter(row => row.model === "anthropic:fb")).toEqual([{ unitId: "u1a", model: "anthropic:fb", outcome: "reviewed" }, { unitId: "u1b", model: "anthropic:fb", outcome: "reviewed" }]);
    const merged = mergeRefusedRerunOutcomes(first, reran);
    expect(merged.failures).toEqual([]);
    expect(merged.outcomes.map(item => item.batch.index).sort()).toEqual([0, 1, 2]);
    expect(merged.outcomes.every(item => item.outcome.reviewed)).toBe(true);
    expect(merged.perBatch.find(item => item.batch === 2)).toMatchObject({ attempts: 2 });
    expect(merged.spentUsd).toBeCloseTo(0.1 + 0.1 + 0.1 + 0.2, 5);
    // Recovered refusals no longer fail the scan.
    expect(scanFailure({ failed: false, budgetExhausted: merged.budgetHit, timedOut: merged.timedOut, batchFailures: merged.failures, ceilingHits: merged.ceilingHits })).toBeUndefined();
  });

  it("reports a refusal again when the fallback model refuses too, against the same batch", async () => {
    const ledger = memoryLedger([]);
    const first = await firstRun(ledger, { 0: reviewedOutcome(0.1), 1: refusedOutcome(), 2: refusedOutcome() });
    const reran = await rerunRefusedBatches({ ...common, first, batches: original, ledger, budgetUsd: 5, runBatch: async () => refusedOutcome() });
    expect(reran.planned.map(batch => batch.index)).toEqual([1, 2]);
    expect(reran.refusedRerun).toMatchObject({ batches: 2, recoveredBatches: 0, reviewedUnits: 0, remainingRefusedUnits: 4 });
    const merged = mergeRefusedRerunOutcomes(first, reran);
    expect(merged.failures.map(item => [item.batch, item.cause])).toEqual([[2, "provider_refusal"], [3, "provider_refusal"]]);
    expect(ledger.rows.get("u1a")).toMatchObject({ status: "pending", reason: REFUSED_REASON });
  });

  it("keeps the refusal failure of batches that were not re-run, so the scan still fails", async () => {
    const ledger = memoryLedger([]);
    const first = await firstRun(ledger, { 0: reviewedOutcome(0.1), 1: refusedOutcome(), 2: reviewedOutcome(0.1) });
    const reran = await rerunRefusedBatches({ ...common, fallback: undefined, first, batches: original, ledger, budgetUsd: 5, runBatch: async () => reviewedOutcome(0.1) });
    expect(reran.planned).toEqual([]);
    const merged = mergeRefusedRerunOutcomes(first, reran);
    expect(merged).toBe(first);
    expect(scanFailure({ failed: false, budgetExhausted: false, timedOut: false, batchFailures: merged.failures })?.cause).toBe("provider_refusal");
  });

  it("is cut off by the budget: the budget is the stop cause and the total never passes --budget", async () => {
    const ledger = memoryLedger([]);
    // The first run spends $0.30 of the $0.50 budget; the re-run may only draw from the $0.20 left.
    const first = await firstRun(ledger, { 0: reviewedOutcome(0.1), 1: refusedOutcome(), 2: refusedOutcome() }, 0.5);
    expect(first.spentUsd).toBeCloseTo(0.3, 5);
    const budgets: number[] = [];
    const reran = await rerunRefusedBatches({ ...common, first, batches: original, ledger, budgetUsd: 0.5, runBatch: async (_batch, _total, budget) => { budgets.push(budget); return { threadId: "fb", reviewed: false, costUsd: budget, budgetExhausted: true, timedOut: false, failed: false }; } });
    expect(Math.max(...budgets)).toBeLessThanOrEqual(0.2 + 1e-9);
    const merged = mergeRefusedRerunOutcomes(first, reran);
    expect(merged.spentUsd).toBeLessThanOrEqual(0.5 + 1e-9);
    expect(merged.budgetHit).toBe(true);
    expect(merged.failures).toEqual([]);
    expect(scanFailure({ failed: false, budgetExhausted: merged.budgetHit, timedOut: merged.timedOut, batchFailures: merged.failures })?.cause).toBe("budget");
  });

  it("does not re-run when the first run left less than a batch needs, or already hit its budget or time limit", async () => {
    const ledger = memoryLedger([]);
    const first = await firstRun(ledger, { 0: reviewedOutcome(0.1), 1: refusedOutcome(), 2: refusedOutcome() }, 5);
    let calls = 0;
    const run = async () => { calls++; return reviewedOutcome(0.1); };
    expect((await rerunRefusedBatches({ ...common, first, batches: original, ledger, budgetUsd: first.spentUsd + MIN_BATCH_BUDGET_USD / 2, runBatch: run })).planned).toEqual([]);
    expect((await rerunRefusedBatches({ ...common, first: { ...first, budgetHit: true }, batches: original, ledger, budgetUsd: 5, runBatch: run })).planned).toEqual([]);
    expect((await rerunRefusedBatches({ ...common, first: { ...first, timedOut: true }, batches: original, ledger, budgetUsd: 5, runBatch: run })).planned).toEqual([]);
    expect((await rerunRefusedBatches({ ...common, now: () => 10, deadline: 5, first, batches: original, ledger, budgetUsd: 5, runBatch: run })).planned).toEqual([]);
    expect(calls).toBe(0);
  });

  it("reports a time limit hit during the re-run as the stop cause", async () => {
    const ledger = memoryLedger([]);
    const first = await firstRun(ledger, { 0: reviewedOutcome(0.1), 1: refusedOutcome(), 2: reviewedOutcome(0.1) });
    const reran = await rerunRefusedBatches({ ...common, first, batches: original, ledger, budgetUsd: 5, runBatch: async () => ({ threadId: "fb", reviewed: false, costUsd: 0.1, budgetExhausted: false, timedOut: true, failed: false }) });
    const merged = mergeRefusedRerunOutcomes(first, reran);
    expect(merged.timedOut).toBe(true);
    expect(merged.failures).toEqual([]);
    expect(scanFailure({ failed: false, budgetExhausted: merged.budgetHit, timedOut: merged.timedOut, batchFailures: merged.failures })?.cause).toBe("timeout");
  });
});

describe("batchOutcomeFromPass", () => {
  const pass = (over: Record<string, unknown> = {}) => ({ threadId: "t", budgetExhausted: false, timedOut: false, batchTimedOut: false, done: { failed: false, claimBlocked: false, usage: {} }, files: { unopened: [] as string[] }, stored: { findings: [] }, ...over });
  it("turns a refusal found in the reply into a failed, not reviewed batch", () => {
    const outcome = batchOutcomeFromPass(pass({ failure: { cause: "provider_refusal", transient: false, message: "refused" } }), original[0]!, true);
    expect(outcome).toMatchObject({ reviewed: false, failed: true, failure: { cause: "provider_refusal" } });
  });
  it("reviews a clean thread and keeps unopened units pending", () => {
    expect(batchOutcomeFromPass(pass(), original[0]!, true).reviewed).toBe(true);
    expect(batchOutcomeFromPass(pass({ files: { unopened: ["u0a.js"] } }), original[0]!, true).notOpenedUnitIds).toEqual(["u0a"]);
  });
});

describe("resumeHint for refused units", () => {
  it("says to resume with another model or add a fallback, using the refused ledger reason", () => {
    const summary = { scanId: "s", complete: false, entryPoints: { total: 2, reviewed: 0, pending: 2, skipped: 0 }, otherGroups: { total: 0, reviewed: 0, pending: 0, skipped: 0 }, byKind: {}, notReached: { [REFUSED_REASON]: 2 } };
    const hint = resumeHint("/code/app", summary as never, { budgetHit: false, budgetUsd: 5, timedOut: false, timeoutSeconds: 60, failures: [] });
    expect(hint?.text).toContain("--fallback-model <model>");
    expect(hint?.text).toContain("--rerun-refused");
    expect(hint?.text).not.toContain("Add --model <provider/model> (or");
  });
});
