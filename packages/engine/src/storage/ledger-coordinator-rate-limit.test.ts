/**
 * Shared rate-limit claim pause: a worker that reports provider_rate_limit makes the coordinator refuse new claims
 * until the backoff ends, including across fresh LedgerCoordinator instances (as the HTTP routes open).
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoverageLedger } from "./coverage-ledger.js";
import {
  isProviderRateLimitCause,
  LedgerCoordinator,
  rateLimitPauseMs,
  resetCoordinatorRateLimits,
} from "./ledger-coordinator.js";

const dirs: string[] = [];
afterEach(() => {
  resetCoordinatorRateLimits();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(count: number, budgetUsd = 10) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "coord-rl-")));
  dirs.push(dir);
  const ledger = new CoverageLedger(join(dir, "db.sqlite"));
  const units = Array.from({ length: count }, (_, i) => ({ id: `u${i}`, kind: "exec", path: `f${i}.js`, startLine: 1, batch: i }));
  const scan = ledger.createScan({ folder: "/repo", label: "/repo", gitHead: "abc", batchSize: 1, budgetUsd }, units);
  const coordinator = new LedgerCoordinator(ledger, { leaseTtlMs: 60_000, budgetPool: { totalUsd: budgetUsd, spentBeforeUsd: 0 } });
  return { ledger, scan, coordinator };
}

describe("rateLimitPauseMs / isProviderRateLimitCause", () => {
  it("grows 1s, 2s, 4s and honours a longer Retry-After, capped at 120s", () => {
    expect(rateLimitPauseMs(1)).toBe(1_000);
    expect(rateLimitPauseMs(2)).toBe(2_000);
    expect(rateLimitPauseMs(3)).toBe(4_000);
    expect(rateLimitPauseMs(1, 9_000)).toBe(9_000);
    expect(rateLimitPauseMs(8, 200_000)).toBe(120_000);
  });

  it("recognises the typed cause workers send", () => {
    expect(isProviderRateLimitCause("provider_rate_limit")).toBe(true);
    expect(isProviderRateLimitCause("provider_connection")).toBe(false);
    expect(isProviderRateLimitCause(undefined)).toBe(false);
  });
});

describe("LedgerCoordinator shared rate-limit pause", () => {
  it("refuses claims after a rate-limit result until the pause ends, and shares the pause across coordinator instances", () => {
    const { ledger, scan, coordinator } = setup(3);
    const first = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    coordinator.result({
      scanId: scan.id, batch: first.batch, nowMs: 1_100,
      result: { leaseId: first.leaseId, reviewed: false, costUsd: 0.01, failureCause: "provider_rate_limit", retryAfterMs: 5_000 },
    });
    expect(coordinator.claimOutcome({ scanId: scan.id, nowMs: 1_200 })).toEqual({
      claim: null, reason: "rate_limited", retryAfterMs: expect.any(Number),
    });
    const paused = coordinator.claimOutcome({ scanId: scan.id, nowMs: 1_200 });
    expect(paused.retryAfterMs).toBeGreaterThan(0);
    expect(paused.retryAfterMs).toBeLessThanOrEqual(5_000);

    // HTTP routes open a new coordinator per request; the pause must still apply.
    const other = new LedgerCoordinator(ledger, { leaseTtlMs: 60_000, budgetPool: { totalUsd: 10, spentBeforeUsd: 0 } });
    expect(other.claimOutcome({ scanId: scan.id, nowMs: 1_200 }).reason).toBe("rate_limited");

    const after = other.claimOutcome({ scanId: scan.id, nowMs: 1_100 + 5_000 + 1 });
    expect(after.claim).not.toBeNull();
    // The rate-limited batch was re-queued, so it is claimable again first.
    expect(after.claim!.batch).toBe(0);
    ledger.close();
  });

  it("lets concurrent claimers take distinct batches until a rate limit stops further claims", () => {
    const { ledger, scan, coordinator } = setup(6, 20);
    const taken = new Set<number>();
    for (let i = 0; i < 3; i++) {
      const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 + i })!;
      expect(taken.has(claim.batch)).toBe(false);
      taken.add(claim.batch);
    }
    expect(taken.size).toBe(3);

    const [hit] = [...taken];
    const lease = ledger.activeLeases(scan.id).find(item => item.batch === hit)!;
    coordinator.result({
      scanId: scan.id, batch: hit!, nowMs: 2_000,
      result: { leaseId: lease.leaseId, reviewed: false, costUsd: 0.01, failureCause: "provider_rate_limit", retryAfterMs: 3_000 },
    });

    expect(coordinator.claimOutcome({ scanId: scan.id, nowMs: 2_100 }).reason).toBe("rate_limited");
    // Live leases keep their batches; only new claims are paused.
    expect(ledger.activeLeases(scan.id).length).toBe(2);
    ledger.close();
  });

  it("resets the streak when a batch is reviewed, and grows the pause on repeated 429s", () => {
    const { ledger, scan, coordinator } = setup(4);
    const a = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    coordinator.result({
      scanId: scan.id, batch: a.batch, nowMs: 1_100,
      result: { leaseId: a.leaseId, reviewed: false, costUsd: 0.01, failureCause: "provider_rate_limit" },
    });
    expect(rateLimitPauseMs(1)).toBe(1_000);
    expect(coordinator.rateLimitUntilMs(scan.id)).toBe(1_100 + 1_000);

    const b = coordinator.claim({ scanId: scan.id, nowMs: 3_000 })!;
    coordinator.result({
      scanId: scan.id, batch: b.batch, nowMs: 3_100,
      result: { leaseId: b.leaseId, reviewed: true, costUsd: 0.05, threadId: "ok" },
    });

    const c = coordinator.claim({ scanId: scan.id, nowMs: 3_200 })!;
    coordinator.result({
      scanId: scan.id, batch: c.batch, nowMs: 3_300,
      result: { leaseId: c.leaseId, reviewed: false, costUsd: 0.01, failureCause: "provider_rate_limit" },
    });
    // Streak reset by the reviewed batch, so the next pause is the first-step 1 s again.
    expect(coordinator.rateLimitUntilMs(scan.id)).toBe(3_300 + 1_000);
    ledger.close();
  });

  it("still enforces the shared budget while rate limits are clear", () => {
    const { ledger, scan, coordinator } = setup(4, 1);
    // Spend the scan dry: no rate-limit pause, claim still refuses.
    ledger.addSpend(scan.id, 1);
    expect(coordinator.claimOutcome({ scanId: scan.id, nowMs: 1_000 })).toEqual({ claim: null, reason: "budget_exhausted" });
    expect(coordinator.rateLimitUntilMs(scan.id)).toBe(0);

    // Fresh pool of $1 on top of prior spend: one claim takes a share.
    const open = new LedgerCoordinator(ledger, { leaseTtlMs: 60_000, batchCeilingUsd: 1, budgetPool: { totalUsd: 1, spentBeforeUsd: 1 } });
    const first = open.claim({ scanId: scan.id, nowMs: 2_000 })!;
    expect(first.budgetShareUsd).toBeGreaterThan(0);
    // A second coordinator with a high minimum sees only the reserved remainder.
    const tight = new LedgerCoordinator(ledger, { leaseTtlMs: 60_000, batchCeilingUsd: 1, minBatchBudgetUsd: 0.9, budgetPool: { totalUsd: 1, spentBeforeUsd: 1 } });
    expect(tight.claimOutcome({ scanId: scan.id, nowMs: 2_001 }).reason).toBe("budget_reserved");
    open.result({
      scanId: scan.id, batch: first.batch, nowMs: 2_100,
      result: { leaseId: first.leaseId, reviewed: true, costUsd: first.budgetShareUsd, threadId: "t-budget" },
    });
    expect(ledger.getScan(scan.id)!.spentUsd).toBeLessThanOrEqual(1 + first.budgetShareUsd + 1e-9);
    ledger.close();
  });
});
