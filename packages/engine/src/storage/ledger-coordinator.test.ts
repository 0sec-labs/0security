import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LEASE_EXPIRED_REASON } from "./batch-lease.js";
import { osecDB } from "./database.js";
import { CoverageLedger } from "./coverage-ledger.js";
import { directorySnapshotKey, LedgerCoordinator, resetCoordinatorRateLimits } from "./ledger-coordinator.js";

const dirs: string[] = [];
afterEach(() => {
  resetCoordinatorRateLimits();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const units = [
  { id: "a", kind: "http-route", path: "a.js", startLine: 1, batch: 0 },
  { id: "b", kind: "http-route", path: "b.js", startLine: 2, batch: 0 },
  { id: "c", kind: "exec", path: "c.js", startLine: 3, batch: 1 },
  { id: "d", kind: "exec", path: "d.js", startLine: 4, batch: 1 },
  { id: "e", kind: "other", path: "lib", files: ["lib/x.js"], batch: 2 },
];

function setup(leaseTtlMs = 60_000) {
  const dir = mkdtempSync(join(tmpdir(), "coord-"));
  dirs.push(dir);
  const ledger = new CoverageLedger(join(dir, "db.sqlite"));
  const scan = ledger.createScan({ folder: "/repo", label: "/repo", gitHead: "abc", batchSize: 8, budgetUsd: 10 }, units);
  const coordinator = new LedgerCoordinator(ledger, { leaseTtlMs });
  return { ledger, scan, coordinator, path: join(dir, "db.sqlite") };
}

/** Fake worker: claim → optional renew → result, never opens the DB itself. */
async function fakeWorker(
  coordinator: LedgerCoordinator,
  scanId: string,
  work: (claim: NonNullable<ReturnType<LedgerCoordinator["claim"]>>) => { costUsd: number; threadId: string; findings?: unknown; reviewed?: boolean },
  opts: { gitHead?: string; nowMs?: number } = {},
) {
  const claim = coordinator.claim({ scanId, gitHead: opts.gitHead ?? "abc", nowMs: opts.nowMs });
  if (!claim) return null;
  const out = work(claim);
  return coordinator.result({
    scanId,
    batch: claim.batch,
    nowMs: opts.nowMs,
    result: {
      leaseId: claim.leaseId,
      reviewed: out.reviewed ?? true,
      costUsd: out.costUsd,
      threadId: out.threadId,
      findings: out.findings ?? [{ title: `finding-${claim.batch}` }],
    },
  });
}

describe("LedgerCoordinator", () => {
  it("does not double-claim the same batch to two workers", () => {
    const { coordinator, scan, ledger } = setup();
    const first = coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: 1_000 });
    const second = coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: 1_001 });
    expect(first?.batch).toBe(0);
    expect(second?.batch).toBe(1);
    expect(first!.leaseId).not.toBe(second!.leaseId);
    expect(ledger.units(scan.id, "claimed").map(unit => unit.unitId).sort()).toEqual(["a", "b", "c", "d"]);
    const third = coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: 1_002 });
    expect(third?.batch).toBe(2);
    expect(coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: 1_003 })).toBeNull();
    ledger.close();
  });

  it("expires a lease and re-queues the batch for another worker", () => {
    const { coordinator, scan, ledger } = setup(1_000);
    const claim = coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: 10_000 })!;
    expect(claim.batch).toBe(0);
    expect(coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: 10_500 })?.batch).toBe(1);

    const expired = coordinator.expireLeases(scan.id, 11_000);
    expect(expired).toEqual([{ leaseId: claim.leaseId, batch: 0, unitIds: ["a", "b"] }]);
    expect(ledger.units(scan.id, "pending").filter(unit => unit.batch === 0).every(unit => unit.reason === LEASE_EXPIRED_REASON)).toBe(true);
    expect(ledger.activeLease(claim.leaseId)).toBeUndefined();

    const again = coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: 11_001 })!;
    expect(again.batch).toBe(0);
    expect(again.leaseId).not.toBe(claim.leaseId);
    ledger.close();
  });

  it("keeps a slow worker's findings and spend when its lease expired and the batch was re-claimed", () => {
    const { coordinator, scan, ledger } = setup(1_000);
    const claim = coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: 20_000 })!;
    coordinator.expireLeases(scan.id, 21_000);
    const other = coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: 21_100 })!;
    expect(other.batch).toBe(0);

    const late = coordinator.result({
      scanId: scan.id, batch: claim.batch, nowMs: 21_200,
      result: { leaseId: claim.leaseId, reviewed: true, costUsd: 0.4, threadId: "late-thread", findings: [{ title: "late-finding" }] },
    });
    expect(late.accepted).toBe("late");
    expect(late.unitsMarkedReviewed).toBe(true);
    expect(ledger.batchFindings(scan.id, 0).some(row => row.late && JSON.stringify(row.findings).includes("late-finding"))).toBe(true);
    expect(ledger.getScan(scan.id)?.spentUsd).toBe(0.4);
    expect(ledger.getScan(scan.id)?.threadIds).toContain("late-thread");
    expect(ledger.units(scan.id, "reviewed").map(unit => unit.unitId).sort()).toEqual(["a", "b"]);

    // The re-claimer finishes later: its spend counts too, and it does not review the units a second time.
    const second = coordinator.result({
      scanId: scan.id, batch: other.batch, nowMs: 21_300,
      result: { leaseId: other.leaseId, reviewed: true, costUsd: 0.25, threadId: "live-thread", findings: [{ title: "live" }] },
    });
    expect(second.unitsMarkedReviewed).toBe(false);
    expect(ledger.getScan(scan.id)?.spentUsd).toBeCloseTo(0.65);
    expect(ledger.units(scan.id, "reviewed").map(unit => unit.unitId).sort()).toEqual(["a", "b"]);
    ledger.close();
  });

  it("records spend and threads for complete results and never drops them", async () => {
    const { coordinator, scan, ledger } = setup();
    const one = await fakeWorker(coordinator, scan.id, claim => ({ costUsd: 0.11, threadId: `t-${claim.batch}` }), { nowMs: 30_000 });
    const two = await fakeWorker(coordinator, scan.id, claim => ({ costUsd: 0.22, threadId: `t-${claim.batch}` }), { nowMs: 30_100 });
    expect(one?.accepted).toBe("complete");
    expect(two?.accepted).toBe("complete");
    expect(ledger.getScan(scan.id)?.spentUsd).toBeCloseTo(0.33);
    expect(ledger.getScan(scan.id)?.threadIds).toEqual(["t-0", "t-1"]);
    expect(ledger.units(scan.id, "reviewed")).toHaveLength(4);
    ledger.close();
  });

  it("renews a live lease and refuses a foreign lease id", () => {
    const { coordinator, scan, ledger } = setup(5_000);
    const claim = coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: 40_000 })!;
    const renewed = coordinator.renew({ scanId: scan.id, batch: claim.batch, leaseId: claim.leaseId, nowMs: 41_000 });
    expect(renewed.expiresAtMs).toBe(41_000 + 5_000);
    expect(() => coordinator.renew({ scanId: scan.id, batch: claim.batch, leaseId: "lease-nope", nowMs: 41_100 })).toThrow(/not found|expired/i);
    ledger.close();
  });

  it("refuses a worker on a different git HEAD", () => {
    const { coordinator, scan, ledger } = setup();
    expect(() => coordinator.claim({ scanId: scan.id, gitHead: "other", nowMs: 1 })).toThrow(/git HEAD/);
    ledger.close();
  });

  it("shows claimed units as pending in coverage summaries", () => {
    const { coordinator, scan, ledger } = setup();
    coordinator.claim({ scanId: scan.id, gitHead: "abc", nowMs: 1 });
    const summary = ledger.summary(scan.id);
    expect(summary.entryPoints.pending).toBeGreaterThan(0);
    expect(summary.complete).toBe(false);
    ledger.close();
  });
});

