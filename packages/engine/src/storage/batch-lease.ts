/**
 * Lease states for multi-worker batch claims. A lease is active, expired, or completed;
 * transitions are total over the discriminant so callers do not scatter status checks.
 */

export const LEASE_EXPIRED_REASON = "lease expired";

/** Extra seconds added to --batch-timeout for a lease (design: batch-timeout + 120 s). */
export const LEASE_GRACE_SECONDS = 120;

/** Default --batch-timeout in seconds when the coordinator is not given one. */
export const DEFAULT_BATCH_TIMEOUT_SECONDS = 900;

export function defaultLeaseTtlMs(batchTimeoutSeconds = DEFAULT_BATCH_TIMEOUT_SECONDS): number {
  return (Math.max(1, batchTimeoutSeconds) + LEASE_GRACE_SECONDS) * 1000;
}

export interface AttachedReviewReservation {
  engineId: string;
  sessionId: string;
  files: number;
  pathsDigest: string;
  model: string;
}

export type ActiveLease = {
  status: "active";
  leaseId: string;
  scanId: string;
  batch: number;
  unitIds: readonly string[];
  budgetShareUsd: number;
  expiresAtMs: number;
  createdAtMs: number;
  /** Exact local execution that owns this non-replayable reservation. */
  pinnedRunId?: string;
  attachedReview?: AttachedReviewReservation;
};

export type ExpiredLease = {
  status: "expired";
  leaseId: string;
  scanId: string;
  batch: number;
  expiredAtMs: number;
};

export type CompletedLease = {
  status: "completed";
  leaseId: string;
  scanId: string;
  batch: number;
  completedAtMs: number;
  costUsd: number;
  threadId?: string;
};

export type BatchLease = ActiveLease | ExpiredLease | CompletedLease;

export type LeaseTransition =
  | { kind: "renew"; expiresAtMs: number }
  | { kind: "expire"; atMs: number }
  | { kind: "complete"; atMs: number; costUsd: number; threadId?: string };

export type LeaseTransitionResult =
  | { ok: true; lease: BatchLease }
  | { ok: false; reason: "not_active" | "protected" | "unknown" };

/** Apply one transition to an active lease. Other statuses reject. */
export function applyLeaseTransition(lease: BatchLease, transition: LeaseTransition): LeaseTransitionResult {
  if (lease.status !== "active") return { ok: false, reason: "not_active" };
  if (lease.pinnedRunId !== undefined && transition.kind !== "complete") return { ok: false, reason: "protected" };
  switch (transition.kind) {
    case "renew":
      return { ok: true, lease: { ...lease, expiresAtMs: transition.expiresAtMs } };
    case "expire":
      return {
        ok: true,
        lease: { status: "expired", leaseId: lease.leaseId, scanId: lease.scanId, batch: lease.batch, expiredAtMs: transition.atMs },
      };
    case "complete":
      return {
        ok: true,
        lease: {
          status: "completed",
          leaseId: lease.leaseId,
          scanId: lease.scanId,
          batch: lease.batch,
          completedAtMs: transition.atMs,
          costUsd: transition.costUsd,
          ...(transition.threadId ? { threadId: transition.threadId } : {}),
        },
      };
    default: {
      const _exhaustive: never = transition;
      return _exhaustive;
    }
  }
}

export function isActiveLease(lease: BatchLease): lease is ActiveLease {
  return lease.status === "active";
}

export function leaseIsExpired(lease: ActiveLease, nowMs: number): boolean {
  return lease.pinnedRunId === undefined && nowMs >= lease.expiresAtMs;
}
