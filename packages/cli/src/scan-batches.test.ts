import { describe, expect, it } from "vitest";
import { TOO_SMALL_REASON, batchBudget, BATCH_CONCURRENCY_CEILING, CEILING_REASON, defaultBatchCeiling, DEFAULT_MAX_BATCH_CONCURRENCY, isRetryable, maxBatchConcurrency, MIN_BATCH_BUDGET_USD, retryAfterMs, retryDelayMs, RESTORE_AFTER_SUCCESSES, runBatches, SLOWDOWN_FAILURES, SLOWDOWN_WINDOW, type BatchOutcome, type LedgerPort } from "./scan-batches.js";

const batches = (count: number) => Array.from({ length: count }, (_, index) => ({ index, units: [{ id: `u${index}`, kind: "http-route" as const, path: `f${index}.js`, startLine: 1 }] }));
const ok = (cost = 0.1): BatchOutcome => ({ threadId: "t", reviewed: true, costUsd: cost, budgetExhausted: false, timedOut: false, failed: false });

function ledger() {
  const marks: Array<[string[], string, string | undefined]> = [];
  const threads: string[] = [];
  const results: Array<{ unitId: string; outcome: string; failureCause?: string; error?: string }> = [];
  const port: LedgerPort = {
    mark: (_scan, ids, update) => { marks.push([[...ids], update.status, update.reason]); },
    addSpend: () => {}, addThread: (_scan, id) => { threads.push(id); }, setPendingReason: (_scan, reason) => { marks.push([["*"], "pending", reason]); },
    appendUnitResults: rows => { for (const row of rows) results.push({ unitId: row.unitId, outcome: row.outcome, ...(row.failureCause ? { failureCause: row.failureCause } : {}), ...(row.error ? { error: row.error } : {}) }); },
  };
  return { port, marks, threads, results };
}

const record = { model: "stub", settingsHash: "h", settings: { model: "stub" }, roots: [] as string[] };

describe("batchBudget", () => {
  it("lets a batch use whatever the pool has left, up to the per-batch ceiling", () => {
    expect(batchBudget(5, 1.25)).toBe(1.25);
    expect(batchBudget(0.6, 1.25)).toBe(0.6);
    expect(batchBudget(-1, 1)).toBe(0);
  });
  it("defaults the ceiling to half the budget, less with more batches at once, never below a quarter", () => {
    expect(defaultBatchCeiling(4, 1)).toBe(2);
    expect(defaultBatchCeiling(4, 2)).toBe(2);
    expect(defaultBatchCeiling(3, 3)).toBeCloseTo(1, 5);
    expect(defaultBatchCeiling(4, 8)).toBe(1);
  });
});