it("settles a directory snapshot reservation only against the original digest", () => {
  const dir = mkdtempSync(join(tmpdir(), "coord-directory-"));
  dirs.push(dir);
  const path = join(dir, "db.sqlite");
  const snapshotDigest = "a".repeat(64);
  const ledger = new CoverageLedger(path);
  const db = new osecDB(path);
  try {
    const scan = ledger.createScan({ folder: "/source", label: "/source", batchSize: 2,
      budgetUsd: 1, executionMode: "pinned-source", attachedSelectionKey: directorySnapshotKey(snapshotDigest) }, units.slice(0, 2));
    const coordinator = new LedgerCoordinator(ledger);
    expect(() => coordinator.claimPinnedSource({ scanId: scan.id, snapshotDigest: "b".repeat(64),
      requirePinnedMode: true })).toThrow(/snapshot does not match/);
    const claim = coordinator.claimPinnedSource({ scanId: scan.id, snapshotDigest, requirePinnedMode: true })!;
    db.createScan({ target: "fixture", depth: "default", format: "json" }, claim.runId);
    const receipt = { scanId: scan.id, batch: claim.batch, leaseId: claim.leaseId, runId: claim.runId,
      snapshotDigest, reviewed: true, costUsd: 0.12, unitIds: claim.units.map(unit => unit.unitId) };
    db.completeScan(claim.runId, { source: "pi-committed-review", receipt: { ...receipt, snapshotDigest: "b".repeat(64) } });
    expect(coordinator.reconcilePinnedSource(claim.leaseId)).toBe("pending");
    expect(ledger.getScan(scan.id)?.spentUsd).toBe(0);
    db.completeScan(claim.runId, { source: "pi-committed-review", receipt });
    expect(coordinator.reconcilePinnedSource(claim.leaseId)).toBe("settled");
    expect(coordinator.reconcilePinnedSource(claim.leaseId)).toBe("complete");
    expect(ledger.getScan(scan.id)?.spentUsd).toBe(0.12);
  } finally {
    db.close();
    ledger.close();
  }
});

