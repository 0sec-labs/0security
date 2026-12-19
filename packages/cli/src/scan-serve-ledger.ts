/**
 * Multi-worker batched scan: `--serve-ledger` and `--workers <n>`.
 *
 * One process owns the ledger through LedgerCoordinator (claim / lease / result).
 * In-process workers never open the database; they only call the coordinator.
 * Default scan behaviour (no flags) stays on runBatches.
 *
 * Retries use the coordinator's re-queue and maxUnitAttempts cap from #984: a failed
 * result puts units back to pending, and another claim runs them again until they
 * succeed or the cap parks them as failed. Attempt counts and spentUsd are real.
 */
import type { Batch, InventoryUnit, UnitKind } from "@0/engine";
import { UNIT_KINDS } from "@0/engine";
import {
  defaultLeaseTtlMs,
  LedgerCoordinator,
  type BudgetPool,
  type ClaimRefusal,
  type CoverageLedger,
  type LedgerUnit,
} from "@0/engine/storage";
import { UsageError } from "./commands/output.js";
import type { FailureCause } from "./scan-failure.js";
import {
  BATCH_CONCURRENCY_CEILING,
  CONNECTION_EXTRA_RETRIES,
  DEFAULT_RETRIES,
  defaultBatchCeiling,
  isRetryable,
  retryAfterMs,
  retryDelayMs,
  runBatches,
  type BatchOutcome,
  type BatchRetry,
  type RunBatchesInput,
  type RunBatchesResult,
} from "./scan-batches.js";
import { unitResultRows, type UnitRecord } from "./scan-unit-results.js";

/** The coordinator refuses a result that costs more than this many times its budget share (its default). */
const COST_OVERRUN_FACTOR = 2;

/** Same ceiling as `--concurrency`: enough for one machine, not unbounded. */
export const MAX_SERVE_WORKERS = BATCH_CONCURRENCY_CEILING;

/** Positive worker count, validated once at the CLI boundary. */
export type WorkerCount = number & { readonly __brand: "WorkerCount" };

export function isWorkerCount(value: number): value is WorkerCount {
  return Number.isInteger(value) && value >= 1 && value <= MAX_SERVE_WORKERS;
}

/** Parse `--workers <n>` into a branded count. Rejects zero, negatives, fractions and values above the ceiling. */
export function parseWorkerCount(raw: string, flag = "--workers"): WorkerCount {
  if (!/^\d+$/.test(raw.trim())) throw new UsageError(`${flag} must be a whole number.`);
  const value = Number(raw);
  if (!isWorkerCount(value)) {
    throw new UsageError(`${flag} must be a whole number from 1 to ${MAX_SERVE_WORKERS}.`);
  }
  return value;
}

/**
 * How this scan runs its batches.
 * - `inline`: existing single-process runBatches path (default).
 * - `serve`: coordinator owns the ledger; `workers` concurrent claim loops drain it.
 */
export type ScanWorkerMode =
  | { kind: "inline" }
  | { kind: "serve"; workers: WorkerCount };

export type ServeLedgerFlagInput = {
  serveLedger?: boolean;
  /** Raw `--workers` string before boundary parsing. */
  workers?: string;
};

/**
 * Resolve CLI flags into a typed mode. `--serve-ledger` alone means one in-process worker.
 * `--workers n` alone implies serve mode (the coordinator owns the ledger).
 */
export function resolveScanWorkerMode(input: ServeLedgerFlagInput): ScanWorkerMode {
  const serve = input.serveLedger === true;
  const raw = input.workers;
  if (!serve && raw === undefined) return { kind: "inline" };
  const workers = raw === undefined ? parseWorkerCount("1") : parseWorkerCount(raw);
  return { kind: "serve", workers };
}

/** Reject serve/worker flags that cannot run (unbatched scan, or combined with --passes). */
export function validateServeLedgerOptions(input: ServeLedgerFlagInput & { batches?: string }, passes: number): ScanWorkerMode {
  const mode = resolveScanWorkerMode(input);
  if (mode.kind === "serve") {
    if (input.batches === "off") throw new UsageError("--serve-ledger and --workers need a batched scan; drop --batches off.");
    if (passes > 1) throw new UsageError("--serve-ledger and --workers cannot be combined with --passes; run the scan again for another pass.");
  }
  return mode;
}

