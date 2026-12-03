/**
 * Single-writer coordinator for multi-worker batched scans. Owns claim / lease renew /
 * result recording against the coverage ledger. Workers never open the database.
 */
import { randomBytes } from "node:crypto";
import {
  applyLeaseTransition,
  defaultLeaseTtlMs,
  LEASE_EXPIRED_REASON,
  type ActiveLease,
  type BatchLease,
} from "./batch-lease.js";
import type { CoverageLedger, LedgerUnit } from "./coverage-ledger.js";

export class CoordinatorError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = "CoordinatorError";
  }
}

export type ClaimRequest = {
  scanId: string;
  /** Worker's git HEAD; refused when the scan recorded a different one. */
  gitHead?: string;
  nowMs?: number;
};

export type ClaimResponse = {
  batch: number;
  leaseId: string;
  expiresAtMs: number;
  budgetShareUsd: number;
  units: LedgerUnit[];
};

export type RenewRequest = {
  scanId: string;
  batch: number;
  leaseId: string;
  nowMs?: number;
};

export type BatchResultInput = {
  leaseId: string;
  reviewed: boolean;
  costUsd?: number;
  threadId?: string;
  notOpenedUnitIds?: readonly string[];
  findings?: unknown;
};

export type ResultRequest = {
  scanId: string;
  batch: number;
  result: BatchResultInput;
  nowMs?: number;
};

export type ResultResponse = {
  accepted: "complete" | "late";
  lease: BatchLease;
  unitsMarkedReviewed: boolean;
};

export type LedgerCoordinatorOptions = {
  /** Lease lifetime in ms (default: --batch-timeout 900s + 120s grace). */
  leaseTtlMs?: number;
  /** Per-batch spending ceiling; defaults to half the remaining room, at least a quarter of the scan budget. */
  batchCeilingUsd?: number;
};

/** Match runBatches: available pool up to the per-batch ceiling. */
function batchBudget(available: number, ceiling: number): number {
  return Math.max(0, Math.min(available, ceiling));
}

function defaultCeiling(budgetUsd: number, liveLeases: number): number {
  return budgetUsd * Math.max(0.25, Math.min(0.5, 1 / Math.max(1, liveLeases + 1)));
}

function newLeaseId(): string {
  return `lease-${randomBytes(6).toString("hex")}`;
}

/**
 * Groups pending units by batch number (ascending). A batch is claimable when it has
 * at least one pending unit and no active lease.
 */
function pendingByBatch(units: readonly LedgerUnit[]): Map<number, LedgerUnit[]> {
  const groups = new Map<number, LedgerUnit[]>();
  for (const unit of units) {
    if (unit.status !== "pending") continue;
    const list = groups.get(unit.batch) ?? [];
    list.push(unit);
    groups.set(unit.batch, list);
  }
  return groups;
}

export class LedgerCoordinator {
  readonly #ledger: CoverageLedger;
  readonly #leaseTtlMs: number;
  readonly #batchCeilingUsd: number | undefined;

  constructor(ledger: CoverageLedger, options: LedgerCoordinatorOptions = {}) {
    this.#ledger = ledger;
    this.#leaseTtlMs = options.leaseTtlMs ?? defaultLeaseTtlMs();
    this.#batchCeilingUsd = options.batchCeilingUsd;
  }

  get ledger(): CoverageLedger {
    return this.#ledger;
  }

