import type { AttachedReviewReservation } from "./batch-lease.js";
/**
 * Single-writer coordinator for multi-worker batched scans. Owns claim / lease renew /
 * result recording against the coverage ledger. Workers never open the database.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  applyLeaseTransition,
  defaultLeaseTtlMs,
  LEASE_EXPIRED_REASON,
  leaseIsExpired,
  type ActiveLease,
  type BatchLease,
} from "./batch-lease.js";
import type { NewUnitResult } from "./unit-results.js";
import { claimReason, type CoverageLedger, type LedgerUnit } from "./coverage-ledger.js";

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
  /** Batches this caller has finished with for now (a ceiling hit, a timeout, units left unopened): they stay pending for `--resume` but are not handed out again. */
  excludeBatches?: ReadonlySet<number>;
  nowMs?: number;
};

export type ClaimRefusal = "no_pending" | "all_leased" | "budget_exhausted" | "budget_reserved" | "rate_limited";

export type ClaimOutcome =
  | { claim: ClaimResponse; reason?: undefined; retryAfterMs?: undefined }
  | { claim: null; reason: ClaimRefusal; /** Remaining pause when reason is rate_limited. */ retryAfterMs?: number };

export type ClaimResponse = {
  batch: number;
  leaseId: string;
  expiresAtMs: number;
  budgetShareUsd: number;
  units: LedgerUnit[];
};

export type PinnedSourceClaim = ClaimResponse & { runId: string };

export const directorySnapshotKey = (digest: string, batchSettings?: string): string =>
  batchSettings ? `batch-directory-snapshot:${digest}:${batchSettings}` : `standalone-directory-snapshot:${digest}`;
function matchesDirectorySnapshot(key: string | undefined, digest: string): boolean {
  return key === directorySnapshotKey(digest) || key?.startsWith(`batch-directory-snapshot:${digest}:`) === true;
}
export const isDirectorySnapshotKey = (key?: string): boolean => /^standalone-directory-snapshot:[a-f0-9]{64}$/.test(key ?? "");

