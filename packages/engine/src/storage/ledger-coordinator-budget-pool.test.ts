import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoverageLedger } from "./coverage-ledger.js";
import { LedgerCoordinator, resetCoordinatorRateLimits, type LedgerCoordinatorOptions } from "./ledger-coordinator.js";

const dirs: string[] = [];
const gitHead = "a".repeat(40);
afterEach(() => {
  resetCoordinatorRateLimits();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(count: number, scanBudgetUsd: number, options: LedgerCoordinatorOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "coord-pool-"));
  dirs.push(dir);
  const dbPath = join(dir, "db.sqlite");
  const ledger = new CoverageLedger(dbPath);
  const units = Array.from({ length: count }, (_, i) => ({ id: `u${i}`, kind: "exec", path: `f${i}.js`, startLine: 1, batch: i }));
  const scan = ledger.createScan({ folder: "/repo", label: "/repo", gitHead, batchSize: 1, budgetUsd: scanBudgetUsd }, units);
  return { dbPath, ledger, scan, coordinator: new LedgerCoordinator(ledger, { leaseTtlMs: 1_000, ...options }) };
}

describe("budget pool of one run", () => {
  it("hands out shares from the run's budget, not from what is left of the scan's first budget", () => {
    // The scan began with $5 and earlier runs spent $4.99. A resumed run with its own $5 can still work.
    const { ledger, scan, coordinator } = setup(4, 5, { budgetPool: { totalUsd: 5, spentBeforeUsd: 4.99 } });
    ledger.addSpend(scan.id, 4.99);
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    expect(claim).not.toBeNull();
    expect(claim.budgetShareUsd).toBeGreaterThan(0.5);
    ledger.close();
  });

  it("stops handing out money once this run's own budget is spent, even if the scan's budget is larger", () => {
    const { ledger, scan, coordinator } = setup(4, 100, { budgetPool: { totalUsd: 1, spentBeforeUsd: 0 }, batchCeilingUsd: 1 });
    const first = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    coordinator.result({ scanId: scan.id, batch: first.batch, nowMs: 1_001, result: { leaseId: first.leaseId, reviewed: true, costUsd: first.budgetShareUsd } });
    // The first batch took its whole share, which was a quarter of the run's budget at most; spend the rest the same way.
    let spentThisRun = first.budgetShareUsd;
    for (let i = 0; i < 20; i++) {
      const outcome = coordinator.claimOutcome({ scanId: scan.id, nowMs: 1_002 + i });
      if (!outcome.claim) break;
      coordinator.result({ scanId: scan.id, batch: outcome.claim.batch, nowMs: 1_002 + i, result: { leaseId: outcome.claim.leaseId, reviewed: true, costUsd: outcome.claim.budgetShareUsd } });
      spentThisRun += outcome.claim.budgetShareUsd;
    }
    expect(spentThisRun).toBeLessThanOrEqual(1 + 1e-9);
    expect(ledger.getScan(scan.id)!.spentUsd).toBeLessThanOrEqual(1 + 1e-9);
    ledger.close();
  });

  it("honors both the current budget pool and pinned request limits", () => {
    const { ledger, scan, coordinator } = setup(4, 100, { budgetPool: { totalUsd: 2, spentBeforeUsd: 50 } });
    try {
      ledger.addSpend(scan.id, 50);
      const request = { scanId: scan.id, gitHead, batch: 0, nowMs: 1_000 };
      expect(coordinator.claimPinnedSource({ ...request, minBudgetUsd: 1.1 })).toBeNull();
      expect(ledger.activeLeases(scan.id)).toEqual([]);
      expect(coordinator.claimPinnedSource({ ...request, minBudgetUsd: 0.5, maxBudgetUsd: 0.75 }))
        .toMatchObject({ batch: 0, budgetShareUsd: 0.75 });
    } finally {
      ledger.close();
    }
  });

  it("without a pool the scan's own budget and spend apply, as before", () => {
    const { ledger, scan, coordinator } = setup(2, 5);
    ledger.addSpend(scan.id, 5);
    expect(coordinator.claimOutcome({ scanId: scan.id, nowMs: 1_000 })).toEqual({ claim: null, reason: "budget_exhausted" });
    ledger.close();
  });
});

describe("excludeBatches", () => {
  it("skips the batches a caller is done with and leaves them pending", () => {
    const { ledger, scan, coordinator } = setup(3, 10);
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000, excludeBatches: new Set([0, 1]) })!;
    expect(claim.batch).toBe(2);
    expect(ledger.units(scan.id, "pending").map(unit => unit.unitId).sort()).toEqual(["u0", "u1"]);
    coordinator.result({ scanId: scan.id, batch: 2, nowMs: 1_001, result: { leaseId: claim.leaseId, reviewed: true, costUsd: 0 } });
    expect(coordinator.claimOutcome({ scanId: scan.id, nowMs: 1_002, excludeBatches: new Set([0, 1]) })).toEqual({ claim: null, reason: "no_pending" });
    // Without the exclusion the same batches are still there to claim.
    expect(coordinator.claim({ scanId: scan.id, nowMs: 1_003 })?.batch).toBe(0);
    ledger.close();
  });

  it("does not split the pool across batches that were excluded", () => {
    const { ledger, scan, coordinator } = setup(10, 10, { batchCeilingUsd: 10 });
    const all = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    coordinator.result({ scanId: scan.id, batch: all.batch, nowMs: 1_001, result: { leaseId: all.leaseId, reviewed: true, costUsd: 0 } });
    const excluded = new Set([1, 2, 3, 4, 5, 6, 7, 8]);
    const last = coordinator.claim({ scanId: scan.id, nowMs: 1_002, excludeBatches: excluded })!;
    expect(last.batch).toBe(9);
    expect(last.budgetShareUsd).toBeCloseTo(10, 6);
    ledger.close();
  });
});

it("counts settled spend and unresolved reservations across attached batch sessions", () => {
  const { dbPath, ledger } = setup(1, 1);
  const batchKey = "b".repeat(64);
  const create = (session: string, key: string) => ledger.createScan({
    attachedSessionId: session, attachedBatchKey: key, folder: "/repo", label: "/repo", gitHead,
    batchSize: 1, budgetUsd: 1, executionMode: "pinned-source",
  }, [{ id: "u", kind: "other", path: "file.ts", batch: 0 }]);
  try {
    const coordinator = new LedgerCoordinator(ledger, { leaseTtlMs: 1_000 });
    const settled = create("settled", batchKey);
    const running = create("running", batchKey);
    const unrelated = create("other", "c".repeat(64));
    const hold = (scanId: string) => coordinator.claimPinnedSource({ scanId, gitHead, nowMs: 1_000, maxBudgetUsd: 0.4 })!;
    const first = hold(settled.id);
    hold(running.id);
    hold(unrelated.id);
    expect(ledger.attachedBatchExposureUsd(batchKey)).toBeCloseTo(0.8);
    ledger.transaction(() => {
      ledger.addSpend(settled.id, 0.125);
      ledger.closeLease(first.leaseId, "completed", 1_001);
    });
    expect(ledger.attachedBatchExposureUsd(batchKey)).toBeCloseTo(0.525);
    expect(ledger.attachedBatchExposureUsd("c".repeat(64))).toBeCloseTo(0.4);
    expect(ledger.attachedBatchExposureUsd("d".repeat(64))).toBe(0);
    const reopened = new CoverageLedger(dbPath);
    try {
      expect(reopened.attachedBatchExposureUsd(batchKey)).toBeCloseTo(0.525);
    } finally {
      reopened.close();
    }
  } finally {
    ledger.close();
  }
});
