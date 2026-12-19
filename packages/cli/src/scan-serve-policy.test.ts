import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoverageLedger, LedgerCoordinator, resetCoordinatorRateLimits } from "@0/engine/storage";
import { drainLedgerWithWorkers, parseWorkerCount, runServedBatches, serveCoordinatorOptions, serveFlagWarnings } from "./scan-serve-ledger.js";
import { unitRecord } from "./scan-unit-results.js";
import type { BatchOutcome } from "./scan-batches.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  resetCoordinatorRateLimits();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const units = [
  { id: "a", kind: "http-route", path: "a.js", startLine: 1, batch: 0 },
  { id: "b", kind: "exec", path: "b.js", startLine: 2, batch: 1 },
  { id: "c", kind: "exec", path: "c.js", startLine: 3, batch: 2 },
  { id: "d", kind: "exec", path: "d.js", startLine: 4, batch: 3 },
];

function setup(budgetUsd = 10, batchCount = 4) {
  const dir = mkdtempSync(join(tmpdir(), "serve-policy-"));
  dirs.push(dir);
  const ledger = new CoverageLedger(join(dir, "db.sqlite"));
  const scan = ledger.createScan({ folder: "/repo", label: "/repo", gitHead: "abc", batchSize: 1, budgetUsd }, units.slice(0, batchCount));
  const batches = units.slice(0, batchCount).map(unit => ({ index: unit.batch, units: [{ id: unit.id, kind: unit.kind as "exec", path: unit.path, startLine: unit.startLine }] }));
  return { ledger, scan, batches };
}

const ok = (cost = 0.05): BatchOutcome => ({ reviewed: true, budgetExhausted: false, timedOut: false, failed: false, costUsd: cost, threadId: "t-ok" });
const fail = (cause: string, transient: boolean, error: string): BatchOutcome => ({
  reviewed: false, budgetExhausted: false, timedOut: false, failed: true, costUsd: 0.01, threadId: "t-fail", error,
  failure: { cause: cause as never, transient, message: error },
});

const base = (ledger: CoverageLedger, scanId: string, batches: ReturnType<typeof setup>["batches"]) => ({
  ledger, scanId, gitHead: "abc", batches, workers: parseWorkerCount("1"), budgetUsd: 10, batchTimeoutSeconds: 60,
  deadline: Date.now() + 3_600_000, now: () => Date.now(), sleep: async () => {},
});

describe("serve mode records the real model and settings", () => {
  it("writes reviewed and failed attempts with the scan's model and settings hash, not a coordinator placeholder", async () => {
    const { ledger, scan, batches } = setup(10, 2);
    const record = unitRecord("model-x", { skill: "scan", provider: "p" });
    await runServedBatches({
      ...base(ledger, scan.id, batches), record, retries: 0,
      run: async batch => (batch.index === 0 ? ok() : fail("provider_connection", true, "reset")),
    });
    const rows = ledger.unitResults(scan.id);
    expect(rows.map(row => row.outcome).sort()).toEqual(["failed", "reviewed"]);
    for (const row of rows) {
      expect(row.model).toBe("model-x");
      expect(row.settingsHash).toBe(record.settingsHash);
    }
    expect(rows.some(row => row.model === "coordinator")).toBe(false);
    ledger.close();
  });
});