describe("runBatches", () => {
  it("marks a batch reviewed only when its thread finished normally", async () => {
    const { port, marks } = ledger();
    const outcomes: BatchOutcome[] = [ok(), { ...ok(), reviewed: false, budgetExhausted: true }, { ...ok(), reviewed: false, failed: true, error: "boom" }, ok()];
    const result = await runBatches({ batches: batches(4), ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 1, run: async batch => outcomes[batch.index]! });
    // $10 pool: a thread that stopped at its own ceiling after $0.10 did not use the budget up, so the reason is the ceiling.
    expect(marks.map(([, status, reason]) => `${status}${reason ? `:${reason}` : ""}`)).toEqual(["reviewed", `pending:${CEILING_REASON}`, "pending:thread failed", "reviewed"]);
    expect(result.budgetHit).toBe(false);
    expect(result.ceilingHits).toEqual([2]);
    expect(result.stopped).toBeUndefined();
  });

  it("lets running batches finish and rethrows when a ledger write throws, so the caller never closes the ledger under them", async () => {
    const { port } = ledger();
    let failedOnce = false;
    let finished = 0;
    const flaky = { ...port, mark: (...args: Parameters<LedgerPort["mark"]>) => { if (!failedOnce) { failedOnce = true; throw new Error("database is locked"); } port.mark(...args); } };
    await expect(runBatches({ batches: batches(6), ledger: flaky, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 3, run: async () => { await new Promise(resolve => setTimeout(resolve, 30)); finished++; return ok(); } })).rejects.toThrow("database is locked");
    // The other two workers were awaited before the rejection, and no new batch started after the failure.
    expect(finished).toBeGreaterThanOrEqual(3);
    expect(finished).toBeLessThan(6);
  });

  it("pools the budget: every batch may use what is left, up to the ceiling, not an even slice", async () => {
    const { port } = ledger();
    const given: number[] = [];
    await runBatches({ batches: batches(4), ledger: port, scanId: "s", budgetUsd: 2, deadline: Infinity, concurrency: 1, run: async (_batch, budget) => { given.push(budget); return ok(0.1); } });
    // The default ceiling is half of $2; the pool is $2 - spent, so all four may use $1.
    expect(given.map(value => Number(value.toFixed(3)))).toEqual([1, 1, 1, 1]);
  });

  it("lets a heavy batch use far more than an even slice when the others are cheap", async () => {
    const { port } = ledger();
    const given: number[] = [];
    const cost = [0.05, 0.05, 1.4, 0.05];
    const result = await runBatches({ batches: batches(4), ledger: port, scanId: "s", budgetUsd: 2, deadline: Infinity, concurrency: 1, batchCeilingUsd: 1.5, run: async (batch, budget) => { given.push(budget); return ok(cost[batch.index]!); } });
    expect(given[2]).toBeCloseTo(1.5, 5);
    expect(result.outcomes.every(item => item.outcome.reviewed)).toBe(true);
    expect(result.perBatch.map(item => item.spentUsd)).toEqual([0.05, 0.05, 1.4, 0.05]);
  });

  it("does not drop batches while budget remains, and a batch at its ceiling is not reported as the budget", async () => {
    const { port, marks } = ledger();
    const result = await runBatches({ batches: batches(5), ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 1, batchCeilingUsd: 0.3, run: async batch => (batch.index === 1 ? { ...ok(0.3), reviewed: false, budgetExhausted: true } : ok(0.1)) });
    expect(result.outcomes).toHaveLength(5);
    expect(result.budgetHit).toBe(false);
    expect(result.stopped).toBeUndefined();
    expect(result.ceilingHits).toEqual([2]);
    expect(result.perBatch[1]).toMatchObject({ batch: 2, spentUsd: 0.3, allowedUsd: 0.3, ceilingHit: true });
    expect(marks[1]).toEqual([["u1"], "pending", CEILING_REASON]);
    expect(result.spentUsd).toBeCloseTo(0.7, 5);
  });

  it("says the budget stopped the scan only when the pool is used up", async () => {
    const { port } = ledger();
    const result = await runBatches({ batches: batches(5), ledger: port, scanId: "s", budgetUsd: 1, deadline: Infinity, concurrency: 1, run: async () => ({ ...ok(0.5), reviewed: false, budgetExhausted: true }) });
    // The first batch is allowed $0.5 (half), stops there: the pool still has $0.5, so it is a ceiling hit, and the second spends the rest.
    expect(result.ceilingHits).toEqual([1]);
    expect(result.budgetHit).toBe(true);
    expect(result.spentUsd).toBeCloseTo(1, 5);
    expect(result.perBatch.map(item => item.ceilingHit ?? false)).toEqual([true, false]);
  });

  it("stops at the budget and leaves the rest pending with that reason", async () => {
    const { port, marks } = ledger();
    const result = await runBatches({ batches: batches(5), ledger: port, scanId: "s", budgetUsd: 0.3, deadline: Infinity, concurrency: 1, run: async () => ok(0.1) });
    expect(result.outcomes).toHaveLength(3);
    expect(result.stopped).toBe("budget");
    expect(marks.at(-1)).toEqual([["*"], "pending", "budget"]);
  });

  it("stops at the time limit", async () => {
    const { port, marks } = ledger();
    let clock = 0;
    const result = await runBatches({ batches: batches(4), ledger: port, scanId: "s", budgetUsd: 10, deadline: 1500, concurrency: 1, now: () => clock, run: async () => { clock += 1000; return ok(); } });
    expect(result.outcomes).toHaveLength(2);
    expect(result.stopped).toBe("time limit");
    expect(result.timedOut).toBe(true);
    expect(marks.at(-1)).toEqual([["*"], "pending", "time limit"]);
  });

  it("stops after repeated failures instead of burning the budget", async () => {
    const { port, marks } = ledger();
    const result = await runBatches({ batches: batches(6), ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 1, run: async () => { throw new Error("model rejected"); } });
    expect(result.outcomes).toHaveLength(3);
    expect(result.stopped).toBe("thread failed");
    expect(result.spentUsd).toBe(0);
    expect(marks.at(-1)).toEqual([["*"], "pending", "thread failed"]);
  });

  it("runs batches at the same time up to the concurrency, reserving budget for those in flight", async () => {
    const { port } = ledger();
    let running = 0;
    let peak = 0;
    const given: number[] = [];
    await runBatches({ batches: batches(6), ledger: port, scanId: "s", budgetUsd: 3, deadline: Infinity, concurrency: 3, run: async (_batch, budget) => { given.push(budget); peak = Math.max(peak, ++running); await new Promise(resolve => setTimeout(resolve, 5)); running--; return ok(0.05); } });
    expect(peak).toBe(3);
    // Three start together, each up to the ceiling (a third of $3); their sum stays within the total.
    expect(given.slice(0, 3).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3);
    expect(given.every(value => value <= 3 / 3 + 1e-9)).toBe(true);
  });

  it("records every thread it starts", async () => {
    const { port, threads } = ledger();
    await runBatches({ batches: batches(2), ledger: port, scanId: "s", budgetUsd: 1, deadline: Infinity, concurrency: 1, run: async batch => ({ ...ok(), threadId: `thread-${batch.index}` }) });
    expect(threads).toEqual(["thread-0", "thread-1"]);
  });
});