export type PinnedSourceReceipt = {
  scanId: string;
  batch: number;
  leaseId: string;
  gitHead?: string;
  snapshotDigest?: string;
  runId: string;
  costUsd: number;
  reviewed: boolean;
  failureCause?: string;
  unitIds: readonly string[];
  unitResults?: readonly NewUnitResult[];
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
  /** Why a non-reviewed batch failed (recorded as the unit failure cause). */
  failureCause?: string;
  /** The failure is final (not transient, or the worker used up its retries): park the units as `failed` now instead of re-queuing them. */
  permanent?: boolean;
  /**
   * How long the provider asked this worker to wait after a rate limit (ms). When `failureCause` is
   * `provider_rate_limit`, the coordinator hands out no new claim until at least this long has passed, so every
   * worker that shares the account slows down together.
   */
  retryAfterMs?: number;
  /** Optional echo of the batch's unit ids; must equal the lease's when present. */
  unitIds?: readonly string[];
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

/** The money one run may spend. Defaults to the scan's own budget and spend, which is right for a first run. */
export type BudgetPool = {
  /** This run's `--budget`: a resumed run gets its own, as an inline run does. */
  totalUsd: number;
  /** What the scan had already spent when this run began; only spend above it counts against `totalUsd`. */
  spentBeforeUsd: number;
};

export type LedgerCoordinatorOptions = {
  /** Budget this coordinator hands out. Claim reserves a share of it and a result commits the real cost, so workers never check it themselves. */
  budgetPool?: BudgetPool;
  /** Lease lifetime in ms (default: --batch-timeout 900s + 120s grace). */
  leaseTtlMs?: number;
  /** Per-batch spending ceiling in USD; defaults to a fraction of the scan budget (see defaultCeiling). */
  batchCeilingUsd?: number;
  /** Smallest budget share worth handing out; below it claim refuses with budget_exhausted/budget_reserved (default 0.01). */
  minBatchBudgetUsd?: number;
  /** Failed attempts (reported failures or lapsed leases) after which a unit is parked as `failed` (default 3). */
  maxUnitAttempts?: number;
  /** A reported cost above `budgetShareUsd * factor` is refused (default 2). */
  costOverrunFactor?: number;
  /** How long a closed lease stays recognisable, so a late result can still be accepted (default 24h). */
  closedLeaseRetentionMs?: number;
  /** The model and settings behind the scan: failed-attempt rows the coordinator writes carry them instead of a placeholder. */
  record?: { model: string; settingsHash: string; settings?: Record<string, unknown> };
};

export const DEFAULT_CLOSED_LEASE_RETENTION_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_MAX_UNIT_ATTEMPTS = 3;
export const DEFAULT_MIN_BATCH_BUDGET_USD = 0.01;
export const DEFAULT_COST_OVERRUN_FACTOR = 2;
/** Upper bounds on an uploaded result; larger bodies are refused. */
export const MAX_RESULT_FINDINGS = 500;
export const MAX_RESULT_FINDINGS_BYTES = 1_000_000;
export const MAX_RESULT_UNIT_IDS = 10_000;
const MAX_FAILURE_CAUSE_CHARS = 200;
/** Longest a shared rate-limit pause may hold claims (matches the per-request Retry-After cap). */
export const MAX_RATE_LIMIT_PAUSE_MS = 120_000;
const BASE_RATE_LIMIT_PAUSE_MS = 1_000;

/** Typed cause workers send for a 429; also matches a cleaned free-text cause that starts with it. */
export function isProviderRateLimitCause(cause: string | undefined): boolean {
  return cause === "provider_rate_limit" || /^provider_rate_limit\b/i.test(cause ?? "");
}

/** Pause length for streak `n` (1 = first rate limit): 1 s, 2 s, 4 s … capped, without jitter so every worker agrees. */
export function rateLimitPauseMs(streak: number, askedMs?: number): number {
  const n = Math.max(1, Math.floor(streak));
  const backoff = Math.min(MAX_RATE_LIMIT_PAUSE_MS, BASE_RATE_LIMIT_PAUSE_MS * 2 ** Math.max(0, n - 1));
  const asked = askedMs !== undefined && Number.isFinite(askedMs) ? Math.max(0, Math.min(MAX_RATE_LIMIT_PAUSE_MS, Math.round(askedMs))) : 0;
  return Math.max(backoff, asked);
}

/**
 * Shared across every LedgerCoordinator in this process: the HTTP claim/result routes open a fresh coordinator per
 * request, so the pause must not live on one instance. A coordinator restart clears it; a new 429 sets it again.
 */
const rateLimitUntilByScan = new Map<string, number>();
const rateLimitStreakByScan = new Map<string, number>();

/** Clear shared rate-limit pauses (tests). */
export function resetCoordinatorRateLimits(): void {
  rateLimitUntilByScan.clear();
  rateLimitStreakByScan.clear();
}

/** Match runBatches: available pool up to the per-batch ceiling. */
function batchBudget(available: number, ceiling: number): number {
  return Math.max(0, Math.min(available, ceiling));
}

/**
 * Per-batch ceiling as a fraction of the whole scan budget (not of the remaining room): 1/(live leases + 1) of it, held
 * between a quarter and a half. The remaining room is applied separately, by dividing it across the batches not yet started.
 */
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

function bad(message: string, status = 400): never {
  throw new CoordinatorError(message, status);
}

/** Validate the untrusted fields of a result before any state is read or written. */
function validateResultShape(result: BatchResultInput): void {
  if (typeof result.leaseId !== "string" || !result.leaseId || result.leaseId.length > 100) bad("leaseId is required.");
  if (typeof result.reviewed !== "boolean") bad("reviewed is required.");
  if (result.costUsd !== undefined && (typeof result.costUsd !== "number" || !Number.isFinite(result.costUsd) || result.costUsd < 0)) {
    bad("costUsd must be a finite number >= 0.");
  }
  if (result.threadId !== undefined && (typeof result.threadId !== "string" || result.threadId.length > 200)) bad("threadId is invalid.");
  if (result.retryAfterMs !== undefined && (typeof result.retryAfterMs !== "number" || !Number.isFinite(result.retryAfterMs) || result.retryAfterMs < 0 || result.retryAfterMs > MAX_RATE_LIMIT_PAUSE_MS)) {
    bad(`retryAfterMs must be a finite number from 0 to ${MAX_RATE_LIMIT_PAUSE_MS}.`);
  }
  for (const [name, list] of [["notOpenedUnitIds", result.notOpenedUnitIds], ["unitIds", result.unitIds]] as const) {
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > MAX_RESULT_UNIT_IDS || list.some(id => typeof id !== "string")) bad(`${name} must be a list of unit ids.`);
  }
  if (result.findings !== undefined) {
    if (!Array.isArray(result.findings)) bad("findings must be an array.");
    if (result.findings.length > MAX_RESULT_FINDINGS) bad(`findings is limited to ${MAX_RESULT_FINDINGS} entries.`, 413);
    if (result.findings.some(item => item === null || typeof item !== "object" || Array.isArray(item))) bad("every finding must be an object.");
    let bytes: number;
    try { bytes = Buffer.byteLength(JSON.stringify(result.findings)); } catch { return bad("findings must be JSON."); }
    if (bytes > MAX_RESULT_FINDINGS_BYTES) bad(`findings is limited to ${MAX_RESULT_FINDINGS_BYTES} bytes.`, 413);
  }
}