describe("serve mode retry policy", () => {
  it("parks a non-transient failure at once with its cause and never retries it", async () => {
    const { ledger, scan, batches } = setup(10, 1);
    let calls = 0;
    const result = await runServedBatches({
      ...base(ledger, scan.id, batches), retries: 5,
      run: async () => { calls++; return fail("provider_auth", false, "bad key"); },
    });
    expect(calls).toBe(1);
    const [unit] = ledger.units(scan.id);
    expect(unit!.status).toBe("failed");
    expect(unit!.reason).toContain("provider_auth");
    expect(result.failures).toEqual([expect.objectContaining({ batch: 1, cause: "provider_auth" })]);
    ledger.close();
  });

  it("backs off a transient failure with exponential delay, honours Retry-After, and parks after the retry cap", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const { ledger, scan, batches } = setup(10, 1);
    const stamps: number[] = [];
    const logs: string[] = [];
    const pending = runServedBatches({
      ...base(ledger, scan.id, batches), retries: 2, random: () => 1, log: text => logs.push(text),
      sleep: ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
      run: async () => {
        stamps.push(Date.now());
        return fail("provider_rate_limit", true, stamps.length === 1 ? "429 Retry-After: 9" : "429 too many requests");
      },
    });
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await pending;
    expect(stamps).toHaveLength(3);
    // First pause is the provider's 9 s Retry-After; the second is the streak-2 backoff (2 s with this random).
    expect(stamps[1]! - stamps[0]!).toBeGreaterThanOrEqual(9_000);
    expect(stamps[2]! - stamps[1]!).toBeGreaterThanOrEqual(2_000);
    expect(ledger.units(scan.id)[0]!.status).toBe("failed");
    expect(result.retried).toEqual([expect.objectContaining({ attempts: 3, recovered: false })]);
    expect(logs.some(line => /every worker waits 9s/.test(line))).toBe(true);
    ledger.close();
  });

  it("does not hand a backing-off batch to another worker before its delay is over", async () => {
    const { ledger, scan, batches } = setup(10, 1);
    const claims: number[] = [];
    let now = 1_000_000;
    const coordinator = new LedgerCoordinator(ledger, serveCoordinatorOptions({ batchTimeoutSeconds: 60, maxUnitAttempts: 3 }));
    await drainLedgerWithWorkers({
      coordinator, scanId: scan.id, gitHead: "abc", batches, workers: parseWorkerCount("2"), maxRetries: 2, random: () => 0,
      now: () => now, sleep: async ms => { now += ms; },
      run: async () => { claims.push(now); return claims.length === 1 ? fail("provider_connection", true, "reset") : ok(); },
    });
    expect(claims).toHaveLength(2);
    expect(claims[1]! - claims[0]!).toBeGreaterThanOrEqual(1_000);
    ledger.close();
  });

  it("pauses every worker's claims when one batch hits a provider rate limit", async () => {
    const { ledger, scan, batches } = setup(10, 4);
    const starts = new Map<number, number>();
    let now = 1_000_000;
    const coordinator = new LedgerCoordinator(ledger, serveCoordinatorOptions({ batchTimeoutSeconds: 60, maxUnitAttempts: 3 }));
    await drainLedgerWithWorkers({
      coordinator, scanId: scan.id, gitHead: "abc", batches, workers: parseWorkerCount("2"), maxRetries: 0, random: () => 0,
      now: () => now, sleep: async ms => { now += ms; },
      run: async batch => {
        starts.set(batch.index, now);
        if (batch.index === 0) return fail("provider_rate_limit", true, "429 Retry-After: 5");
        return ok();
      },
    });
    // Batches already in flight may finish; batches claimed after the 429 wait for the shared pause.
    expect(starts.get(0)).toBeDefined();
    for (const later of [2, 3]) {
      expect(starts.get(later)).toBeDefined();
      expect(starts.get(later)! - starts.get(0)!).toBeGreaterThanOrEqual(5_000);
    }
    expect(ledger.units(scan.id, "reviewed").length).toBe(3);
    ledger.close();
  });
});