const KIND_SET: ReadonlySet<string> = new Set(UNIT_KINDS);

function asUnitKind(kind: string): UnitKind {
  if (KIND_SET.has(kind)) return kind as UnitKind;
  return "other";
}

/** Build an InventoryUnit from a ledger row so a claim can feed the same batch runner as today. */
export function inventoryUnitFromLedger(unit: LedgerUnit): InventoryUnit {
  return {
    id: unit.unitId,
    kind: asUnitKind(unit.kind),
    path: unit.path,
    ...(unit.startLine !== undefined ? { startLine: unit.startLine } : {}),
    ...(unit.name !== undefined ? { name: unit.name } : {}),
    ...(unit.files !== undefined ? { files: unit.files } : {}),
  };
}

/** Prefer the planned Batch (module/owners); fall back to units from the claim. */
export function batchForClaim(planned: ReadonlyMap<number, Batch>, claimBatch: number, units: readonly LedgerUnit[]): Batch {
  const known = planned.get(claimBatch);
  if (known) return known;
  return { index: claimBatch, units: units.map(inventoryUnitFromLedger) };
}

/** Findings the coordinator stores on the lease result (same shape as BatchEvidence.findings). */
export function findingsForCoordinator(outcome: BatchOutcome): unknown[] {
  return outcome.evidence?.findings ?? [];
}

/** Typed failure class for the coordinator; free-text messages stay out of failureCause. */
export function failureCauseForCoordinator(outcome: BatchOutcome): string | undefined {
  if (outcome.reviewed) return undefined;
  if (outcome.failure?.cause) return outcome.failure.cause;
  if (outcome.budgetExhausted) return "budget";
  if (outcome.timedOut) return "timeout";
  if (outcome.batchTimedOut) return "batch_timeout";
  if (outcome.interrupted) return "cancelled";
  if (outcome.failed || outcome.error) return "unknown";
  return undefined;
}

export type DrainLedgerInput = {
  coordinator: LedgerCoordinator;
  scanId: string;
  gitHead?: string;
  /** Planned batches for this run, keyed by index. */
  batches: readonly Batch[];
  workers: WorkerCount;
  run: (batch: Batch, budgetUsd: number) => Promise<BatchOutcome>;
  shouldStop?: () => boolean;
  deadline?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (text: string) => void;
  /** Lease renew while a batch runs (default 60 s). */
  renewEveryMs?: number;
  /** Retries after a transient failure, and for a dropped provider connection (same meaning as runBatches). Default: none. */
  maxRetries?: number;
  connectionRetries?: number;
  random?: () => number;
  /** The real model and settings: reviewed units are written to the result log with them (failed attempts get them from the coordinator). */
  record?: UnitRecord;
};

type BatchAttemptRecord = {
  batch: Batch;
  outcome: BatchOutcome;
  attempts: number;
  causes: FailureCause[];
  spentUsd: number;
};

export type DrainLedgerResult = {
  /** One entry per batch index: the latest attempt only (no double-count of retries). */
  outcomes: Array<{ batch: Batch; outcome: BatchOutcome }>;
  /** Sum of cost across every attempt, including failed ones that were re-queued. */
  spentUsd: number;
  interrupted: boolean;
  timedOut: boolean;
  budgetHit: boolean;
  /** Real attempt counts and causes per batch index. */
  attempts: Map<number, BatchAttemptRecord>;
  /** Why the last null claim came back, when the drain stopped on an empty claim. */
  stopReason?: ClaimRefusal;
};

/**
 * Run `workers` claim loops against one LedgerCoordinator until the ledger has nothing left to hand out.
 * A failed result re-queues through the coordinator; the next claim is the retry. Workers never open the database.
 */