function cleanCause(value: unknown): string {
  if (typeof value !== "string") return "thread failed";
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_FAILURE_CAUSE_CHARS);
  return text || "thread failed";
}

export class LedgerCoordinator {
  readonly #ledger: CoverageLedger;
  readonly #leaseTtlMs: number;
  readonly #batchCeilingUsd: number | undefined;
  readonly #pool: BudgetPool | undefined;
  readonly #minBatchUsd: number;
  readonly #maxAttempts: number;
  readonly #overrun: number;
  readonly #retentionMs: number;
  readonly #record: { model: string; settingsHash: string; settings?: Record<string, unknown> };

  constructor(ledger: CoverageLedger, options: LedgerCoordinatorOptions = {}) {
    this.#ledger = ledger;
    this.#leaseTtlMs = options.leaseTtlMs ?? defaultLeaseTtlMs();
    this.#batchCeilingUsd = options.batchCeilingUsd;
    this.#pool = options.budgetPool;
    this.#minBatchUsd = Math.max(0, options.minBatchBudgetUsd ?? DEFAULT_MIN_BATCH_BUDGET_USD);
    this.#maxAttempts = Math.max(1, Math.floor(options.maxUnitAttempts ?? DEFAULT_MAX_UNIT_ATTEMPTS));
    this.#overrun = Math.max(1, options.costOverrunFactor ?? DEFAULT_COST_OVERRUN_FACTOR);
    this.#retentionMs = Math.max(0, options.closedLeaseRetentionMs ?? DEFAULT_CLOSED_LEASE_RETENTION_MS);
    this.#record = options.record ?? { model: "coordinator", settingsHash: "coordinator" };
  }

  get ledger(): CoverageLedger {
    return this.#ledger;
  }

  /** When claims for this scan may resume after a shared rate-limit pause (0 when none). */
  rateLimitUntilMs(scanId: string): number {
    return rateLimitUntilByScan.get(scanId) ?? 0;
  }

  /** Note a rate limit reported by a worker: no new claim until the pause ends. */
  noteRateLimit(scanId: string, nowMs: number, askedMs?: number): number {
    const streak = (rateLimitStreakByScan.get(scanId) ?? 0) + 1;
    rateLimitStreakByScan.set(scanId, streak);
    const pause = rateLimitPauseMs(streak, askedMs);
    const until = nowMs + pause;
    rateLimitUntilByScan.set(scanId, Math.max(rateLimitUntilByScan.get(scanId) ?? 0, until));
    return pause;
  }