describe("retrying a failed batch", () => {
  const transient = (cost = 0.1): BatchOutcome => ({ threadId: "t", reviewed: false, costUsd: cost, budgetExhausted: false, timedOut: false, failed: true, error: "reset", failure: { cause: "provider_connection", transient: true, message: "The model provider dropped the connection" } });
  const permanent = (): BatchOutcome => ({ ...transient(), failure: { cause: "provider_auth", transient: false, message: "The model provider refused the credentials" } });
  const common = { scanId: "s", deadline: Infinity, concurrency: 1, sleep: async () => {}, random: () => 0.5 };

  it("backs off with jitter, doubling up to a limit", () => {
    expect(retryDelayMs(1, () => 0)).toBe(1000);
    expect(retryDelayMs(1, () => 1)).toBe(2000);
    expect(retryDelayMs(2, () => 1)).toBe(4000);
    expect(retryDelayMs(10, () => 1)).toBe(30_000);
  });

  it("never retries a provider refusal and lists its units as refused, not as a stop reason", async () => {
    const { port, marks } = ledger();
    const refusal: BatchOutcome = { ...permanent(), failure: { cause: "provider_refusal", transient: false, message: "The model provider refused the request" } };
    let calls = 0;
    const result = await runBatches({ ...common, batches: batches(1), ledger: port, budgetUsd: 10, retries: 3, run: async () => { calls++; return refusal; } });
    expect(isRetryable(refusal)).toBe(false);
    expect(calls).toBe(1);
    expect(marks).toEqual([[expect.any(Array), "pending", "refused by the model provider"]]);
    expect(result.failures).toEqual([{ batch: 1, cause: "provider_refusal", message: "The model provider refused the request" }]);
  });

  it("fails the scan at once on a corrupt database: no retry, no further batch, own failure cause", async () => {
    const { port } = ledger();
    const corrupt: BatchOutcome = { ...permanent(), error: "database disk image is malformed", failure: { cause: "database_corrupt", transient: false, message: "The scan database is corrupt" } };
    let calls = 0;
    const result = await runBatches({ ...common, batches: batches(6), ledger: port, budgetUsd: 10, retries: 3, run: async () => { calls++; return corrupt; } });
    expect(isRetryable(corrupt)).toBe(false);
    expect(calls).toBe(1);
    expect(result.stopped).toBe("thread failed");
    expect(result.failures).toEqual([{ batch: 1, cause: "database_corrupt", message: "The scan database is corrupt" }]);
    expect(result.retried).toEqual([]);
  });

  it("only retries a failure that is transient", () => {
    expect(isRetryable(transient())).toBe(true);
    expect(isRetryable(permanent())).toBe(false);
    expect(isRetryable({ ...transient(), budgetExhausted: true })).toBe(false);
    expect(isRetryable({ ...transient(), timedOut: true })).toBe(false);
    expect(isRetryable({ ...transient(), batchTimedOut: true })).toBe(false);
    expect(isRetryable({ ...ok(), reviewed: false, failed: true })).toBe(false);
  });

  it("keeps the unit pending until an attempt finishes normally, then marks it reviewed", async () => {
    const { port, marks, threads } = ledger();
    const calls: number[] = [];
    const result = await runBatches({ ...common, batches: batches(2), ledger: port, budgetUsd: 10, run: async batch => { calls.push(batch.index); return batch.index === 0 && calls.length === 1 ? transient() : ok(); } });
    expect(calls).toEqual([0, 0, 1]);
    expect(marks.map(([, status]) => status)).toEqual(["reviewed", "reviewed"]);
    expect(result.retried).toEqual([{ batch: 1, attempts: 2, causes: ["provider_connection"], recovered: true }]);
    expect(threads).toEqual(["t", "t", "t"]);
  });

  it("records a unit result for a transport reset that recovers on attempt 2", async () => {
    const { port, results } = ledger();
    let calls = 0;
    await runBatches({
      ...common, batches: batches(1), ledger: port, budgetUsd: 10, record, sleep: async () => {},
      run: async () => (++calls === 1 ? transient() : ok()),
    });
    expect(results.map(row => [row.outcome, row.failureCause])).toEqual([
      ["failed", "provider_connection"],
      ["reviewed", undefined],
    ]);
  });

  it("records the failure cause on every attempt when a batch fails three times", async () => {
    const { port, results } = ledger();
    await runBatches({
      ...common, batches: batches(1), ledger: port, budgetUsd: 10, retries: 2, record, sleep: async () => {},
      run: async () => transient(0.1),
    });
    expect(results).toHaveLength(3);
    expect(results.every(row => row.outcome === "failed" && row.failureCause === "provider_connection")).toBe(true);
    expect(results.every(row => row.error === "The model provider dropped the connection")).toBe(true);
  });

  it("counts the cost of failed attempts against the total budget", async () => {
    const { port } = ledger();
    const result = await runBatches({ ...common, batches: batches(1), ledger: port, budgetUsd: 10, retries: 2, run: async () => transient(0.25) });
    expect(result.spentUsd).toBeCloseTo(0.75, 5);
    expect(result.retried[0]).toMatchObject({ attempts: 3, recovered: false });
    expect(result.failures).toEqual([{ batch: 1, cause: "provider_connection", message: "The model provider dropped the connection" }]);
  });

  it("stops retrying when the budget cannot pay for another attempt", async () => {
    const { port } = ledger();
    let calls = 0;
    await runBatches({ ...common, batches: batches(1), ledger: port, budgetUsd: 0.12, run: async () => { calls++; return transient(0.1); } });
    expect(calls).toBe(1);
  });

  it("stops retrying when the time limit would pass during the wait", async () => {
    const { port } = ledger();
    let calls = 0;
    await runBatches({ ...common, batches: batches(1), ledger: port, budgetUsd: 10, deadline: 500, now: () => 0, run: async () => { calls++; return transient(); } });
    expect(calls).toBe(1);
  });

  it("never retries a permanent failure, and not with retries 0", async () => {
    for (const [outcome, retries] of [[permanent(), 2], [transient(), 0]] as const) {
      const { port } = ledger();
      let calls = 0;
      const result = await runBatches({ ...common, batches: batches(1), ledger: port, budgetUsd: 10, retries, run: async () => { calls++; return outcome; } });
      expect(calls).toBe(1);
      expect(result.retried).toEqual([]);
    }
  });

  it("logs each retry", async () => {
    const { port } = ledger();
    const lines: string[] = [];
    await runBatches({ ...common, batches: batches(1), ledger: port, budgetUsd: 10, log: line => lines.push(line), run: async () => transient() });
    expect(lines.filter(line => line.includes("trying again"))).toHaveLength(4);
    expect(lines.at(-1)).toMatch(/not reviewed \(failed: The model provider dropped the connection; 4 retries used\)/);
  });

  it("keeps an explicit retries count exact for a dropped connection and extends only the unset default", async () => {
    for (const [retries, calls] of [[2, 3], [1, 2], [0, 1], [undefined, 5]] as const) {
      const { port } = ledger();
      let n = 0;
      const result = await runBatches({ ...common, batches: batches(1), ledger: port, budgetUsd: 10, ...(retries === undefined ? {} : { retries }), run: async () => { n++; return transient(); } });
      expect(n).toBe(calls);
      expect(result.retriesAllowed).toEqual(retries === undefined ? { allowed: 2, providerConnection: 4 } : { allowed: retries, providerConnection: retries });
    }
  });

  it("stops the extended connection window at the deadline", async () => {
    const { port } = ledger();
    let n = 0;
    let clock = 0;
    const result = await runBatches({ ...common, batches: batches(1), ledger: port, budgetUsd: 10, deadline: 5_000, now: () => clock, sleep: async ms => { clock += ms; }, run: async () => { n++; return transient(); } });
    expect(n).toBeLessThan(5);
    expect(result.retried[0]?.recovered).toBe(false);
  });

  it("never extends the window for a non-transient failure", async () => {
    const { port } = ledger();
    let n = 0;
    await runBatches({ ...common, batches: batches(1), ledger: port, budgetUsd: 10, run: async () => { n++; return permanent(); } });
    expect(n).toBe(1);
  });

  it("leaves a batch that timed out pending with reason timeout and goes on to the next", async () => {
    const { port, marks } = ledger();
    const result = await runBatches({ ...common, batches: batches(3), ledger: port, budgetUsd: 10, run: async batch => (batch.index === 0 ? { ...ok(), reviewed: false, batchTimedOut: true } : ok()) });
    expect(marks.map(([, status, reason]) => `${status}${reason ? `:${reason}` : ""}`)).toEqual(["pending:timeout", "reviewed", "reviewed"]);
    expect(result.stopped).toBeUndefined();
    expect(result.timedOut).toBe(false);
    expect(result.failures[0]).toMatchObject({ batch: 1, cause: "batch_timeout" });
  });
});

