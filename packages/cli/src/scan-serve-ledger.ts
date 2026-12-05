/**
 * Multi-worker batched scan: `--serve-ledger` and `--workers <n>`.
 *
 * One process owns the ledger through LedgerCoordinator (claim / lease / result).
 * In-process workers never open the database; they only call the coordinator.
 * Default scan behaviour (no flags) stays on runBatches.
 */
import type { Batch, InventoryUnit, UnitKind } from "@0/engine";
import { UNIT_KINDS } from "@0/engine";
import {
  defaultLeaseTtlMs,
  LedgerCoordinator,
  type ClaimRefusal,
  type CoverageLedger,
  type LedgerUnit,
} from "@0/engine/storage";
import { UsageError } from "./commands/output.js";
import {
  BATCH_CONCURRENCY_CEILING,
  defaultBatchCeiling,
  type BatchOutcome,
  type RunBatchesResult,
} from "./scan-batches.js";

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
};

export type DrainLedgerResult = {
  outcomes: Array<{ batch: Batch; outcome: BatchOutcome }>;
  spentUsd: number;
  interrupted: boolean;
  timedOut: boolean;
  budgetHit: boolean;
  /** Why the last null claim came back, when the drain stopped on an empty claim. */
  stopReason?: ClaimRefusal;
};

/**
 * Run `workers` claim loops against one LedgerCoordinator until the ledger has nothing left to hand out.
 * Workers never open the database. Double-claim is impossible because the coordinator assigns leases transactionally.
 */
export async function drainLedgerWithWorkers(input: DrainLedgerInput): Promise<DrainLedgerResult> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const renewEveryMs = input.renewEveryMs ?? 60_000;
  const planned = new Map(input.batches.map(batch => [batch.index, batch]));
  const outcomes: DrainLedgerResult["outcomes"] = [];
  let spentUsd = 0;
  let interrupted = false;
  let timedOut = false;
  let budgetHit = false;
  let stopReason: ClaimRefusal | undefined;
  let done = false;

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

      const { claim, reason } = input.coordinator.claimOutcome({
        scanId: input.scanId,
        ...(input.gitHead !== undefined ? { gitHead: input.gitHead } : {}),
        nowMs: now(),
      });

      if (!claim) {
        stopReason = reason;
        // Another in-process worker still holds the lease or its budget share; wait and retry.
        // Do not treat a stale all_leased as finished: the holder may free the next pending batch.
        // Always yield on a timer so a no-op test sleep cannot starve the workers that still hold leases.
        if (reason === "all_leased" || reason === "budget_reserved") {
          await sleep(25);
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          continue;
        }
        if (reason === "budget_exhausted") budgetHit = true;
        done = true;
        return;
      }

      const batch = batchForClaim(planned, claim.batch, claim.units);
      const label = `worker ${workerIndex + 1} batch ${batch.index + 1}`;
      input.log?.(`${label}: claimed (lease ${claim.leaseId}, share $${claim.budgetShareUsd.toFixed(4)})`);
      let renewTimer: ReturnType<typeof setInterval> | undefined;
      let outcome: BatchOutcome;
      try {
        renewTimer = setInterval(() => {
          try {
            input.coordinator.renew({
              scanId: input.scanId,
              batch: claim.batch,
              leaseId: claim.leaseId,
              nowMs: now(),
            });
          } catch {
            // Lease may have expired or completed; the result path handles that.
          }
        }, renewEveryMs);
        // Unref so a hung renew interval cannot keep the process alive after workers finish.
        renewTimer.unref?.();
        outcome = await input.run(batch, claim.budgetShareUsd);
      } catch (error) {
        outcome = {
          reviewed: false,
          budgetExhausted: false,
          timedOut: false,
          failed: true,
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        if (renewTimer) clearInterval(renewTimer);
      }

      const costUsd = outcome.costUsd ?? 0;
      spentUsd += costUsd;
      outcomes.push({ batch, outcome });

      input.coordinator.result({
        scanId: input.scanId,
        batch: claim.batch,
        nowMs: now(),
        result: {
          leaseId: claim.leaseId,
          reviewed: outcome.reviewed,
          costUsd,
          ...(outcome.threadId !== undefined ? { threadId: outcome.threadId } : {}),
          ...(outcome.notOpenedUnitIds !== undefined ? { notOpenedUnitIds: outcome.notOpenedUnitIds } : {}),
          ...(outcome.error !== undefined || outcome.failure?.message
            ? { failureCause: outcome.failure?.message ?? outcome.error }
            : {}),
          findings: [],
        },
      });

      if (outcome.interrupted) {
        interrupted = true;
        done = true;
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: input.workers }, (_, index) => worker(index)));
  return { outcomes, spentUsd, interrupted, timedOut, budgetHit, ...(stopReason ? { stopReason } : {}) };
}