describe("serve mode stop rules", () => {
  it("shouldStop before the first claim runs nothing and leaves no lease", async () => {
    const { ledger, scan, batches } = setup();
    let calls = 0;
    const result = await runServedBatches({ ...base(ledger, scan.id, batches), shouldStop: () => true, run: async () => { calls++; return ok(); } });
    expect(calls).toBe(0);
    expect(result.interrupted).toBe(true);
    expect(ledger.activeLeases(scan.id)).toEqual([]);
    ledger.close();
  });

  it("an interrupted batch stops every claim loop, releases its lease, and does not count as a failed attempt", async () => {
    const { ledger, scan, batches } = setup();
    let stop = false;
    let calls = 0;
    const result = await runServedBatches({
      ...base(ledger, scan.id, batches), workers: parseWorkerCount("2"), shouldStop: () => stop,
      run: async () => {
        calls++;
        stop = true;
        return { reviewed: false, budgetExhausted: false, timedOut: false, failed: false, interrupted: true, costUsd: 0.02, threadId: "t-int" };
      },
    });
    expect(calls).toBeLessThanOrEqual(2);
    expect(result.interrupted).toBe(true);
    expect(ledger.activeLeases(scan.id)).toEqual([]);
    expect(ledger.units(scan.id, "claimed")).toEqual([]);
    expect(ledger.units(scan.id, "pending")).toHaveLength(4);
    expect(ledger.unitResults(scan.id).filter(row => row.outcome === "failed")).toEqual([]);
    expect(ledger.getScan(scan.id)!.spentUsd).toBeGreaterThan(0);
    ledger.close();
  });
});

describe("serve mode pooled budget", () => {
  it("workers stop claiming when the pool is dry and spend never exceeds the cap", async () => {
    const { ledger, scan, batches } = setup(0.025, 4);
    let ran = 0;
    const result = await runServedBatches({
      ...base(ledger, scan.id, batches), budgetUsd: 0.025, workers: parseWorkerCount("3"),
      // Every batch spends everything it was given.
      run: async (_batch, share) => { ran++; return ok(share); },
    });
    expect(ledger.getScan(scan.id)!.spentUsd).toBeLessThanOrEqual(0.025 + 1e-9);
    expect(result.spentUsd).toBeLessThanOrEqual(0.025 + 1e-9);
    expect(ran).toBeLessThan(4);
    expect(result.budgetHit).toBe(true);
    expect(ledger.units(scan.id, "pending").length).toBe(4 - ran);
    ledger.close();
  });
});

function manyBatches(count: number) {
  return Array.from({ length: count }, (_, i) => ({ id: `u${i}`, kind: "exec", path: `f${i}.js`, startLine: 1, batch: i }));
}

function setupMany(budgetUsd: number, count: number) {
  const dir = mkdtempSync(join(tmpdir(), "serve-budget-"));
  dirs.push(dir);
  const ledger = new CoverageLedger(join(dir, "db.sqlite"));
  const raw = manyBatches(count);
  const scan = ledger.createScan({ folder: "/repo", label: "/repo", gitHead: "abc", batchSize: 1, budgetUsd }, raw);
  const batches = raw.map(unit => ({ index: unit.batch, units: [{ id: unit.id, kind: "exec" as const, path: unit.path, startLine: 1 }] }));
  return { ledger, scan, batches };
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 1));