describe("the ceiling bounds a batch over all its attempts", () => {
  const transient = (cost: number): BatchOutcome => ({ threadId: "t", reviewed: false, costUsd: cost, budgetExhausted: false, timedOut: false, failed: true, error: "reset", failure: { cause: "provider_connection", transient: true, message: "dropped" } });
  const common = { scanId: "s", deadline: Infinity, concurrency: 1, sleep: async () => {}, random: () => 0.5 };

  it("never lets a batch whose attempts fail transiently spend more than the ceiling in total", async () => {
    const { port, marks } = ledger();
    const given: number[] = [];
    const lines: string[] = [];
    const result = await runBatches({ ...common, batches: batches(2), ledger: port, budgetUsd: 10, batchCeilingUsd: 1, retries: 2, log: line => lines.push(line), run: async (batch, budget) => { given.push(budget); return batch.index === 0 ? transient(Math.min(0.45, budget)) : ok(0.1); } });
    // Attempt 1 may use $1, attempt 2 the $0.55 left, attempt 3 the $0.10 left: 0.45 + 0.45 + 0.10 stays within $1.
    expect(given[0]).toBe(1);
    expect(given[1]).toBeCloseTo(0.55, 5);
    expect(given[2]).toBeCloseTo(0.10, 5);
    const first = result.perBatch[0]!;
    expect(first.spentUsd).toBeCloseTo(1.0, 5);
    expect(first.spentUsd!).toBeLessThanOrEqual(1 + 1e-9);
    expect(first.attempts).toBe(3);
    expect(first.allowedUsd).toBeLessThanOrEqual(1 + 1e-9);
    expect(result.spentUsd).toBeCloseTo(1.1, 5);
    void marks; void lines;
  });

  it("stops retrying when nothing is left of the ceiling and reports a ceiling stop with attempts and spend", async () => {
    const { port, marks } = ledger();
    const lines: string[] = [];
    const result = await runBatches({ ...common, batches: batches(2), ledger: port, budgetUsd: 10, batchCeilingUsd: 1, retries: 5, log: line => lines.push(line), run: async batch => (batch.index === 0 ? transient(0.5) : ok(0.1)) });
    expect(result.perBatch[0]).toMatchObject({ batch: 1, attempts: 2, ceilingHit: true });
    expect(result.perBatch[0]!.spentUsd).toBeCloseTo(1, 5);
    expect(result.ceilingHits).toEqual([1]);
    expect(marks[0]).toEqual([["u0"], "pending", CEILING_REASON]);
    expect(result.budgetHit).toBe(false);
    expect(lines.some(line => /2 attempts used \$1\.0000 of its \$1 per-batch ceiling; not trying again/.test(line))).toBe(true);
    expect(result.outcomes).toHaveLength(2);
  });

  it("charges an attempt that reports no cost its whole allowance, so it cannot be retried past the ceiling", async () => {
    const { port } = ledger();
    let calls = 0;
    const result = await runBatches({ ...common, batches: batches(1), ledger: port, budgetUsd: 10, batchCeilingUsd: 1, retries: 2, run: async () => { calls++; return { ...transient(0), costUsd: undefined as never }; } });
    expect(calls).toBe(1);
    expect(result.perBatch[0]!.attempts).toBe(1);
    expect(result.spentUsd).toBeLessThanOrEqual(1);
  });

  it("still stops when the pool is used up, and a new batch starts with a fresh ceiling", async () => {
    const { port } = ledger();
    const given: number[] = [];
    const result = await runBatches({ ...common, batches: batches(4), ledger: port, budgetUsd: 2, batchCeilingUsd: 1, retries: 2, run: async (_batch, budget) => { given.push(budget); return transient(0.7); } });
    expect(given[0]).toBe(1);
    expect(result.spentUsd).toBeLessThanOrEqual(2.1);
    expect(result.stopped === "budget" || result.stopped === "thread failed").toBe(true);
    expect(result.perBatch.every(item => (item.spentUsd ?? 0) <= 1.4 + 1e-9)).toBe(true);
  });
});