  /** Re-queue units whose leases have lapsed. Idempotent. */
  expireLeases(scanId: string, nowMs = Date.now()): ExpiredSummary[] {
    const expired: ExpiredSummary[] = [];
    this.#ledger.transaction(() => {
      for (const lease of this.#ledger.activeLeases(scanId)) {
        if (lease.expiresAtMs > nowMs) continue;
        const next = applyLeaseTransition(lease, { kind: "expire", atMs: nowMs });
        if (!next.ok || next.lease.status !== "expired") continue;
        this.#ledger.deleteLease(lease.leaseId);
        this.#ledger.mark(scanId, lease.unitIds, { status: "pending", reason: LEASE_EXPIRED_REASON }, new Date(nowMs));
        expired.push({ leaseId: lease.leaseId, batch: lease.batch, unitIds: lease.unitIds });
      }
    });
    return expired;
  }

  claim(input: ClaimRequest): ClaimResponse | null {
    const nowMs = input.nowMs ?? Date.now();
    this.expireLeases(input.scanId, nowMs);
    const scan = this.#ledger.getScan(input.scanId);
    if (!scan) throw new CoordinatorError("Scan not found.", 404);
    if (scan.gitHead !== undefined && input.gitHead !== undefined && scan.gitHead !== input.gitHead) {
      throw new CoordinatorError(`Worker git HEAD ${input.gitHead} does not match scan ${scan.gitHead}.`, 409);
    }

    return this.#ledger.transaction(() => {
      const live = this.#ledger.activeLeases(input.scanId);
      const leasedBatches = new Set(live.map(lease => lease.batch));
      const groups = pendingByBatch(this.#ledger.units(input.scanId));
      const nextBatch = [...groups.keys()].sort((a, b) => a - b).find(batch => !leasedBatches.has(batch));
      if (nextBatch === undefined) return null;

      const units = groups.get(nextBatch)!;
      const reserved = live.reduce((sum, lease) => sum + lease.budgetShareUsd, 0);
      const remainingBatches = [...groups.keys()].filter(batch => !leasedBatches.has(batch)).length;
      const room = Math.max(0, scan.budgetUsd - scan.spentUsd - reserved);
      // Design: left minus live shares, divided by batches not started, then capped like batchBudget.
      const even = remainingBatches > 0 ? room / remainingBatches : 0;
      const ceiling = this.#batchCeilingUsd ?? defaultCeiling(scan.budgetUsd, live.length);
      const budgetShareUsd = batchBudget(even, ceiling);
      const lease: ActiveLease = {
        status: "active",
        leaseId: newLeaseId(),
        scanId: input.scanId,
        batch: nextBatch,
        unitIds: units.map(unit => unit.unitId),
        budgetShareUsd,
        expiresAtMs: nowMs + this.#leaseTtlMs,
        createdAtMs: nowMs,
      };
      this.#ledger.mark(input.scanId, lease.unitIds, { status: "claimed" }, new Date(nowMs));
      this.#ledger.putActiveLease(lease);
      return {
        batch: lease.batch,
        leaseId: lease.leaseId,
        expiresAtMs: lease.expiresAtMs,
        budgetShareUsd: lease.budgetShareUsd,
        units,
      };
    });
  }

  renew(input: RenewRequest): ActiveLease {
    const nowMs = input.nowMs ?? Date.now();
    this.expireLeases(input.scanId, nowMs);
    return this.#ledger.transaction(() => {
      const lease = this.#ledger.activeLease(input.leaseId);
      if (!lease || lease.scanId !== input.scanId || lease.batch !== input.batch) {
        throw new CoordinatorError("Lease not found or expired.", 404);
      }
      const next = applyLeaseTransition(lease, { kind: "renew", expiresAtMs: nowMs + this.#leaseTtlMs });
      if (!next.ok || next.lease.status !== "active") throw new CoordinatorError("Lease not active.", 409);
      this.#ledger.putActiveLease(next.lease);
      return next.lease;
    });
  }

  result(input: ResultRequest): ResultResponse {
    const nowMs = input.nowMs ?? Date.now();
    this.expireLeases(input.scanId, nowMs);
    const { result } = input;
    return this.#ledger.transaction(() => {
      const lease = this.#ledger.activeLease(result.leaseId);
      const costUsd = result.costUsd ?? 0;
      const findings = result.findings ?? [];

      if (lease && lease.scanId === input.scanId && lease.batch === input.batch) {
        const completed = applyLeaseTransition(lease, {
          kind: "complete",
          atMs: nowMs,
          costUsd,
          ...(result.threadId ? { threadId: result.threadId } : {}),
        });
        if (!completed.ok || completed.lease.status !== "completed") throw new CoordinatorError("Lease could not complete.", 409);
        this.#ledger.deleteLease(lease.leaseId);
        if (result.threadId) this.#ledger.addThread(input.scanId, result.threadId, new Date(nowMs));
        if (costUsd) this.#ledger.addSpend(input.scanId, costUsd, new Date(nowMs));
        this.#ledger.appendBatchFindings({ scanId: input.scanId, batch: input.batch, leaseId: result.leaseId, late: false, findings }, new Date(nowMs));
        let unitsMarkedReviewed = false;
        if (result.reviewed) {
          const skipped = new Set(result.notOpenedUnitIds ?? []);
          const opened = lease.unitIds.filter(id => !skipped.has(id));
          if (opened.length) {
            this.#ledger.mark(input.scanId, opened, { status: "reviewed", ...(result.threadId ? { threadId: result.threadId } : {}) }, new Date(nowMs));
            unitsMarkedReviewed = true;
          }
          if (skipped.size) {
            this.#ledger.mark(input.scanId, lease.unitIds.filter(id => skipped.has(id)), { status: "pending", reason: "not opened", ...(result.threadId ? { threadId: result.threadId } : {}) }, new Date(nowMs));
          }
        } else {
          this.#ledger.mark(input.scanId, lease.unitIds, { status: "pending", reason: "thread failed", ...(result.threadId ? { threadId: result.threadId } : {}) }, new Date(nowMs));
        }
        return { accepted: "complete", lease: completed.lease, unitsMarkedReviewed };
      }

      // Late result: lease expired or batch reclaimed. Keep findings, spend and thread; mark reviewed only when units are still pending.
      const expired: BatchLease = {
        status: "expired",
        leaseId: result.leaseId,
        scanId: input.scanId,
        batch: input.batch,
        expiredAtMs: nowMs,
      };
      if (result.threadId) this.#ledger.addThread(input.scanId, result.threadId, new Date(nowMs));
      if (costUsd) this.#ledger.addSpend(input.scanId, costUsd, new Date(nowMs));
      this.#ledger.appendBatchFindings({ scanId: input.scanId, batch: input.batch, leaseId: result.leaseId, late: true, findings }, new Date(nowMs));

      const batchUnits = this.#ledger.units(input.scanId).filter(unit => unit.batch === input.batch);
      const stillPending = batchUnits.length > 0 && batchUnits.every(unit => unit.status === "pending");
      let unitsMarkedReviewed = false;
      if (result.reviewed && stillPending) {
        const ids = batchUnits.map(unit => unit.unitId);
        const skipped = new Set(result.notOpenedUnitIds ?? []);
        const opened = ids.filter(id => !skipped.has(id));
        if (opened.length) {
          this.#ledger.mark(input.scanId, opened, { status: "reviewed", ...(result.threadId ? { threadId: result.threadId } : {}) }, new Date(nowMs));
          unitsMarkedReviewed = true;
        }
      }
      return { accepted: "late", lease: expired, unitsMarkedReviewed };
    });
  }
}

export type ExpiredSummary = { leaseId: string; batch: number; unitIds: readonly string[] };