describe("serve mode: one budget shared by concurrent workers", () => {
  it.each([1, 2, 4, 8])("%i workers that spend their whole share never spend more than the budget", async workers => {
    const budget = 1;
    const { ledger, scan, batches } = setupMany(budget, 40);
    const result = await runServedBatches({
      ...base(ledger, scan.id, batches), budgetUsd: budget, workers: parseWorkerCount(String(workers)),
      run: async (_batch, share) => { await tick(); return ok(share); },
    });
    expect(ledger.getScan(scan.id)!.spentUsd).toBeLessThanOrEqual(budget + 1e-9);
    expect(result.spentUsd).toBeLessThanOrEqual(budget + 1e-9);
    // The pool really was used, and what it could not pay for stays pending for --resume.
    expect(result.spentUsd).toBeGreaterThan(0.5 * budget);
    expect(ledger.units(scan.id, "reviewed").length + ledger.units(scan.id, "pending").length).toBe(40);
    ledger.close();
  });

  it("no worker starts a batch unless the money already spent plus every share still running fits the budget", async () => {
    const budget = 0.5;
    const { ledger, scan, batches } = setupMany(budget, 30);
    let runningShares = 0;
    let worst = 0;
    await runServedBatches({
      ...base(ledger, scan.id, batches), budgetUsd: budget, workers: parseWorkerCount("6"),
      run: async (_batch, share) => {
        runningShares += share;
        worst = Math.max(worst, ledger.getScan(scan.id)!.spentUsd + runningShares);
        await tick();
        runningShares -= share;
        return ok(share / 2);
      },
    });
    expect(worst).toBeLessThanOrEqual(budget + 1e-9);
    ledger.close();
  });

  it("when every batch costs 1.5 times its share, the total passes the budget by that overshoot and by no more", async () => {
    const budget = 1;
    const { ledger, scan, batches } = setupMany(budget, 6);
    const result = await runServedBatches({
      ...base(ledger, scan.id, batches), budgetUsd: budget, workers: parseWorkerCount("4"),
      run: async (_batch, share) => { await tick(); return ok(share * 1.5); },
    });
    expect(result.spentUsd).toBeLessThanOrEqual(budget * 1.5 + 1e-9);
    expect(result.spentUsd).toBeGreaterThan(budget);
    ledger.close();
  });

  it("a budget that runs out mid-scan leaves the rest pending, reports the stop, and a resume with its own budget finishes them", async () => {
    const { ledger, scan, batches } = setupMany(0.2, 12);
    // Each thread overruns its share by 1.9 (a ceiling is checked on receipts), so the pool runs dry before the last batch.
    const first = await runServedBatches({
      ...base(ledger, scan.id, batches), budgetUsd: 0.2, workers: parseWorkerCount("3"),
      run: async (_batch, share) => { await tick(); return ok(share * 1.9); },
    });
    expect(first.spentUsd).toBeLessThanOrEqual(0.2 * 1.9 + 1e-9);
    expect(first.budgetHit).toBe(true);
    const reviewedFirst = ledger.units(scan.id, "reviewed").length;
    expect(reviewedFirst).toBeGreaterThan(0);
    expect(reviewedFirst).toBeLessThan(12);

    // --resume: the same ledger, a new command with a new $5. Earlier spend must not eat into it.
    ledger.releaseClaims(scan.id);
    const pending = ledger.units(scan.id, "pending");
    const rest = batches.filter(batch => pending.some(unit => unit.unitId === batch.units[0]!.id));
    const second = await runServedBatches({
      ...base(ledger, scan.id, rest), budgetUsd: 5, workers: parseWorkerCount("3"),
      run: async (_batch, share) => { await tick(); return ok(Math.min(share, 0.01)); },
    });
    expect(second.budgetHit).toBe(false);
    expect(ledger.units(scan.id, "reviewed")).toHaveLength(12);
    ledger.close();
  });

  it("a resumed run is held to its own budget, not to the larger budget the scan started with", async () => {
    const { ledger, scan, batches } = setupMany(100, 20);
    const result = await runServedBatches({
      ...base(ledger, scan.id, batches), budgetUsd: 0.05, workers: parseWorkerCount("2"),
      run: async (_batch, share) => { await tick(); return ok(share); },
    });
    expect(result.spentUsd).toBeLessThanOrEqual(0.05 + 1e-9);
    expect(ledger.getScan(scan.id)!.spentUsd).toBeLessThanOrEqual(0.05 + 1e-9);
    ledger.close();
  });
});