describe("committed-source reservations", () => {
  it("retains an unknown attempt and reserves its spend across coordinator restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "coord-pinned-"));
    dirs.push(dir);
    const path = join(dir, "db.sqlite");
    const head = "a".repeat(40);
    const first = new CoverageLedger(path);
    const scan = first.createScan({ folder: "/repo", label: "/repo", gitHead: head, batchSize: 8, budgetUsd: 1 }, units);
    const initial = new LedgerCoordinator(first, { leaseTtlMs: 1 });
    expect(() => initial.claimPinnedSource({ scanId: scan.id, gitHead: "b".repeat(40) })).toThrow(/does not match/);
    const claim = initial.claimPinnedSource({ scanId: scan.id, gitHead: head, nowMs: 1000 })!;
    expect(claim.budgetShareUsd).toBeCloseTo(1 / 3);
    first.close();

    const second = new CoverageLedger(path);
    try {
      const coordinator = new LedgerCoordinator(second);
      expect(coordinator.expireLeases(scan.id, 10_000)).toEqual([]);
      expect(() => second.releaseClaims(scan.id)).toThrow(
        `Scan ${scan.id} has 1 committed-source batch with unresolved usage and $0.333333 reserved. Resume is blocked to prevent replay.`,
      );
      expect(second.units(scan.id, "claimed").map(unit => unit.unitId)).toEqual(["a", "b"]);
      second.mark(scan.id, ["a", "b"], { status: "pending", reason: "stale scheduler update" });
      expect(second.reviveAsReviewed(scan.id, ["a", "b"], "late-ordinary-result")).toEqual([]);
      expect(second.units(scan.id, "claimed").map(unit => unit.unitId)).toEqual(["a", "b"]);
      const ordinary = coordinator.claim({ scanId: scan.id, gitHead: head, nowMs: 10_000 })!;
      expect(ordinary.batch).toBe(1);
      expect(ordinary.budgetShareUsd).toBeCloseTo(1 / 3);
      const terminal = { scanId: scan.id, batch: claim.batch, leaseId: claim.leaseId, runId: claim.runId, gitHead: head, reviewed: true, costUsd: 0.12, unitIds: claim.units.map(unit => unit.unitId) };
      expect(() => coordinator.result({ scanId: scan.id, batch: claim.batch, result: { leaseId: claim.leaseId, reviewed: true, costUsd: 0.1 } })).toThrow(/does not match/);
      expect(coordinator.reconcilePinnedSource(claim.leaseId, 10_001)).toBe("pending");
      const db = new osecDB(path);
      try {
        db.createScan({ target: "fixture", depth: "default", format: "json" }, claim.runId);
        for (const change of [{ runId: "wrong" }, { gitHead: "b".repeat(40) }, { costUsd: 0.34 }, { unitIds: ["a", "a"] }]) {
          db.completeScan(claim.runId, { source: "pi-committed-batch", receipt: { ...terminal, ...change } });
          expect(coordinator.reconcilePinnedSource(claim.leaseId, 10_002)).toBe("pending");
        }
        expect(second.getScan(scan.id)?.spentUsd).toBe(0);
        db.completeScan(claim.runId, { source: "pi-committed-batch", receipt: terminal });
      } finally { db.close(); }

      const afterReceipt = new CoverageLedger(path);
      try {
        const restarted = new LedgerCoordinator(afterReceipt);
        expect(restarted.reconcilePinnedSource(claim.leaseId, 10_003)).toBe("settled");
        expect(afterReceipt.units(scan.id, "reviewed").map(unit => unit.unitId)).toEqual(["a", "b"]);
        expect(afterReceipt.getScan(scan.id)).toMatchObject({ spentUsd: 0.12, threadIds: [claim.runId] });
        expect(restarted.reconcilePinnedSource(claim.leaseId, 10_004)).toBe("complete");
        expect(afterReceipt.getScan(scan.id)?.spentUsd).toBe(0.12);
      } finally { afterReceipt.close(); }
    } finally { second.close(); }
  });

  it("settles a measured cancelled run without claiming it was reviewed", () => {
    const { coordinator, ledger, path } = setup();
    try {
      const head = "a".repeat(40);
      const scan = ledger.createScan({ folder: "/repo", label: "/repo", gitHead: head, batchSize: 8, budgetUsd: 1 }, units);
      const claim = coordinator.claimPinnedSource({ scanId: scan.id, gitHead: head })!;
      const db = new osecDB(path);
      try {
        db.createScan({ target: "fixture", depth: "default", format: "json" }, claim.runId);
        db.completeScan(claim.runId, { source: "pi-committed-batch", receipt: {
          scanId: scan.id, batch: claim.batch, leaseId: claim.leaseId, runId: claim.runId, gitHead: head,
          reviewed: false, costUsd: 0.1, failureCause: "cancelled", unitIds: claim.units.map(unit => unit.unitId),
        } });
      } finally { db.close(); }
      expect(coordinator.reconcilePinnedSource(claim.leaseId)).toBe("settled");
      expect(ledger.units(scan.id, "pending")).toHaveLength(units.length);
      expect(ledger.getScan(scan.id)?.spentUsd).toBe(0.1);
      expect(ledger.unitResults(scan.id).every(row => row.failureCause === "cancelled")).toBe(true);
    } finally { ledger.close(); }
  });
});