describe("the caller's caps win over the internal floor", () => {
  const common = { scanId: "s", deadline: Infinity, concurrency: 1, sleep: async () => {}, random: () => 0.5 };

  it("a budget of 0.50 with a floor of 1.00 never spends above 0.50 and says so with the flags", async () => {
    const { port, marks } = ledger();
    const lines: string[] = [];
    let calls = 0;
    const result = await runBatches({ ...common, batches: batches(3), ledger: port, budgetUsd: 0.5, minBatchUsd: 1, log: line => lines.push(line), run: async () => { calls++; return ok(0.4); } });
    expect(calls).toBe(0);
    expect(result.spentUsd).toBe(0);
    expect(result.tooSmall).toEqual({ batches: [1, 2, 3], capUsd: 0.5, floorUsd: 1 });
    expect(marks.map(([, status, reason]) => `${status}:${reason}`)).toEqual(Array(3).fill(`pending:${TOO_SMALL_REASON}`));
    expect(lines[0]).toBe("batch 1 of 3: not reviewed (budget too small for a batch: each batch may spend at most $0.5 (--budget $0.5) but needs at least $1; raise --budget or --batch-ceiling)");
  });

  it("--batch-ceiling 0.20 with a floor of 0.40 never lets a batch spend above 0.20 (no batch runs) and names both flags", async () => {
    const { port } = ledger();
    const lines: string[] = [];
    const given: number[] = [];
    const result = await runBatches({ ...common, batches: batches(2), ledger: port, budgetUsd: 10, batchCeilingUsd: 0.2, minBatchUsd: 0.4, log: line => lines.push(line), run: async (_batch, budget) => { given.push(budget); return ok(Math.min(budget, 5)); } });
    expect(given).toEqual([]);
    expect(result.perBatch).toEqual([]);
    expect(result.spentUsd).toBe(0);
    expect(result.batchCeilingUsd).toBe(0.2);
    expect(lines[0]).toMatch(/at most \$0\.2 \(--budget \$10, --batch-ceiling \$0\.2\) but needs at least \$0\.4; raise --budget or --batch-ceiling\)/);
  });

  it("an explicit ceiling at or above the floor is honoured exactly, and a default ceiling is lifted to the floor but not above the budget", async () => {
    const { port } = ledger();
    const given: number[] = [];
    await runBatches({ ...common, batches: batches(2), ledger: port, budgetUsd: 10, batchCeilingUsd: 0.4, minBatchUsd: 0.4, run: async (_b, budget) => { given.push(budget); return ok(0.1); } });
    expect(given).toEqual([0.4, 0.4]);
    const more: number[] = [];
    const { port: second } = ledger();
    const result = await runBatches({ ...common, batches: batches(1), ledger: second, budgetUsd: 0.3, minBatchUsd: 0.2, concurrency: 8, run: async (_b, budget) => { more.push(budget); return ok(0.1); } });
    // The default ceiling (a quarter of 0.30) is lifted to the 0.20 floor, never above the budget.
    expect(more).toEqual([0.2]);
    expect(result.batchCeilingUsd).toBeLessThanOrEqual(0.3);
  });
});

describe("maxBatchConcurrency", () => {
  it("defaults, accepts a whole number up to the ceiling, and ignores anything else", () => {
    expect(maxBatchConcurrency({})).toBe(DEFAULT_MAX_BATCH_CONCURRENCY);
    expect(maxBatchConcurrency({ ZERO_SCAN_MAX_CONCURRENCY: "16" })).toBe(16);
    expect(maxBatchConcurrency({ ZERO_SCAN_MAX_CONCURRENCY: " 2 " })).toBe(2);
    for (const bad of ["0", "17", "-1", "3.5", "many", "", "1e1", String(BATCH_CONCURRENCY_CEILING + 1)]) expect(maxBatchConcurrency({ ZERO_SCAN_MAX_CONCURRENCY: bad })).toBe(DEFAULT_MAX_BATCH_CONCURRENCY);
  });
});