describe("serve mode: a batch that ended without being reviewed is not run again in the same run", () => {
  it("a thread that hit its cost ceiling is run once, not once per attempt, and stays pending", async () => {
    const { ledger, scan, batches } = setupMany(5, 3);
    const calls = new Map<number, number>();
    const result = await runServedBatches({
      ...base(ledger, scan.id, batches), budgetUsd: 5, workers: parseWorkerCount("2"),
      run: async (batch, share) => {
        calls.set(batch.index, (calls.get(batch.index) ?? 0) + 1);
        return { reviewed: false, budgetExhausted: true, timedOut: false, failed: false, costUsd: share, threadId: "t-ceiling" };
      },
    });
    expect([...calls.values()]).toEqual([1, 1, 1]);
    expect(ledger.units(scan.id, "pending")).toHaveLength(3);
    expect(result.spentUsd).toBeLessThanOrEqual(5 + 1e-9);
    ledger.close();
  });

  it("a timed-out batch and a batch with unopened units are each run once", async () => {
    const { ledger, scan, batches } = setupMany(5, 2);
    const calls = new Map<number, number>();
    await runServedBatches({
      ...base(ledger, scan.id, batches), budgetUsd: 5,
      run: async batch => {
        calls.set(batch.index, (calls.get(batch.index) ?? 0) + 1);
        if (batch.index === 0) return { reviewed: false, budgetExhausted: false, timedOut: false, batchTimedOut: true, failed: false, costUsd: 0.01, threadId: "t-slow" };
        return { ...ok(0.01), notOpenedUnitIds: ["u1"] };
      },
    });
    expect([...calls.values()]).toEqual([1, 1]);
    expect(ledger.units(scan.id, "pending")).toHaveLength(2);
    ledger.close();
  });

  it("a transient failure is still retried", async () => {
    const { ledger, scan, batches } = setupMany(5, 1);
    let calls = 0;
    await runServedBatches({
      ...base(ledger, scan.id, batches), budgetUsd: 5, retries: 2,
      run: async () => { calls++; return calls === 1 ? fail("provider_connection", true, "reset") : ok(0.01); },
    });
    expect(calls).toBe(2);
    expect(ledger.units(scan.id, "reviewed")).toHaveLength(1);
    ledger.close();
  });
});

describe("serve mode and --resume", () => {
  it("released claims are run again and a stale lease result never reverts a reviewed unit", async () => {
    const { ledger, scan, batches } = setup(10, 3);
    const coordinator = new LedgerCoordinator(ledger, serveCoordinatorOptions({ batchTimeoutSeconds: 60 }));
    const stale = coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: Date.now() })!;
    expect(ledger.units(scan.id, "claimed").map(unit => unit.unitId)).toEqual(["a"]);
    // Another run reviewed the second batch; then --resume releases the old coordinator's claims.
    ledger.mark(scan.id, ["b"], { status: "reviewed" });
    ledger.releaseClaims(scan.id);
    expect(ledger.units(scan.id, "claimed")).toEqual([]);

    const ran: number[] = [];
    await runServedBatches({
      ...base(ledger, scan.id, batches), run: async batch => { ran.push(batch.index); return ok(); },
    });
    expect(ran.sort()).toEqual([0, 2]);
    expect(ledger.units(scan.id, "reviewed").map(unit => unit.unitId).sort()).toEqual(["a", "b", "c"]);

    // The stale worker finally reports a failure: its lease is gone, so no unit goes back to pending.
    try {
      coordinator.result({ scanId: scan.id, batch: stale.batch, result: { leaseId: stale.leaseId, reviewed: false, failureCause: "x" } });
    } catch { /* a refused late result is fine */ }
    expect(ledger.units(scan.id, "reviewed")).toHaveLength(3);
    ledger.close();
  });
});

describe("serveFlagWarnings", () => {
  it("warns when refused-batch re-runs are combined with serve mode, and only then", () => {
    const serve = { kind: "serve", workers: parseWorkerCount("2") } as const;
    expect(serveFlagWarnings(serve, { fallbackModel: "m" })).toMatch(/--fallback-model/);
    expect(serveFlagWarnings(serve, { rerunRefused: true })).toMatch(/--rerun-refused/);
    expect(serveFlagWarnings(serve, {})).toBeUndefined();
    expect(serveFlagWarnings({ kind: "inline" }, { fallbackModel: "m" })).toBeUndefined();
  });
});