export type ServeCoordinatorOptions = {
  batchTimeoutSeconds?: number;
  batchCeilingUsd?: number;
};

/** Lease TTL matches the design: --batch-timeout plus 120 s grace (via defaultLeaseTtlMs when unset). */
export function serveCoordinatorOptions(options: ServeCoordinatorOptions = {}): ConstructorParameters<typeof LedgerCoordinator>[1] {
  const batchTimeoutMs = options.batchTimeoutSeconds !== undefined
    ? Math.max(1, options.batchTimeoutSeconds) * 1000
    : undefined;
  return {
    leaseTtlMs: batchTimeoutMs !== undefined ? batchTimeoutMs + 120_000 : defaultLeaseTtlMs(),
    ...(options.batchCeilingUsd !== undefined ? { batchCeilingUsd: options.batchCeilingUsd } : {}),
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
  deadline: number;
  shouldStop?: () => boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log?: (text: string) => void;
  run: (batch: Batch, budgetUsd: number) => Promise<BatchOutcome>;
};

/** Drain the ledger through LedgerCoordinator and shape the result like runBatches for the scan report. */
export async function runServedBatches(input: RunServedBatchesInput): Promise<RunBatchesResult> {
  const coordinator = new LedgerCoordinator(input.ledger, serveCoordinatorOptions({
    batchTimeoutSeconds: input.batchTimeoutSeconds,
    ...(input.batchCeilingUsd !== undefined ? { batchCeilingUsd: input.batchCeilingUsd } : {}),
  }));
  input.log?.(`serving the ledger with ${input.workers} worker${input.workers === 1 ? "" : "s"} (coordinator owns claim, lease and result)`);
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
  });
  const ceiling = Math.min(
    input.budgetUsd,
    input.batchCeilingUsd ?? defaultBatchCeiling(input.budgetUsd, input.workers),
  );
  return {
    outcomes: drained.outcomes,
    spentUsd: drained.spentUsd,
    batchCeilingUsd: ceiling,
    perBatch: drained.outcomes.map(({ batch, outcome }) => ({
      batch: batch.index + 1,
      spentUsd: outcome.costUsd ?? null,
      allowedUsd: ceiling,
      attempts: 1,
      ceilingHit: Boolean(outcome.budgetExhausted),
    })),
    ceilingHits: drained.outcomes.filter(item => item.outcome.budgetExhausted).map(item => item.batch.index + 1),
    budgetHit: drained.budgetHit,
    timedOut: drained.timedOut,
    interrupted: drained.interrupted,
    concurrency: { configured: input.workers, lowest: input.workers },
    retried: [],
    retriesAllowed: { allowed: 0, providerConnection: 0 },
    failures: drained.outcomes
      .filter(item => !item.outcome.reviewed && item.outcome.failed)
      .map(item => ({
        batch: item.batch.index + 1,
        cause: item.outcome.failure?.cause ?? "unknown",
        message: item.outcome.failure?.message ?? item.outcome.error ?? "thread failed",
      })),
  };
}