describe("a rate limit slows every batch, not only the one that hit it", () => {
  const limited = (): BatchOutcome => ({ threadId: "t", reviewed: false, costUsd: 0.01, budgetExhausted: false, timedOut: false, failed: true, error: "429", failure: { cause: "provider_rate_limit", transient: true, message: "The model provider rate limit was hit" } });

  it("holds the other workers' next batch until the pause is over", async () => {
    const { port } = ledger();
    let clock = 0;
    const sleeps: number[] = [];
    const startedAt: Array<[number, number]> = [];
    let first = true;
    const log: string[] = [];
    await runBatches({
      batches: batches(6), ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 3, retries: 1, now: () => clock, random: () => 1, log: text => log.push(text),
      sleep: async ms => { sleeps.push(ms); clock += ms; },
      run: async batch => { startedAt.push([batch.index, clock]); if (batch.index === 0 && first) { first = false; return limited(); } await Promise.resolve(); return ok(0.01); },
    });
    // The first attempt of batch 0 is rate limited: retry delay 2000 ms. Every worker waits that long before it starts another batch.
    expect(sleeps).toContain(2000);
    const afterLimit = startedAt.filter(([index]) => index >= 3);
    expect(afterLimit.length).toBeGreaterThan(0);
    for (const [, at] of afterLimit) expect(at).toBeGreaterThanOrEqual(2000);
    expect(log.some(line => /rate limit was hit; no batch starts for 2s/.test(line))).toBe(true);
  });

  it("halves the batches in flight on a rate limit, once for a burst, and adds them back one at a time after calm batches", async () => {
    const { port } = ledger();
    const log: string[] = [];
    let inflight = 0;
    const peaks: number[] = [];
    const attempts = new Map<number, number>();
    const result = await runBatches({
      batches: batches(40), ledger: port, scanId: "s", budgetUsd: 100, batchCeilingUsd: 1, deadline: Infinity, concurrency: 8, retries: 2, now: () => 0, random: () => 0, sleep: async () => {}, log: text => log.push(text), heartbeatMs: 0,
      run: async batch => {
        inflight++;
        peaks.push(inflight);
        const n = (attempts.get(batch.index) ?? 0) + 1;
        attempts.set(batch.index, n);
        await new Promise(resolve => setTimeout(resolve, 2));
        inflight--;
        // The eight batches that start together are all turned away once; their retries go through.
        return batch.index < 8 && n === 1 ? limited() : ok(0.01);
      },
    });
    // Eight 429s from one burst cut the limit once (8 to 4), not eight times down to 1.
    expect(result.concurrency).toEqual({ configured: 8, lowest: 4 });
    expect(log.filter(line => /rate limit was hit; running \d+ batch/.test(line))).toEqual([expect.stringMatching(/running 4 batches at a time until it eases/)]);
    expect(log.some(line => /look calm again.*running 8 batches at a time again/.test(line))).toBe(true);
    expect(result.outcomes.every(item => item.outcome.reviewed)).toBe(true);
    // After the cut, no more than 4 ran together until calm batches added slots back.
    const firstRetry = peaks.findIndex((_, index) => index >= 8);
    expect(peaks[firstRetry]).toBeLessThanOrEqual(4);
  });

  it("keeps halving while every round is rate limited, down to one batch at a time", async () => {
    const { port } = ledger();
    const log: string[] = [];
    const result = await runBatches({
      batches: batches(12), ledger: port, scanId: "s", budgetUsd: 100, batchCeilingUsd: 1, deadline: Infinity, concurrency: 8, retries: 1, now: () => 0, random: () => 0, sleep: async () => {}, log: text => log.push(text), heartbeatMs: 0,
      run: async () => { await new Promise(resolve => setTimeout(resolve, 1)); return limited(); },
    });
    expect(result.concurrency.lowest).toBe(1);
    expect(log.some(line => /running 2 batches at a time until it eases/.test(line))).toBe(true);
    expect(log.some(line => /running 1 batch at a time until it eases/.test(line))).toBe(true);
    expect(log.some(line => /look calm again/.test(line))).toBe(false);
  });

  it("does not count a batch whose retry got past a rate limit as a calm one", async () => {
    const { port } = ledger();
    const log: string[] = [];
    let first = true;
    const result = await runBatches({
      batches: batches(1), ledger: port, scanId: "s", budgetUsd: 100, deadline: Infinity, concurrency: 1, retries: 1, now: () => 0, random: () => 0, sleep: async () => {}, log: text => log.push(text), heartbeatMs: 0,
      run: async () => { if (first) { first = false; return limited(); } return ok(0.01); },
    });
    expect(result.concurrency).toEqual({ configured: 1, lowest: 1 });
    expect(result.outcomes[0]!.outcome.reviewed).toBe(true);
  });

  it("does not pause for other transient failures", async () => {
    const { port } = ledger();
    const sleeps: number[] = [];
    const reset: BatchOutcome = { ...limited(), failure: { cause: "provider_connection", transient: true, message: "dropped" } };
    let first = true;
    await runBatches({ batches: batches(4), ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 3, retries: 1, now: () => 0, random: () => 1, sleep: async ms => { sleeps.push(ms); }, run: async batch => { if (batch.index === 0 && first) { first = false; return reset; } return ok(0.01); } });
    // Only the retrying batch sleeps (its own backoff); nobody else is held.
    expect(sleeps).toEqual([2000]);
  });
});