export async function drainLedgerWithWorkers(input: DrainLedgerInput): Promise<DrainLedgerResult> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const renewEveryMs = input.renewEveryMs ?? 60_000;
  const planned = new Map(input.batches.map(batch => [batch.index, batch]));
  const attempts = new Map<number, BatchAttemptRecord>();
  let spentUsd = 0;
  let interrupted = false;
  let timedOut = false;
  let budgetHit = false;
  let stopReason: ClaimRefusal | undefined;
  let done = false;
  const maxRetries = input.maxRetries ?? 0;
  const connectionRetries = input.connectionRetries ?? maxRetries;
  let rateLimitStreak = 0;
  /** After a rate limit no worker claims until this time. */
  let pausedUntil = 0;
  /** Batches this process is running; money reserved with none of them running is not coming back. */
  let inFlight = 0;
  /** Batches that ended this run without being reviewed and are not waiting for a scheduled retry. They stay pending for --resume. */
  const finishedForRun = new Set<number>();

  const worker = async (workerIndex: number): Promise<void> => {
    while (!done) {
      if (input.shouldStop?.()) {
        interrupted = true;
        done = true;
        return;
      }
      if (input.deadline !== undefined && now() > input.deadline) {
        timedOut = true;
        done = true;
        return;
      }

      if (pausedUntil > now()) await sleep(pausedUntil - now());
      const { claim, reason, retryAfterMs: claimRetryAfterMs } = input.coordinator.claimOutcome({
        scanId: input.scanId,
        ...(input.gitHead !== undefined ? { gitHead: input.gitHead } : {}),
        excludeBatches: finishedForRun,
        nowMs: now(),
      });

      if (!claim) {
        stopReason = reason;
        // Shared rate-limit pause, or another worker still holding a lease or its budget share: wait and retry.
        // Always yield on a timer so a no-op test sleep cannot starve workers that still hold leases.
        if (reason === "rate_limited") {
          const wait = claimRetryAfterMs !== undefined && claimRetryAfterMs > 0 ? claimRetryAfterMs : 25;
          pausedUntil = Math.max(pausedUntil, now() + wait);
          await sleep(wait);
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          continue;
        }
        if (reason === "all_leased" || (reason === "budget_reserved" && inFlight > 0)) {
          await sleep(25);
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          continue;
        }
        // The pool is too thin to give every remaining batch the minimum and nothing is running: it is dry.
        if (reason === "budget_exhausted" || reason === "budget_reserved") budgetHit = true;
        done = true;
        return;
      }

      const batch = batchForClaim(planned, claim.batch, claim.units);
      const label = `worker ${workerIndex + 1} batch ${batch.index + 1}`;
      input.log?.(`${label}: claimed (lease ${claim.leaseId}, share $${claim.budgetShareUsd.toFixed(4)})`);
      const startedAt = new Date(now()).toISOString();
      // The lease is renewed until the result is sent, also while the batch waits to be tried again.
      const renewTimer = setInterval(() => {
        try {
          input.coordinator.renew({ scanId: input.scanId, batch: claim.batch, leaseId: claim.leaseId, nowMs: now() });
        } catch {
          // Lease may have expired or completed; the result path handles that.
        }
      }, renewEveryMs);
      renewTimer.unref?.();
      inFlight++;
      try {
        let outcome: BatchOutcome;
        try {
          outcome = await input.run(batch, claim.budgetShareUsd);
        } catch (error) {
          outcome = { reviewed: false, budgetExhausted: false, timedOut: false, failed: true, error: error instanceof Error ? error.message : String(error) };
        }

        // A thread that ran but reported no cost is assumed to have used its share (as runBatches does).
        const costUsd = outcome.costUsd ?? (outcome.threadId ? claim.budgetShareUsd : 0);
        spentUsd += costUsd;
        const prior = attempts.get(batch.index);
        const attemptNo = (prior?.attempts ?? 0) + 1;
        const causes = [...(prior?.causes ?? [])];
        if (outcome.failure?.cause && !outcome.reviewed) causes.push(outcome.failure.cause);
        attempts.set(batch.index, { batch, outcome, attempts: attemptNo, causes, spentUsd: (prior?.spentUsd ?? 0) + costUsd });

        // The coordinator refuses a cost far above the share; keep the excess on the scan's books so spend is never under-counted.
        const reportedCost = Math.min(costUsd, claim.budgetShareUsd * COST_OVERRUN_FACTOR);
        if (costUsd > reportedCost) input.coordinator.ledger.addSpend(input.scanId, costUsd - reportedCost);

        if (outcome.interrupted) {
          // Not a failed attempt: book what was spent and let the leases be released below.
          if (outcome.threadId) input.coordinator.ledger.addThread(input.scanId, outcome.threadId);
          if (reportedCost > 0) input.coordinator.ledger.addSpend(input.scanId, reportedCost);
          interrupted = true;
          done = true;
          return;
        }

        // Retry rules of runBatches: only transient failures are tried again, a dropped connection gets more tries, and
        // anything else (auth, refusal, invalid request) is final at once.
        const rateLimited = !outcome.reviewed && outcome.failure?.cause === "provider_rate_limit";
        rateLimitStreak = rateLimited ? rateLimitStreak + 1 : outcome.reviewed ? 0 : rateLimitStreak;
        const allowedRetries = outcome.failure?.cause === "provider_connection" ? connectionRetries : maxRetries;
        const retryable = isRetryable(outcome);
        const nonTransient = !outcome.reviewed && outcome.failed && !outcome.budgetExhausted && !outcome.timedOut && !outcome.batchTimedOut && !retryable;
        const permanent = nonTransient || (retryable && attemptNo > allowedRetries);
        const asked = rateLimited ? retryAfterMs(outcome.error ?? outcome.failure?.message) : undefined;
        // Rate limits pause every claim through the coordinator. Other transient failures keep the lease while this
        // worker backs off, so another worker does not take the same batch mid-wait.
        const holdLeaseBackoff = retryable && !permanent && !rateLimited;
        const rateLimitDelay = rateLimited
          ? Math.max(retryDelayMs(rateLimitStreak, input.random), asked ?? 0)
          : undefined;
        if (holdLeaseBackoff) {
          const delay = retryDelayMs(attemptNo, input.random);
          if (input.deadline === undefined || now() + delay <= input.deadline) {
            input.log?.(`${label}: ${outcome.failure?.message ?? outcome.error ?? "failed"}; trying again in ${Math.max(1, Math.round(delay / 1000))}s (retry ${attemptNo} of ${allowedRetries})`);
            await sleep(delay);
          }
        } else if (rateLimited && rateLimitDelay !== undefined) {
          pausedUntil = Math.max(pausedUntil, now() + rateLimitDelay);
        }

        // Only a scheduled retry may be claimed again in this run. A ceiling hit, a timeout or units left unopened would
        // spend a fresh share on the same batch every time (runBatches leaves them pending), so they wait for --resume.
        if (!(retryable && !permanent)) finishedForRun.add(batch.index);

        const cause = failureCauseForCoordinator(outcome);
        try {
          input.coordinator.result({
            scanId: input.scanId,
            batch: claim.batch,
            nowMs: now(),
            result: {
              leaseId: claim.leaseId,
              reviewed: outcome.reviewed,
              costUsd: reportedCost,
              ...(outcome.threadId !== undefined ? { threadId: outcome.threadId } : {}),
              ...(outcome.notOpenedUnitIds !== undefined ? { notOpenedUnitIds: outcome.notOpenedUnitIds } : {}),
              ...(cause !== undefined ? { failureCause: cause } : {}),
              ...(permanent ? { permanent: true } : {}),
              // Pauses claims for every worker (in-process and --join) that shares this coordinator.
              ...(rateLimitDelay !== undefined ? { retryAfterMs: asked ?? rateLimitDelay } : {}),
              findings: findingsForCoordinator(outcome),
            },
          });
        } catch (error) {
          input.log?.(`${label}: the coordinator refused the result: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (rateLimited && rateLimitDelay !== undefined && (input.deadline === undefined || now() + rateLimitDelay <= input.deadline)) {
          input.log?.(`${label}: ${outcome.failure?.message ?? outcome.error ?? "rate limited"}; every worker waits ${Math.max(1, Math.round(rateLimitDelay / 1000))}s`);
          await sleep(rateLimitDelay);
        }
        // Reviewed units go to the result log with the real model and settings, as runBatches records them.
        if (outcome.reviewed && input.record) {
          try {
            input.coordinator.ledger.appendUnitResults(unitResultRows({ scanId: input.scanId, units: batch.units, outcome, record: input.record, startedAt, finishedAt: new Date(now()).toISOString() }));
          } catch (error) {
            input.log?.(`${label}: could not record the unit results: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      } finally {
        inFlight--;
        clearInterval(renewTimer);
      }
    }
  };

  await Promise.all(Array.from({ length: input.workers }, (_, index) => worker(index)));
  // An interrupted run leaves its lease behind: return those units to pending now rather than when the lease lapses.
  if (interrupted) input.coordinator.ledger.releaseClaims(input.scanId);
  const outcomes = [...attempts.values()]
    .sort((a, b) => a.batch.index - b.batch.index)
    .map(record => ({ batch: record.batch, outcome: record.outcome }));
  return { outcomes, spentUsd, interrupted, timedOut, budgetHit, attempts, ...(stopReason ? { stopReason } : {}) };
}

export type ServeCoordinatorOptions = {
  budgetPool?: BudgetPool;
  batchTimeoutSeconds?: number;
  batchCeilingUsd?: number;
  /** Failed results after which the coordinator parks a unit as failed (default 3). */
  maxUnitAttempts?: number;
  record?: { model: string; settingsHash: string; settings?: Record<string, unknown> };
};

/** Lease TTL matches the design: --batch-timeout plus 120 s grace (via defaultLeaseTtlMs when unset). */
export function serveCoordinatorOptions(options: ServeCoordinatorOptions = {}): ConstructorParameters<typeof LedgerCoordinator>[1] {
  const batchTimeoutMs = options.batchTimeoutSeconds !== undefined
    ? Math.max(1, options.batchTimeoutSeconds) * 1000
    : undefined;
  return {
    leaseTtlMs: batchTimeoutMs !== undefined ? batchTimeoutMs + 120_000 : defaultLeaseTtlMs(),
    ...(options.budgetPool ? { budgetPool: options.budgetPool } : {}),
    ...(options.batchCeilingUsd !== undefined ? { batchCeilingUsd: options.batchCeilingUsd } : {}),
    ...(options.maxUnitAttempts !== undefined ? { maxUnitAttempts: options.maxUnitAttempts } : {}),
    ...(options.record ? { record: options.record } : {}),
  };
}

export type RunServedBatchesInput = {
  ledger: CoverageLedger;
  scanId: string;
  gitHead?: string;
  batches: readonly Batch[];
  workers: WorkerCount;
  budgetUsd: number;
  batchTimeoutSeconds: number;
  batchCeilingUsd?: number;
  /** Same meaning as runBatches `retries`: undefined applies the default and gives a dropped connection extra tries. */
  retries?: number;
  random?: () => number;
  /** The model and settings behind this run; they replace the coordinator's placeholders in the result log. */
  record?: UnitRecord;
  deadline: number;
  shouldStop?: () => boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log?: (text: string) => void;
  run: (batch: Batch, budgetUsd: number) => Promise<BatchOutcome>;
};

/** Drain the ledger through LedgerCoordinator and shape the result like runBatches for the scan report. */
export async function runServedBatches(input: RunServedBatchesInput): Promise<RunBatchesResult> {
  const maxRetries = Math.max(0, Math.floor(input.retries ?? DEFAULT_RETRIES));
  const connectionRetries = input.retries === undefined && maxRetries > 0 ? maxRetries + CONNECTION_EXTRA_RETRIES : maxRetries;
  // The coordinator's cap is the loosest one; the workers park a batch earlier when its own class has fewer retries.
  const maxUnitAttempts = connectionRetries + 1;
  const coordinator = new LedgerCoordinator(input.ledger, serveCoordinatorOptions({
    // --budget is for this command only (as in runBatches): a resumed scan does not inherit what earlier runs spent.
    budgetPool: { totalUsd: input.budgetUsd, spentBeforeUsd: input.ledger.getScan(input.scanId)?.spentUsd ?? 0 },
    batchTimeoutSeconds: input.batchTimeoutSeconds,
    maxUnitAttempts,
    ...(input.record ? { record: input.record } : {}),
    ...(input.batchCeilingUsd !== undefined ? { batchCeilingUsd: input.batchCeilingUsd } : {}),
  }));
  input.log?.(`serving the ledger with ${input.workers} worker${input.workers === 1 ? "" : "s"} (coordinator owns claim, lease and result; retries re-queue up to ${maxUnitAttempts} attempts)`);
  const drained = await drainLedgerWithWorkers({
    coordinator,
    scanId: input.scanId,
    ...(input.gitHead !== undefined ? { gitHead: input.gitHead } : {}),
    batches: input.batches,
    workers: input.workers,
    deadline: input.deadline,
    shouldStop: input.shouldStop,
    now: input.now,
    sleep: input.sleep,
    log: input.log,
    run: input.run,
    maxRetries,
    connectionRetries,
    ...(input.random ? { random: input.random } : {}),
    ...(input.record ? { record: input.record } : {}),
  });
  const ceiling = Math.min(
    input.budgetUsd,
    input.batchCeilingUsd ?? defaultBatchCeiling(input.budgetUsd, input.workers),
  );
  const records = [...drained.attempts.values()].sort((a, b) => a.batch.index - b.batch.index);
  const retried: BatchRetry[] = records
    .filter(record => record.attempts > 1)
    .map(record => ({
      batch: record.batch.index + 1,
      attempts: record.attempts,
      causes: record.causes,
      recovered: record.outcome.reviewed,
    }));
  return {
    outcomes: drained.outcomes,
    spentUsd: drained.spentUsd,
    batchCeilingUsd: ceiling,
    perBatch: records.map(record => ({
      batch: record.batch.index + 1,
      spentUsd: record.spentUsd > 0 ? record.spentUsd : (record.outcome.costUsd ?? null),
      allowedUsd: ceiling,
      attempts: record.attempts,
      ceilingHit: Boolean(record.outcome.budgetExhausted),
    })),
    ceilingHits: records.filter(record => record.outcome.budgetExhausted).map(record => record.batch.index + 1),
    budgetHit: drained.budgetHit,
    timedOut: drained.timedOut,
    interrupted: drained.interrupted,
    concurrency: { configured: input.workers, lowest: input.workers },
    retried,
    // Same shape as runBatches: allowed = max retries (attempts − 1). Coordinator uses one cap for every cause.
    retriesAllowed: { allowed: maxRetries, providerConnection: connectionRetries },
    failures: records
      .filter(record => !record.outcome.reviewed && record.outcome.failed)
      .map(record => ({
        batch: record.batch.index + 1,
        cause: record.outcome.failure?.cause ?? "unknown",
        message: record.outcome.failure?.message ?? record.outcome.error ?? "thread failed",
      })),
  };
}

/** What serve mode needs beyond the runBatches input. */
export type ServeExtras = { gitHead?: string; batchTimeoutSeconds: number; pinnedSource?: boolean };

/**
 * Run the batches the usual way, or through the coordinator when the flags ask for it. The input is the one runBatches
 * takes (budget, retries, record, run), so both paths share the same model, settings, retry and budget rules.
 */
export function runBatchesOrServe(mode: ScanWorkerMode, input: RunBatchesInput & { ledger: CoverageLedger }, extras: ServeExtras): Promise<RunBatchesResult> {
  if (mode.kind === "inline") return runBatches(input);
  // The pinned runner claims after provider preflight and settles its own durable receipt.
  if (extras.pinnedSource) return runBatches({ ...input, concurrency: mode.workers });
  return runServedBatches({
    ledger: input.ledger,
    scanId: input.scanId,
    ...(extras.gitHead !== undefined ? { gitHead: extras.gitHead } : {}),
    batches: input.batches,
    workers: mode.workers,
    budgetUsd: input.budgetUsd,
    batchTimeoutSeconds: extras.batchTimeoutSeconds,
    ...(input.batchCeilingUsd !== undefined ? { batchCeilingUsd: input.batchCeilingUsd } : {}),
    ...(input.retries !== undefined ? { retries: input.retries } : {}),
    ...(input.random ? { random: input.random } : {}),
    ...(input.record ? { record: input.record } : {}),
    deadline: input.deadline,
    ...(input.shouldStop ? { shouldStop: input.shouldStop } : {}),
    now: input.now ?? Date.now,
    sleep: input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))),
    ...(input.log ? { log: input.log } : {}),
    run: input.run,
  });
}

/** `--fallback-model` and `--rerun-refused` re-run refused batches after the main run; serve mode does not do that. */
export function serveFlagWarnings(mode: ScanWorkerMode, options: { fallbackModel?: string; rerunRefused?: boolean }): string | undefined {
  if (mode.kind !== "serve" || (options.fallbackModel === undefined && !options.rerunRefused)) return undefined;
  return "warning: --fallback-model and --rerun-refused do nothing with --serve-ledger or --workers; refused batches stay failed. Run the scan without them to re-run refused batches.";
}