  #clearRateLimit(scanId: string): void {
    rateLimitStreakByScan.set(scanId, 0);
  }

  /** Failed attempts so far: unit_results rows that neither reviewed the unit nor merely skipped it. */
  #failedAttempts(scanId: string, unitId: string): number {
    return this.#ledger.unitResults(scanId, unitId).filter(row => row.outcome !== "reviewed" && row.outcome !== "not-opened").length;
  }

  /**
   * Return this lease's still-claimed units to pending, recording one failed attempt each; a unit that reached the retry cap
   * is parked as `failed` with its cause instead. Units the lease no longer owns (resumed, settled) are left alone.
   */
  #requeueOrPark(scanId: string, lease: { leaseId: string; unitIds: readonly string[] }, outcome: "failed" | "timeout", cause: string, requeueReason: string, threadId: string | undefined, nowMs: number, permanent = false): void {
    const now = new Date(nowMs);
    const owned = this.#ledger.settleClaimed(scanId, lease.leaseId, lease.unitIds, { status: "pending", reason: requeueReason, ...(threadId ? { threadId } : {}) }, now);
    if (!owned.length) return;
    const stamp = now.toISOString();
    this.#ledger.appendUnitResults(owned.map(unitId => ({
      scanId, unitId, ...(threadId ? { threadId } : {}), model: this.#record.model, settingsHash: this.#record.settingsHash, ...(this.#record.settings ? { settings: this.#record.settings } : {}), findingIds: [],
      batchUnits: lease.unitIds.length, startedAt: stamp, finishedAt: stamp, outcome, failureCause: cause,
    })));
    for (const unitId of owned) {
      const attempts = this.#failedAttempts(scanId, unitId);
      if (permanent || attempts >= this.#maxAttempts) {
        this.#ledger.mark(scanId, [unitId], { status: "failed", reason: permanent ? `failed: ${cause}` : `failed after ${attempts} attempts: ${cause}` }, now);
      }
    }
  }

  /** Re-queue units whose leases have lapsed. Idempotent. */
  expireLeases(scanId: string, nowMs = Date.now()): ExpiredSummary[] {
    return this.#ledger.transaction(() => {
      const expired: ExpiredSummary[] = [];
      for (const lease of this.#ledger.activeLeases(scanId)) {
        if (!leaseIsExpired(lease, nowMs)) continue;
        const next = applyLeaseTransition(lease, { kind: "expire", atMs: nowMs });
        if (!next.ok || next.lease.status !== "expired") continue;
        this.#ledger.closeLease(lease.leaseId, "expired", nowMs);
        this.#requeueOrPark(scanId, lease, "timeout", LEASE_EXPIRED_REASON, LEASE_EXPIRED_REASON, undefined, nowMs);
        expired.push({ leaseId: lease.leaseId, batch: lease.batch, unitIds: lease.unitIds });
      }
      this.#ledger.purgeClosedLeases(scanId, nowMs - this.#retentionMs);
      return expired;
    });
  }

  /** Claim the next batch, or null. Use claimOutcome() for the reason a null came back. */
  claim(input: ClaimRequest): ClaimResponse | null {
    return this.claimOutcome(input).claim;
  }

  claimOutcome(input: ClaimRequest): ClaimOutcome {
    return this.#claimOutcome(input);
  }

  /** Reserve before local inference. Unlike an ordinary lease, expiry or resume must never authorize replay. */
  claimPinnedSource(input: ClaimRequest & { snapshotDigest?: string; batch?: number; unitIds?: readonly string[]; maxBudgetUsd?: number; minBudgetUsd?: number; requirePinnedMode?: boolean; attachedReview?: AttachedReviewReservation }): PinnedSourceClaim | null {
    if (input.snapshotDigest !== undefined) {
      if (input.gitHead !== undefined || !/^[a-f0-9]{64}$/.test(input.snapshotDigest)
          || input.attachedReview || input.requirePinnedMode !== true) bad("Invalid directory snapshot claim.", 409);
    } else if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.gitHead ?? "")) {
      bad("A pinned source claim needs an exact commit.", 409);
    }
    const runId = randomUUID();
    const { claim } = this.#claimOutcome(input, { runId, batch: input.batch, unitIds: input.unitIds, maxBudgetUsd: input.maxBudgetUsd, minBudgetUsd: input.minBudgetUsd, requirePinnedMode: input.requirePinnedMode, snapshotDigest: input.snapshotDigest, attachedReview: input.attachedReview });
    return claim ? { ...claim, runId } : null;
  }

  #claimOutcome(input: ClaimRequest, pinned?: { runId: string; batch?: number; unitIds?: readonly string[]; maxBudgetUsd?: number; minBudgetUsd?: number; requirePinnedMode?: boolean; snapshotDigest?: string; attachedReview?: AttachedReviewReservation }): ClaimOutcome {
    const nowMs = input.nowMs ?? Date.now();
    return this.#ledger.transaction((): ClaimOutcome => {
      this.expireLeases(input.scanId, nowMs);
      const scan = this.#ledger.getScan(input.scanId);
      if (!scan) throw new CoordinatorError("Scan not found.", 404);
      if ((!pinned && scan.executionMode === "pinned-source") || (pinned?.requirePinnedMode && scan.executionMode !== "pinned-source")) {
        bad("The scan execution mode does not match the claimed worker.", 409);
      }
      if (pinned?.snapshotDigest && !matchesDirectorySnapshot(scan.attachedSelectionKey, pinned.snapshotDigest)) {
        bad("The directory snapshot does not match the scan.", 409);
      }
      if ((pinned || (scan.gitHead !== undefined && input.gitHead !== undefined)) && scan.gitHead !== input.gitHead) {
        throw new CoordinatorError(`Worker git HEAD ${input.gitHead} does not match scan ${scan.gitHead}.`, 409);
      }

      // A worker that hit a 429 pauses every claim for this scan, so remote workers on one account slow down together.
      const pausedUntil = rateLimitUntilByScan.get(input.scanId) ?? 0;
      if (pausedUntil > nowMs) {
        return { claim: null, reason: "rate_limited", retryAfterMs: pausedUntil - nowMs };
      }

      const live = this.#ledger.activeLeases(input.scanId);
      const leasedBatches = new Set(live.map(lease => lease.batch));
      const groups = pendingByBatch(this.#ledger.units(input.scanId));
      for (const batch of input.excludeBatches ?? []) groups.delete(batch);
      if (groups.size === 0) return { claim: null, reason: live.length > 0 ? "all_leased" : "no_pending" };
      const nextBatch = [...groups.keys()].sort((a, b) => a - b).find(batch => !leasedBatches.has(batch) && (pinned?.batch === undefined || batch === pinned.batch));
      if (nextBatch === undefined) return { claim: null, reason: "all_leased" };

      const units = groups.get(nextBatch)!;
      if (pinned?.unitIds && (pinned.unitIds.length !== units.length || new Set(pinned.unitIds).size !== units.length
        || units.some(unit => !pinned.unitIds!.includes(unit.unitId)))) bad("Pinned source units do not match the pending batch.", 409);
      if ((pinned?.maxBudgetUsd !== undefined && (!Number.isFinite(pinned.maxBudgetUsd) || pinned.maxBudgetUsd <= 0))
        || (pinned?.minBudgetUsd !== undefined && (!Number.isFinite(pinned.minBudgetUsd) || pinned.minBudgetUsd < 0))) bad("Invalid pinned source budget.");
      const reserved = live.reduce((sum, lease) => sum + lease.budgetShareUsd, 0);
      const remainingBatches = [...groups.keys()].filter(batch => !leasedBatches.has(batch)).length;
      const totalUsd = this.#pool?.totalUsd ?? scan.budgetUsd;
      const remaining = Math.max(0, totalUsd - (scan.spentUsd - (this.#pool?.spentBeforeUsd ?? 0)));
      const room = Math.max(0, remaining - reserved);
      // Left minus live shares, divided by batches not started, then capped like batchBudget.
      const even = remainingBatches > 0 ? room / remainingBatches : 0;
      const ceiling = this.#batchCeilingUsd ?? defaultCeiling(totalUsd, live.length);
      const budgetShareUsd = batchBudget(pinned?.batch !== undefined ? room : even, Math.min(ceiling, pinned?.maxBudgetUsd ?? Infinity));
      if (budgetShareUsd <= 0 || budgetShareUsd < this.#minBatchUsd || (pinned?.minBudgetUsd !== undefined && budgetShareUsd < pinned.minBudgetUsd)) {
        // Dry only when nothing is left to spend; money held by live leases comes back when they finish.
        const dry = remaining <= 0 || remaining < this.#minBatchUsd;
        if (dry) this.#ledger.setStatus(input.scanId, "budget", new Date(nowMs));
        return { claim: null, reason: dry ? "budget_exhausted" : "budget_reserved" };
      }
      const lease: ActiveLease = {
        status: "active",
        leaseId: newLeaseId(),
        scanId: input.scanId,
        batch: nextBatch,
        unitIds: units.map(unit => unit.unitId),
        budgetShareUsd,
        expiresAtMs: nowMs + this.#leaseTtlMs,
        createdAtMs: nowMs,
        ...(pinned ? { pinnedRunId: pinned.runId, attachedReview: pinned.attachedReview } : {}),
      };
      this.#ledger.mark(input.scanId, lease.unitIds, { status: "claimed", reason: claimReason(lease.leaseId) }, new Date(nowMs));
      this.#ledger.putActiveLease(lease);
      return {
        claim: {
          batch: lease.batch,
          leaseId: lease.leaseId,
          expiresAtMs: lease.expiresAtMs,
          budgetShareUsd: lease.budgetShareUsd,
          units,
        },
      };
    });
  }

  renew(input: RenewRequest): ActiveLease {
    const nowMs = input.nowMs ?? Date.now();
    return this.#ledger.transaction(() => {
      this.expireLeases(input.scanId, nowMs);
      const lease = this.#ledger.activeLease(input.leaseId);
      if (!lease || lease.scanId !== input.scanId || lease.batch !== input.batch) {
        throw new CoordinatorError("Lease not found or expired.", 404);
      }
      if (lease.pinnedRunId) bad("Pinned source reservations do not renew.", 409);
      const next = applyLeaseTransition(lease, { kind: "renew", expiresAtMs: nowMs + this.#leaseTtlMs });
      if (!next.ok || next.lease.status !== "active") throw new CoordinatorError("Lease not active.", 409);
      this.#ledger.putActiveLease(next.lease);
      return next.lease;
    });
  }

  /**
   * Accept a worker's result.
   * - A lease this coordinator never issued (unknown, forged, wrong scan or batch, or purged) is refused with 404.
   * - A completed lease is a duplicate and is refused with 409; it counts nothing.
   * - An active lease completes normally.
   * - An expired or released lease is a late result: the cost was really spent, so it is counted once (the lease then
   *   becomes completed, so a repeat is a duplicate), and the findings and reviewed marks are applied only to units not
   *   already reviewed. A unit parked as failed by the retry cap is revived by a late success.
   */
  result(input: ResultRequest): ResultResponse {
    return this.#result(input);
  }

  /** Settle only from the terminal run committed by the local source worker. */
  reconcilePinnedSource(leaseId: string, nowMs = Date.now()): "pending" | "complete" | "settled" {
    return this.#ledger.transaction(() => {
      const record = this.#ledger.leaseRecord(leaseId);
      const runId = record?.lease.pinnedRunId;
      if (!record || !runId) bad("Pinned source reservation not found.", 404);
      if (record.state === "completed") return "complete";
      const receipt = this.#ledger.pinnedSourceReceipt(runId) as Partial<PinnedSourceReceipt> | undefined;
      const { lease } = record;
      const scan = this.#ledger.getScan(lease.scanId);
      const head = scan?.gitHead;
      const sourceMatches = receipt?.snapshotDigest === undefined
        ? Boolean(head && receipt?.gitHead === head)
        : head === undefined && receipt.gitHead === undefined && /^[a-f0-9]{64}$/.test(receipt.snapshotDigest)
          && matchesDirectorySnapshot(scan?.attachedSelectionKey, receipt.snapshotDigest);
      if (!receipt || receipt.runId !== runId || receipt.leaseId !== leaseId || receipt.scanId !== lease.scanId
          || !sourceMatches || receipt.batch !== lease.batch || typeof receipt.reviewed !== "boolean"
          || !Array.isArray(receipt.unitIds) || receipt.unitIds.length !== lease.unitIds.length
          || new Set(receipt.unitIds).size !== lease.unitIds.length || !lease.unitIds.every(id => receipt.unitIds!.includes(id))
          || typeof receipt.costUsd !== "number" || !Number.isFinite(receipt.costUsd) || receipt.costUsd < 0
          || receipt.costUsd > lease.budgetShareUsd || (receipt.reviewed && receipt.costUsd === 0)) return "pending";
      const unitResults = receipt.unitResults;
      if (unitResults !== undefined && (!Array.isArray(unitResults) || unitResults.length !== lease.unitIds.length
        || new Set(unitResults.map(row => row?.unitId)).size !== lease.unitIds.length
        || unitResults.some(row => !row || row.scanId !== lease.scanId || row.threadId !== runId || !lease.unitIds.includes(row.unitId)
          || (row.outcome === "reviewed") !== receipt.reviewed))) return "pending";
      this.#result({
        scanId: lease.scanId, batch: lease.batch, nowMs,
        result: {
          leaseId, threadId: runId, costUsd: receipt.costUsd, reviewed: receipt.reviewed,
          ...(typeof receipt.failureCause === "string" ? { failureCause: receipt.failureCause } : {}),
        },
      }, { runId, gitHead: head, unitResults });
      return "settled";
    });
  }

  #result(input: ResultRequest, pinned?: Pick<PinnedSourceReceipt, "runId" | "gitHead" | "unitResults">): ResultResponse {
    const nowMs = input.nowMs ?? Date.now();
    const { result } = input;
    validateResultShape(result);
    return this.#ledger.transaction(() => {
      this.expireLeases(input.scanId, nowMs);
      const record = this.#ledger.leaseRecord(result.leaseId);
      if (!record || record.lease.scanId !== input.scanId || record.lease.batch !== input.batch) {
        throw new CoordinatorError("Lease not found.", 404);
      }
      const { lease, state } = record;
      if (lease.pinnedRunId !== pinned?.runId || (pinned && this.#ledger.getScan(input.scanId)?.gitHead !== pinned.gitHead)) {
        bad("The result does not match the pinned source reservation.", 409);
      }
      if (state === "completed") bad("Lease already completed; duplicate result ignored.", 409);
      const leaseIds = new Set(lease.unitIds);
      if (result.unitIds && (result.unitIds.length !== leaseIds.size || result.unitIds.some(id => !leaseIds.has(id)))) {
        bad("unitIds do not match the lease.", 409);
      }
      if (result.notOpenedUnitIds?.some(id => !leaseIds.has(id))) bad("notOpenedUnitIds are not part of the lease.", 409);
      const costUsd = result.costUsd ?? 0;
      const overrun = pinned ? 1 : this.#overrun;
      if (costUsd > lease.budgetShareUsd * overrun) {
        bad(`costUsd ${costUsd} exceeds ${overrun}x the lease budget share of ${lease.budgetShareUsd}.`, 422);
      }
      const findings = result.findings ?? [];
      const now = new Date(nowMs);
      const thread = result.threadId ? { threadId: result.threadId } : {};
      this.#ledger.closeLease(lease.leaseId, "completed", nowMs);

      if (state !== "active") {
        const expired: BatchLease = { status: "expired", leaseId: lease.leaseId, scanId: input.scanId, batch: input.batch, expiredAtMs: lease.expiresAtMs };
        if (result.threadId) this.#ledger.addThread(input.scanId, result.threadId, now);
        if (costUsd) this.#ledger.addSpend(input.scanId, costUsd, now);
        const open = this.#ledger.unreviewedAmong(input.scanId, lease.unitIds);
        // Findings of units another lease already reviewed would only duplicate that review's findings.
        if (open.length) this.#ledger.appendBatchFindings({ scanId: input.scanId, batch: input.batch, leaseId: lease.leaseId, late: true, findings }, now);
        let marked = false;
        if (result.reviewed) {
          const skipped = new Set(result.notOpenedUnitIds ?? []);
          marked = this.#ledger.reviveAsReviewed(input.scanId, open.filter(id => !skipped.has(id)), result.threadId, now).length > 0;
          this.#clearRateLimit(input.scanId);
        } else if (isProviderRateLimitCause(result.failureCause) || isProviderRateLimitCause(cleanCause(result.failureCause))) {
          // A late 429 still slows every worker on the account; the units are already someone else's or pending.
          this.noteRateLimit(input.scanId, nowMs, result.retryAfterMs);
        }
        return { accepted: "late", lease: expired, unitsMarkedReviewed: marked };
      }

      const completed = applyLeaseTransition(lease, {
        kind: "complete",
        atMs: nowMs,
        costUsd,
        ...(result.threadId ? { threadId: result.threadId } : {}),
      });
      if (!completed.ok || completed.lease.status !== "completed") throw new CoordinatorError("Lease could not complete.", 409);
      if (result.threadId) this.#ledger.addThread(input.scanId, result.threadId, now);
      if (costUsd) this.#ledger.addSpend(input.scanId, costUsd, now);
      this.#ledger.appendBatchFindings({ scanId: input.scanId, batch: input.batch, leaseId: result.leaseId, late: false, findings }, now);
      let unitsMarkedReviewed = false;
      if (result.reviewed) {
        const skipped = new Set(result.notOpenedUnitIds ?? []);
        const opened = this.#ledger.settleClaimed(input.scanId, lease.leaseId, lease.unitIds.filter(id => !skipped.has(id)), { status: "reviewed", ...thread }, now);
        unitsMarkedReviewed = opened.length > 0;
        this.#ledger.settleClaimed(input.scanId, lease.leaseId, lease.unitIds.filter(id => skipped.has(id)), { status: "pending", reason: "not opened", ...thread }, now);
        this.#clearRateLimit(input.scanId);
      } else if (pinned?.unitResults) {
        this.#ledger.settleClaimed(input.scanId, lease.leaseId, lease.unitIds, { status: "pending", reason: cleanCause(result.failureCause), ...thread }, now);
      } else {
        const cause = cleanCause(result.failureCause);
        this.#requeueOrPark(input.scanId, lease, "failed", cause, "thread failed", result.threadId, nowMs, result.permanent === true);
        if (isProviderRateLimitCause(cause) || isProviderRateLimitCause(result.failureCause)) {
          this.noteRateLimit(input.scanId, nowMs, result.retryAfterMs);
        }
      }
      if (pinned?.unitResults) this.#ledger.appendUnitResults(pinned.unitResults);
      return { accepted: "complete", lease: completed.lease, unitsMarkedReviewed };
    });
  }
}

export type ExpiredSummary = { leaseId: string; batch: number; unitIds: readonly string[] };