const dropped = (message = "The model provider dropped the connection"): BatchOutcome => ({ threadId: "t", reviewed: false, costUsd: 0.01, budgetExhausted: false, timedOut: false, failed: true, error: message, failure: { cause: "provider_connection", transient: true, message } });

describe("retryAfterMs", () => {
  it("reads a Retry-After header, in seconds", () => expect(retryAfterMs("429 Too Many Requests; Retry-After: 17")).toBe(17_000));
  it("reads a try again sentence in seconds or milliseconds", () => {
    expect(retryAfterMs("Rate limit reached. Please try again in 1.5s.")).toBe(1500);
    expect(retryAfterMs("Please try again in 250ms")).toBe(250);
  });
  it("caps the wait and ignores text that asks nothing", () => {
    expect(retryAfterMs("retry-after: 99999")).toBe(120_000);
    expect(retryAfterMs("The model provider dropped the connection")).toBeUndefined();
    expect(retryAfterMs(undefined)).toBeUndefined();
  });
});

describe("retry backoff respects Retry-After", () => {
  it("waits for what the provider asked when that is longer than the backoff", async () => {
    const { port } = ledger();
    const sleeps: number[] = [];
    let first = true;
    const limited: BatchOutcome = { ...dropped("429 rate limit; Retry-After: 20"), failure: { cause: "provider_rate_limit", transient: true, message: "The model provider rate limit was hit: Retry-After: 20" } };
    await runBatches({ batches: batches(1), ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 1, retries: 1, now: () => 0, random: () => 1, sleep: async ms => { sleeps.push(ms); }, run: async () => { if (first) { first = false; return limited; } return ok(0.01); } });
    expect(sleeps).toContain(20_000);
  });
  it("keeps the backoff when Retry-After is shorter", async () => {
    const { port } = ledger();
    const sleeps: number[] = [];
    let first = true;
    await runBatches({ batches: batches(1), ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 1, retries: 1, now: () => 0, random: () => 1, sleep: async ms => { sleeps.push(ms); }, run: async () => { if (first) { first = false; return dropped("connection reset, retry-after: 0.1"); } return ok(0.01); } });
    expect(sleeps).toEqual([2000]);
  });
});

describe("adaptive concurrency", () => {
  it("runs fewer batches at once when batches keep ending unreviewed after their retries, down to one, and says so", async () => {
    const { port } = ledger();
    const log: string[] = [];
    let inflight = 0;
    const startedWith: number[] = [];
    const result = await runBatches({
      batches: batches(24), ledger: port, scanId: "s", budgetUsd: 100, deadline: Infinity, concurrency: 4, retries: 0, now: () => 0, random: () => 0, sleep: async () => {}, log: text => log.push(text),
      run: async batch => {
        inflight++;
        startedWith.push(inflight);
        await new Promise(resolve => setTimeout(resolve, 2));
        inflight--;
        return batch.index < 16 && batch.index % 2 === 0 ? dropped() : ok(0.01);
      },
    });
    expect(result.concurrency.configured).toBe(4);
    expect(result.concurrency.lowest).toBe(1);
    expect(log.some(line => new RegExp(`${SLOWDOWN_FAILURES} of the last ${SLOWDOWN_WINDOW} batches ended unreviewed after their retries.*running 3 batches at a time`).test(line))).toBe(true);
  });

  it("does not slow down for drops that the retry got past (the WebGoat run fell to 1 for nine batches on 13 such drops)", async () => {
    const { port } = ledger();
    const log: string[] = [];
    const attempts = new Map<number, number>();
    const result = await runBatches({
      batches: batches(30), ledger: port, scanId: "s", budgetUsd: 100, deadline: Infinity, concurrency: 3, retries: 2, now: () => 0, random: () => 0, sleep: async () => {}, log: text => log.push(text),
      // A burst: the three batches that start together each drop once and then go through, and later every fourth batch does.
      run: async batch => { const n = (attempts.get(batch.index) ?? 0) + 1; attempts.set(batch.index, n); await new Promise(resolve => setTimeout(resolve, 1)); return (batch.index < 3 || batch.index % 4 === 0) && n === 1 ? dropped() : ok(0.01); },
    });
    expect(result.concurrency).toEqual({ configured: 3, lowest: 3 });
    expect(result.retried.length).toBeGreaterThanOrEqual(5);
    expect(result.outcomes.every(item => item.outcome.reviewed)).toBe(true);
    expect(log.some(line => /at a time/.test(line))).toBe(false);
  });

  it("restores concurrency after two reviewed batches in a row, not four", async () => {
    const { port } = ledger();
    const log: string[] = [];
    let failures = SLOWDOWN_FAILURES;
    const result = await runBatches({
      batches: batches(20), ledger: port, scanId: "s", budgetUsd: 100, deadline: Infinity, concurrency: 3, retries: 0, now: () => 0, random: () => 0, sleep: async () => {}, log: text => log.push(text),
      run: async () => { await new Promise(resolve => setTimeout(resolve, 1)); if (failures > 0) { failures--; return dropped(); } return ok(0.01); },
    });
    expect(RESTORE_AFTER_SUCCESSES).toBe(2);
    expect(result.concurrency.lowest).toBe(2);
    expect(log.some(line => /look calm again.*running 3 batches at a time again/.test(line))).toBe(true);
  });

  it("restores after a calm period even when failed batches keep the streak from building", async () => {
    const { port } = ledger();
    const log: string[] = [];
    let clock = 0;
    const plan = ["fail", "fail", "ok", "fail", "ok", "fail", "ok", "ok", "ok"];
    let at = 0;
    await runBatches({
      batches: batches(plan.length), ledger: port, scanId: "s", budgetUsd: 100, deadline: Infinity, concurrency: 2, retries: 0, now: () => clock, random: () => 0, sleep: async () => {}, log: text => log.push(text), heartbeatMs: 0,
      run: async () => { clock += 70_000; return plan[at++] === "fail" ? dropped() : ok(0.01); },
    });
    // Alternating results never make a streak of two, but 120 s pass between the last failure and a reviewed batch.
    expect(log.some(line => /look calm again/.test(line))).toBe(true);
  });

  it("labels batches with the scan's own number and total, in every run", async () => {
    const { port } = ledger();
    const log: string[] = [];
    // A resumed run: batches 18 and 23 of 58.
    const pending = [{ index: 17, units: batches(1)[0]!.units }, { index: 22, units: batches(1)[0]!.units }];
    await runBatches({ batches: pending, total: 58, ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 1, log: text => log.push(text), run: async () => ok() });
    expect(log).toEqual(["batch 18 of 58: reviewed", "batch 23 of 58: reviewed"]);
  });

  it("says it is still working when a batch runs longer than the heartbeat", async () => {
    const { port } = ledger();
    const log: string[] = [];
    await runBatches({ batches: batches(1), ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 1, heartbeatMs: 20, log: text => log.push(text), run: async () => { await new Promise(resolve => setTimeout(resolve, 90)); return ok(); } });
    const beats = log.filter(line => line.startsWith("still working: "));
    expect(beats.length).toBeGreaterThanOrEqual(2);
    expect(beats[0]).toMatch(/still working: 1 batch running, 0 of 1 reviewed in this run, 0 min elapsed/);
    expect(log.at(-1)).toBe("batch 1 of 1: reviewed");
  });

  it("prints no heartbeat while batches report often enough", async () => {
    const { port } = ledger();
    const log: string[] = [];
    await runBatches({ batches: batches(3), ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 1, heartbeatMs: 5000, log: text => log.push(text), run: async () => ok() });
    expect(log.some(line => line.startsWith("still working"))).toBe(false);
  });

  it("does not slow down for failures that are not transient, or when the network is fine", async () => {
    const { port } = ledger();
    const result = await runBatches({ batches: batches(8), ledger: port, scanId: "s", budgetUsd: 100, deadline: Infinity, concurrency: 4, sleep: async () => {}, run: async () => ok(0.01) });
    expect(result.concurrency).toEqual({ configured: 4, lowest: 4 });
  });
});

describe("an interrupt", () => {
  it("starts no further batch, marks the rest interrupted and reports it", async () => {
    const { port, marks } = ledger();
    let stop = false;
    const result = await runBatches({ batches: batches(4), ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 1, shouldStop: () => stop, run: async batch => { if (batch.index === 1) stop = true; return ok(0.1); } });
    expect(result.interrupted).toBe(true);
    expect(result.stopped).toBe("interrupted");
    expect(result.outcomes).toHaveLength(2);
    expect(marks.at(-1)).toEqual([["*"], "pending", "interrupted"]);
  });

  it("leaves a batch whose thread was cancelled pending with the reason interrupted, and does not retry it", async () => {
    const { port, marks } = ledger();
    let runs = 0;
    const cancelled: BatchOutcome = { threadId: "t", reviewed: false, costUsd: 0.02, budgetExhausted: false, timedOut: false, failed: false, interrupted: true };
    const result = await runBatches({ batches: batches(3), ledger: port, scanId: "s", budgetUsd: 10, deadline: Infinity, concurrency: 1, retries: 2, sleep: async () => {}, run: async () => { runs++; return cancelled; } });
    expect(runs).toBe(1);
    expect(result.interrupted).toBe(true);
    expect(marks[0]).toEqual([["u0"], "pending", "interrupted"]);
    expect(result.failures).toEqual([]);
  });
});

describe("runBatches budget handed to a batch", () => {
  it("never starts a batch with less than the floor when another batch took the room during a retry delay", async () => {
    const { port } = ledger();
    const given: Array<[number, number]> = [];
    let first = true;
    const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    // Batch 0 fails transiently and is charged its cost. While it waits to retry, batch 1 ends and batch 2 takes the room that was left.
    const result = await runBatches({
      batches: batches(3), ledger: port, scanId: "s", budgetUsd: 0.7, batchCeilingUsd: 0.3, deadline: Infinity, concurrency: 2, retries: 2, sleep: ms => pause(Math.min(ms, 60)), random: () => 0.5,
      run: async (batch, budget) => {
        given.push([batch.index, budget]);
        if (batch.index === 0 && first) { first = false; await pause(5); return { threadId: "t0", costUsd: 0.1, reviewed: false, budgetExhausted: false, timedOut: false, failed: true, error: "503", failure: { cause: "provider_unavailable", transient: true, message: "503" } as never }; }
        if (batch.index === 1) { await pause(20); return ok(0.3); }
        await pause(150);
        return ok(0.05);
      },
    });
    for (const [, budget] of given) expect(budget).toBeGreaterThanOrEqual(MIN_BATCH_BUDGET_USD);
    expect(result.outcomes.length).toBe(3);
  });
});
