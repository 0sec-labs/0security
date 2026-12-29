/**
 * Run a large scan as several threads, one per batch of units, and keep the coverage ledger honest.
 *
 * The orchestration is separate from the console so it can be tested without one: `run` starts one thread and says how it
 * ended. A batch counts as reviewed only when its thread finished normally. A batch that stopped at its budget, hit the time
 * limit or failed stays pending, with the reason, and so does every batch that was never started. Inside a batch that did
 * finish, a unit whose files the thread never opened stays pending with the reason "not opened".
 */
import type { Batch, InventoryUnit } from "@0/engine";
import type { CoverageStatus, CoverageSummary, LedgerUnit, NewUnitResult } from "@0/engine/storage";
import type { ScanCoverage, ScanFileCoverage } from "@0/engine/shared";
import type { FailureCause, ScanFailure } from "./scan-failure.js";
import { unitResultRows, type BatchEvidence, type UnitRecord } from "./scan-unit-results.js";

/** The least a batch gets. Below this the scan stops and leaves the rest pending instead of starting threads that cannot finish. */
export const MIN_BATCH_BUDGET_USD = 0.05;
/** The ledger reason of units whose batch was never run because the caps the caller set leave less than a batch needs. */
export const TOO_SMALL_REASON = "budget too small for a batch";
/** Failed batches in a row after which the scan stops starting new ones. */
const MAX_CONSECUTIVE_FAILURES = 3;

/** Retries of a failed batch when `--retries` is not given. */
export const DEFAULT_RETRIES = 2;
/** Follow-up rounds that ask a review to inspect the source files it skipped. */
export const DEFAULT_COVERAGE_ROUNDS = 1;
export const MAX_COVERAGE_ROUNDS = 5;
export const coverageRounds = (options: { coverageRounds?: string }) => Number(options.coverageRounds ?? DEFAULT_COVERAGE_ROUNDS);
/** Extra retries for transient `provider_connection` socket resets when retries are enabled. */
export const CONNECTION_EXTRA_RETRIES = 2;
/** The longest wait between two attempts of a batch. */
const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 2_000;

/** The most batches `--concurrency` can ever ask for. `ZERO_SCAN_MAX_CONCURRENCY` can lower the limit but never pass this. */
export const BATCH_CONCURRENCY_CEILING = 16;
/** What `--concurrency` allows when `ZERO_SCAN_MAX_CONCURRENCY` is not set. */
export const DEFAULT_MAX_BATCH_CONCURRENCY = 8;

/**
 * The most batches one scan may run at the same time: `ZERO_SCAN_MAX_CONCURRENCY` when it is a whole number from 1 up to
 * the ceiling, else the default. A bad value is ignored, not trusted: the limit protects the model provider, the console
 * and the machine, so a typo must not remove it.
 */
export function maxBatchConcurrency(env: Record<string, string | undefined> = process.env): number {
  const raw = env["ZERO_SCAN_MAX_CONCURRENCY"]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_MAX_BATCH_CONCURRENCY;
  const value = Number(raw);
  return value >= 1 && value <= BATCH_CONCURRENCY_CEILING ? value : DEFAULT_MAX_BATCH_CONCURRENCY;
}

/** A scan of more batches than this runs AUTO_BATCH_CONCURRENCY batches at a time when --concurrency is not given. */
export const AUTO_CONCURRENCY_MIN_BATCHES = 10;
/**
 * Batches at a time for a large scan when --concurrency is not given: the documented starting point. One at a time, WebGoat
 * (61 batches) took 81 minutes; on a 35,000-line Java project 8 at a time took 11.5 minutes, but at 6 the provider
 * rate-limited and some batches stayed pending. The scan still slows itself down on rate limits and dropped connections (see runBatches).
 */
export const AUTO_BATCH_CONCURRENCY = 4;

export interface BatchConcurrency { value: number; /** "flag": --concurrency was given and is used exactly; "auto": worked out from the batches. */ source: "flag" | "auto" }

/**
 * How many batches run at the same time: --concurrency exactly when it is given, else 1 for a scan of up to
 * AUTO_CONCURRENCY_MIN_BATCHES batches and AUTO_BATCH_CONCURRENCY above that, never more than ZERO_SCAN_MAX_CONCURRENCY allows.
 */
export function batchConcurrency(typed: string | undefined, batches: number, env: Record<string, string | undefined> = process.env): BatchConcurrency {
  if (typed !== undefined) return { value: Number(typed), source: "flag" };
  return { value: batches > AUTO_CONCURRENCY_MIN_BATCHES ? Math.min(AUTO_BATCH_CONCURRENCY, maxBatchConcurrency(env)) : 1, source: "auto" };
}

/** The ledger reason of units of a reviewed batch whose files the thread never opened, even after the follow-up rounds. */
export const NOT_OPENED_REASON = "not opened";

/** The ledger reason of units whose batch the model provider refused. */
export const REFUSED_REASON = "refused by the model provider";

/** The ledger reason of units whose batch stopped at its own spending ceiling while budget was left. */
export const CEILING_REASON = "batch ceiling";

export type StopReason = "budget" | "time limit" | "thread failed" | "timeout" | "interrupted";

export interface BatchOutcome {
  threadId?: string;
  /** The thread finished normally: not failed, not cancelled at the time limit, not stopped at its budget. */
  reviewed: boolean;
  costUsd?: number;
  budgetExhausted: boolean;
  timedOut: boolean;
  failed: boolean;
  error?: string;
  /** The operator interrupted the scan (SIGINT or SIGTERM) and the thread was cancelled. The batch stays pending. */
  interrupted?: boolean;
  /** The batch hit its own time limit (the scan's limit has not passed). The batch stays pending, the scan goes on. */
  batchTimedOut?: boolean;
  /** Why the thread failed, when it did. Decides whether the batch is tried again. */
  failure?: ScanFailure;
  /** Units of a batch that finished normally whose files the thread never opened, even after the follow-up rounds: they stay pending. */
  notOpenedUnitIds?: readonly string[];
  /** The findings and tokens of the thread, for the per-unit result log. */
  evidence?: BatchEvidence;
  /** This attempt owns its durable lease and settles the ledger in one transaction. */
  durable?: "settled" | "pending" | "not-dispatched";
}

/** One batch that was tried more than once. */
export interface BatchRetry { batch: number; attempts: number; causes: FailureCause[]; recovered: boolean }
export interface BatchFailure { batch: number; cause: FailureCause; message: string }

export interface LedgerPort {
  mark(scanId: string, unitIds: readonly string[], update: { status: CoverageStatus; reason?: string; threadId?: string }): void;
  addSpend(scanId: string, usd: number): void;
  addThread(scanId: string, threadId: string): void;
  setPendingReason(scanId: string, reason: string): void;
  /** The append-only per-unit result log; a ledger without it records no results. */
  appendUnitResults?(rows: readonly NewUnitResult[]): void;
}

/**
 * The most one batch may spend. It only guards against one runaway thread eating the pool: batches draw from the shared
 * remaining budget, so most never come near it. Half of the budget with one or two batches in flight, less as more run
 * at the same time (their ceilings are reserved together), never below a quarter.
 */
export function defaultBatchCeiling(budgetUsd: number, concurrency: number): number {
  return budgetUsd * Math.max(0.25, Math.min(0.5, 1 / Math.max(1, concurrency)));
}

/** What one batch spent and the most it was allowed, summed over its attempts. */
export interface BatchSpend { batch: number; spentUsd: number | null; allowedUsd: number; attempts: number; ceilingHit: boolean }

export interface RunBatchesInput {
  batches: readonly Batch[];
  ledger: LedgerPort;
  scanId: string;
  /** What this run may still spend in total. */
  budgetUsd: number;
  /** Epoch milliseconds after which no batch is started. */
  deadline: number;
  concurrency: number;
  /** The batches of the whole scan, for "batch N of M" (N is the scan's own number, the same in every run). Default: the batches of this run. */
  total?: number;
  /** Milliseconds of silence after which a line says the run is still working (default 60 s, 0 turns it off). */
  heartbeatMs?: number;
  /** True once the operator interrupted the scan: no batch starts and the pending ones are marked interrupted. */
  shouldStop?: () => boolean;
  /** The least a batch needs to be worth running (default MIN_BATCH_BUDGET_USD). The caller's caps always win over it: a cap below it means no batch runs. */
  minBatchUsd?: number;
  /** The most one batch may spend; the rest of the pool stays available to the others. Default: see defaultBatchCeiling. */
  batchCeilingUsd?: number;
  run(batch: Batch, budgetUsd: number): Promise<BatchOutcome>;
  /** How often a batch that failed for a transient reason is run again. Left undefined, the default (2) applies and a dropped provider connection gets CONNECTION_EXTRA_RETRIES more; a number, even 2, is exact for every error class (0 turns retries off). */
  retries?: number;
  /** Waits between attempts; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  log?: (text: string) => void;
  /** The model and settings behind this run: when given, every finished unit is appended to the ledger's result log. */
  record?: UnitRecord;
}

export interface RunBatchesResult {
  outcomes: Array<{ batch: Batch; outcome: BatchOutcome }>;
  spentUsd: number;
  /** The most one batch was allowed to spend in this run. */
  batchCeilingUsd: number;
  /** Spend and allowance of every batch that ran. */
  perBatch: BatchSpend[];
  /** Batches (1-based) not run because the budget or the ceiling the caller set is below what a batch needs. */
  tooSmall?: { batches: number[]; capUsd: number; floorUsd: number };
  /** Batches that stopped at their own ceiling while the pool still had budget; they stay pending. */
  ceilingHits: number[];
  stopped?: StopReason;
  budgetHit: boolean;
  timedOut: boolean;
  /** The operator interrupted the scan. */
  interrupted: boolean;
  /** The most batches that ran at once, and the lowest the scan fell to after rate limits or failed batches. */
  concurrency: { configured: number; lowest: number };
  /** Batches that needed more than one attempt. */
  retried: BatchRetry[];
  /** The retries a batch was allowed (the default 2 or the explicit --retries), and for a dropped provider connection (more only under the default). */
  retriesAllowed: { allowed: number; providerConnection: number };
  /** Batches that still were not reviewed because of a failure or their own time limit, with the cause. */
  failures: BatchFailure[];
}

/** Wait before retry number `attempt` (1 for the first): doubles each time, 50% to 100% of that, at most 30 s. */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling * (0.5 + random() / 2));
}

/** The longest a Retry-After hint can hold a batch back. */
const MAX_RETRY_AFTER_MS = 120_000;

/** How long the provider asked to wait, read from an error text: a Retry-After header or a "try again in 20s" sentence. Undefined when it asked nothing. */
export function retryAfterMs(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const match = /retry[- _]after\D{0,24}?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?)?/i.exec(text) ?? /try again in\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?)?/i.exec(text);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return undefined;
  const ms = /^m/i.test(match[2] ?? "") ? value : value * 1000;
  return Math.min(MAX_RETRY_AFTER_MS, Math.round(ms));
}

/**
 * Batches that ended unreviewed because of a transient failure, among the last batches that ended, that make the scan run one
 * batch fewer at a time. A drop that the batch's retry got past does not count: the retry worked, so the network is not down.
 */
export const SLOWDOWN_FAILURES = 2;
export const SLOWDOWN_WINDOW = 4;
/** Reviewed batches in a row that bring one batch of concurrency back (a batch that needed a retry and then succeeded counts). */
export const RESTORE_AFTER_SUCCESSES = 2;
/** A reviewed batch this long after the last failed one brings one batch of concurrency back, whatever the streak. */
export const CALM_RESTORE_MS = 120_000;
/**
 * A rate-limited attempt halves how many batches run at once (down to 1), even when its retry then gets through: the provider
 * said the account is over its quota, so the same number of batches would hit the limit again after the pause. Attempts that were
 * already running when the scan slowed down do not halve it again; only one started after the last cut can.
 */
export const RATE_LIMIT_DIVISOR = 2;
/** How often a run that prints nothing says it is still working. */
export const HEARTBEAT_MS = 60_000;

/** A failed batch is tried again only when the cause is transient, and never after budget, timeout or cancellation. */
export function isRetryable(outcome: BatchOutcome): boolean {
  return !outcome.reviewed && outcome.failed && !outcome.budgetExhausted && !outcome.timedOut && !outcome.interrupted && !outcome.batchTimedOut && outcome.failure?.transient === true;
}

/**
 * The budget of the next batch: whatever is left in the pool (minus what running batches may still use), up to the
 * per-batch ceiling. There is no even split: a cheap batch leaves its unused part to the later ones.
 */
export function batchBudget(available: number, ceiling: number): number {
  return Math.max(0, Math.min(available, ceiling));
}

export async function runBatches(input: RunBatchesInput): Promise<RunBatchesResult> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const random = input.random ?? Math.random;
  const maxRetries = Math.max(0, Math.floor(input.retries ?? DEFAULT_RETRIES));
  // Only the unset default is stretched for connection resets; an explicit --retries N stays exactly N.
  const connectionRetries = input.retries === undefined && maxRetries > 0 ? maxRetries + CONNECTION_EXTRA_RETRIES : maxRetries;
  const retried: BatchRetry[] = [];
  const failures: BatchFailure[] = [];
  const perBatch: BatchSpend[] = [];
  const ceilingHits: number[] = [];
  const floor = input.minBatchUsd ?? MIN_BATCH_BUDGET_USD;
  // An explicit ceiling is never raised to the floor and no ceiling passes the budget; only the default one is lifted to the floor.
  const ceiling = Math.min(input.budgetUsd, input.batchCeilingUsd ?? Math.max(floor, defaultBatchCeiling(input.budgetUsd, input.concurrency)));
  let tooSmall: RunBatchesResult["tooSmall"];
  const queue = [...input.batches];
  const outcomes: RunBatchesResult["outcomes"] = [];
  let spent = 0;
  let reserved = 0;
  let stopped: StopReason | undefined;
  let consecutiveFailures = 0;
  let budgetHit = false;
  let timedOut = false;
  let interrupted = false;
  const total = Math.max(input.total ?? 0, input.batches.length, ...input.batches.map(batch => batch.index + 1));
  const labelOf = (batch: Batch): string => `batch ${batch.index + 1} of ${total}`;
  // Heartbeat: a batch can run for minutes and a retry wait is silent, so say now and then that the run is alive.
  const startedAtMs = now();
  let lastLogAt = startedAtMs;
  const say = (text: string): void => { lastLogAt = now(); input.log?.(text); };
  const log = input.log ? say : undefined;
  // Adaptive concurrency: a burst of transient failures (dropped connections, rate limits) lowers how many batches run at once; a run of reviewed batches raises it again.
  let limit = Math.max(1, Math.min(input.concurrency, input.batches.length || 1));
  const configured = limit;
  let lowest = limit;
  let active = 0;
  const recent: boolean[] = [];
  let successStreak = 0;
  let lastFailureAt = Number.NEGATIVE_INFINITY;
  // Called once per batch, when it has ended for good. A drop that a retry got past is not a failed batch: counting it would
  // slow the scan down for a network that works, and the slow run then needs many calm batches to speed up again.
  // A batch that was rate limited on any attempt is not a calm one, even when its retry got through.
  const noteBatch = (outcome: BatchOutcome, label: string, rateLimitedOnce: boolean): void => {
    // A rate limit has its own cut (cutForRateLimit); counting it here too would cut twice and blame the network.
    const failedBatch = !outcome.reviewed && outcome.failure?.transient === true && outcome.failure.cause !== "provider_rate_limit";
    recent.push(failedBatch);
    if (recent.length > SLOWDOWN_WINDOW) recent.shift();
    successStreak = outcome.reviewed && !rateLimitedOnce ? successStreak + 1 : 0;
    if (failedBatch || rateLimitedOnce) lastFailureAt = now();
    if (limit > 1 && recent.filter(Boolean).length >= SLOWDOWN_FAILURES) {
      limit--;
      lowest = Math.min(lowest, limit);
      recent.length = 0;
      successStreak = 0;
      log?.(`${label}: ${SLOWDOWN_FAILURES} of the last ${SLOWDOWN_WINDOW} batches ended unreviewed after their retries (the network keeps dropping); running ${limit} batch${limit === 1 ? "" : "es"} at a time until it settles`);
    } else if (limit < configured && outcome.reviewed && (successStreak >= RESTORE_AFTER_SUCCESSES || now() - lastFailureAt >= CALM_RESTORE_MS)) {
      limit++;
      successStreak = 0;
      log?.(`${label}: the network and the provider look calm again (${RESTORE_AFTER_SUCCESSES} batches in a row reviewed, or ${Math.round(CALM_RESTORE_MS / 1000)}s without a failed batch); running ${limit} batch${limit === 1 ? "" : "es"} at a time again`);
    }
  };
  // The provider's limit is shared by every batch: when one batch is turned away, none of them starts new work for a while.
  let pausedUntil = 0;
  let rateLimitStreak = 0;
  const slowDown = (ms: number, label: string): void => {
    const until = now() + ms;
    if (until <= pausedUntil) return;
    pausedUntil = until;
    log?.(`${label}: the model provider rate limit was hit; no batch starts for ${Math.max(1, Math.round(ms / 1000))}s`);
  };
  // Multiplicative decrease on a rate limit; noteBatch adds one back at a time. `cuts` counts the decreases, so attempts that were in
  // flight together and all got a 429 lower the limit once, not once each.
  let cuts = 0;
  const cutForRateLimit = (startedAtCut: number, label: string): void => {
    if (startedAtCut !== cuts || limit <= 1) return;
    cuts++;
    limit = Math.max(1, Math.floor(limit / RATE_LIMIT_DIVISOR));
    lowest = Math.min(lowest, limit);
    recent.length = 0;
    successStreak = 0;
    log?.(`${label}: the model provider rate limit was hit; running ${limit} batch${limit === 1 ? "" : "es"} at a time until it eases`);
  };
  const holdForRateLimit = async (): Promise<void> => {
    const left = pausedUntil - now();
    if (left > 0) await sleep(left);
  };

  // A worker that throws (a ledger write that fails) must not leave the others running against a ledger the caller is about to
  // close: stop starting batches, let the running ones finish, then rethrow the first error.
  let crash: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (queue.length && !stopped && !crash) {
      await holdForRateLimit();
      // Fewer batches at a time after a burst of transient failures: wait for a slot.
      while (active >= limit && !stopped && queue.length && !input.shouldStop?.() && now() <= input.deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      // Another worker may have taken the last batch, or stopped the scan, while this one waited.
      if (stopped || !queue.length) return;
      if (input.shouldStop?.()) { stopped = "interrupted"; interrupted = true; return; }
      if (now() > input.deadline) { stopped = "time limit"; timedOut = true; return; }
      if (ceiling < floor && !tooSmall) {
        // The caps the caller set leave less than a batch needs: running one would break a cap or waste the spend. Say so and stop.
        const cap = ceiling;
        tooSmall = { batches: [], capUsd: cap, floorUsd: floor };
        for (const batch of queue.splice(0)) {
          tooSmall.batches.push(batch.index + 1);
          input.ledger.mark(input.scanId, batch.units.map(unit => unit.id), { status: "pending", reason: TOO_SMALL_REASON });
          log?.(`${labelOf(batch)}: not reviewed (${TOO_SMALL_REASON}: each batch may spend at most $${Number(cap.toFixed(4))} (--budget $${Number(input.budgetUsd.toFixed(4))}${input.batchCeilingUsd !== undefined ? `, --batch-ceiling $${Number(input.batchCeilingUsd.toFixed(4))}` : ""}) but needs at least $${Number(floor.toFixed(4))}; raise --budget or --batch-ceiling)`);
        }
        stopped = "budget";
        return;
      }
      const available = input.budgetUsd - spent - reserved;
      if (available < floor) {
        // Another batch may still be running and could free some budget; only stop when nothing else holds any.
        if (reserved > 0) { await new Promise(resolve => setTimeout(resolve, 50)); continue; }
        stopped = "budget";
        budgetHit = true;
        return;
      }
      const batch = queue.shift()!;
      active++;
      const label = labelOf(batch);
      let outcome!: BatchOutcome; // the loop below runs at least once and assigns it before it breaks
      const causes: FailureCause[] = [];
      let attempts = 0;
      let batchSpent: number | null = 0;
      let allowed = 0;
      let cappedByCeiling = false;
      // What this batch has been charged in this run over all its attempts, failed ones included. The ceiling bounds this total.
      let batchCharged = 0;
      let ceilingStop = false;
      let rateLimitedOnce = false;
      const recordAttempt = (attemptOutcome: BatchOutcome, startedAt: string): void => {
        if (!(input.record && input.ledger.appendUnitResults)) return;
        try { input.ledger.appendUnitResults(unitResultRows({ scanId: input.scanId, units: batch.units, outcome: attemptOutcome, record: input.record, startedAt, finishedAt: new Date(now()).toISOString() })); }
        catch (error) { log?.(`${label}: could not record the unit results: ${error instanceof Error ? error.message : String(error)}`); }
      };
      for (;;) {
        await holdForRateLimit();
        // The room checked before the wait for a free slot, the rate-limit pause or the retry delay may have been taken by batches that
        // started meanwhile. A batch is never started with less than it needs (the console rejects a non-positive ceiling): wait for
        // the running ones to give back what they did not use, and when nothing is running, stop with the budget.
        let room = input.budgetUsd - spent - reserved;
        while (batchBudget(room, ceiling - batchCharged) < floor && reserved > 0) {
          await new Promise(resolve => setTimeout(resolve, 50));
          room = input.budgetUsd - spent - reserved;
        }
        const share = batchBudget(room, ceiling - batchCharged);
        allowed = Math.max(allowed, batchCharged + share);
        cappedByCeiling = share < room;
        if (share < floor) {
          // On a retry the earlier failure stays the batch's outcome; a batch that never ran is simply not reviewed for want of budget.
          if (attempts === 0) {
            outcome = { reviewed: false, budgetExhausted: true, timedOut: false, failed: false };
            attempts++;
            recordAttempt(outcome, new Date(now()).toISOString());
          }
          break;
        }
        const startedAt = new Date(now()).toISOString();
        reserved += share;
        const startedAtCut = cuts;
        try { outcome = await input.run(batch, share); }
        catch (error) { outcome = { reviewed: false, budgetExhausted: false, timedOut: false, failed: true, error: error instanceof Error ? error.message : String(error) }; }
        reserved -= share;
        attempts++;
        // A thread that ran but reported no cost is assumed to have used its share; one that never started used nothing.
        // A failed attempt costs the same as any other: it counts against the total budget.
        const charged = outcome.costUsd ?? (outcome.threadId ? share : 0);
        spent += charged;
        batchCharged += charged;
        batchSpent = batchSpent === null || (outcome.costUsd === undefined && outcome.threadId) ? null : batchSpent + charged;
        if (!outcome.durable) {
          if (outcome.threadId) input.ledger.addThread(input.scanId, outcome.threadId);
          if (outcome.costUsd !== undefined) input.ledger.addSpend(input.scanId, outcome.costUsd);
          recordAttempt(outcome, startedAt);
        }
        if (outcome.failure && !outcome.reviewed) causes.push(outcome.failure.cause);
        // A retry may use a new lease after a metered
        // attempt settles. Pending receipts retain their lease and stop here.
        if (outcome.interrupted || (outcome.durable && (
          outcome.durable !== "settled" ||
          outcome.costUsd === undefined || !Number.isFinite(outcome.costUsd) || outcome.costUsd < 0
        ))) break;
        const rateLimited = !outcome.reviewed && outcome.failure?.cause === "provider_rate_limit";
        rateLimitStreak = rateLimited ? rateLimitStreak + 1 : outcome.reviewed ? 0 : rateLimitStreak;
        if (rateLimited) { rateLimitedOnce = true; cutForRateLimit(startedAtCut, label); }
        const allowedRetries = outcome.failure?.cause === "provider_connection" ? connectionRetries : maxRetries;
        if (!isRetryable(outcome) || attempts > allowedRetries) {
          if (rateLimited) slowDown(retryDelayMs(rateLimitStreak, random), label);
          break;
        }
        // The provider's own Retry-After wins over the backoff when it asks for longer.
        const asked = retryAfterMs(outcome.error) ?? retryAfterMs(outcome.failure?.message);
        const delay = Math.max(retryDelayMs(rateLimited ? rateLimitStreak : attempts, random), asked ?? 0);
        if (rateLimited) slowDown(delay, label);
        if (ceiling - batchCharged < floor && input.budgetUsd - spent >= floor) {
          ceilingStop = true;
          log?.(`${label}: ${attempts} attempt${attempts === 1 ? "" : "s"} used $${batchCharged.toFixed(4)} of its $${Number(ceiling.toFixed(4))} per-batch ceiling; not trying again`);
          break;
        }
        if (now() + delay > input.deadline || input.budgetUsd - spent - reserved < floor) break;
        log?.(`${label}: ${outcome.failure?.message ?? outcome.error ?? "failed"}; trying again in ${Math.max(1, Math.round(delay / 1000))}s (retry ${attempts} of ${allowedRetries}, $${spent.toFixed(4)} spent so far)`);
        await sleep(delay);
        // A rate limit may have lowered the limit while this batch held its slot: wait for room before trying again, or the
        // retries of a burst would all go out together and meet the same limit.
        if (active > limit) {
          active--;
          while (active >= limit) await new Promise(resolve => setTimeout(resolve, 20));
          active++;
        }
      }
      if (!outcome.interrupted) noteBatch(outcome, label, rateLimitedOnce);
      // The pool is dry only when what is left cannot start another batch. A thread that stopped at its own allowance
      // while the pool still had budget did not use up the budget: the report must not say it did.
      // A batch that was allowed everything the pool had, with nothing held by other batches, and stopped, used the pool up.
      const poolDry = input.budgetUsd - spent < floor || (outcome.budgetExhausted && !cappedByCeiling && reserved === 0);
      const ceilingHit = (outcome.budgetExhausted && !poolDry) || (ceilingStop && !outcome.reviewed);
      if (ceilingHit) ceilingHits.push(batch.index + 1);
      perBatch.push({ batch: batch.index + 1, spentUsd: batchSpent, allowedUsd: allowed, attempts, ceilingHit });
      outcomes.push({ batch, outcome });
      if (attempts > 1) retried.push({ batch: batch.index + 1, attempts, causes, recovered: outcome.reviewed });
      const ids = batch.units.map(unit => unit.id);
      const threadId = outcome.threadId;
      if (outcome.reviewed) {
        // A thread that ended normally has reviewed the units whose files it opened; the others wait for a resume.
        const skipped = new Set(outcome.notOpenedUnitIds ?? []);
        const opened = ids.filter(id => !skipped.has(id));
        if (!outcome.durable && opened.length) input.ledger.mark(input.scanId, opened, { status: "reviewed", ...(threadId ? { threadId } : {}) });
        if (!outcome.durable && skipped.size) input.ledger.mark(input.scanId, ids.filter(id => skipped.has(id)), { status: "pending", reason: NOT_OPENED_REASON, ...(threadId ? { threadId } : {}) });
        consecutiveFailures = 0;
      } else {
        const reason: StopReason = outcome.interrupted ? "interrupted" : outcome.budgetExhausted && poolDry ? "budget" : outcome.timedOut ? "time limit" : outcome.batchTimedOut ? "timeout" : "thread failed";
        // A refusal is not a failure to try again or to resume with the same model: the units say so, and the report lists them as not reviewed.
        const refused = outcome.failure?.cause === "provider_refusal";
        if (!outcome.durable) input.ledger.mark(input.scanId, ids, { status: "pending", reason: refused ? REFUSED_REASON : ceilingHit ? CEILING_REASON : reason, ...(threadId ? { threadId } : {}) });
        if (outcome.budgetExhausted && poolDry) budgetHit = true;
        if (outcome.interrupted) { interrupted = true; stopped = "interrupted"; }
        else if (outcome.durable === "pending") {
          stopped = "thread failed";
          failures.push({ batch: batch.index + 1, cause: "unknown", message: outcome.error ?? "Source usage receipt is pending." });
        }
        else if (outcome.timedOut) { timedOut = true; stopped = "time limit"; }
        else if ((outcome.failed || outcome.batchTimedOut) && !outcome.budgetExhausted) {
          if (outcome.failure || outcome.error || outcome.batchTimedOut) failures.push({ batch: batch.index + 1, cause: outcome.failure?.cause ?? (outcome.batchTimedOut ? "batch_timeout" : "unknown"), message: outcome.failure?.message ?? (outcome.error ?? (outcome.batchTimedOut ? "A batch reached its time limit" : "")).slice(0, 240) });
          // A corrupt database fails the scan at once: later batches would write into the same damaged file.
          if (outcome.failure?.cause === "database_corrupt") stopped = "thread failed";
          else if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) stopped = outcome.batchTimedOut ? "timeout" : "thread failed";
        } else consecutiveFailures = 0;
      }
      active--;
      const why = ceilingHit ? "per-batch ceiling" : outcome.interrupted ? "interrupted" : outcome.budgetExhausted ? "budget" : outcome.timedOut ? "time limit" : outcome.batchTimedOut ? "timeout" : "failed";
      const detail = outcome.failure?.message ?? (outcome.failed && outcome.error ? outcome.error.slice(0, 200) : "");
      log?.(`${label}: ${outcome.reviewed ? `reviewed${attempts > 1 ? ` (after ${attempts - 1} ${attempts === 2 ? "retry" : "retries"})` : ""}` : `not reviewed (${why}${detail ? `: ${detail}` : ""}${attempts > 1 ? `; ${attempts - 1} ${attempts === 2 ? "retry" : "retries"} used` : ""})`}`);
    }
  };
  const beat = input.heartbeatMs ?? HEARTBEAT_MS;
  const timer = beat > 0 && input.log ? setInterval(() => {
    if (now() - lastLogAt < beat) return;
    const minutes = Math.floor((now() - startedAtMs) / 60_000);
    const waiting = pausedUntil > now() ? "; waiting out the provider's rate limit" : "";
    say(`still working: ${active} batch${active === 1 ? "" : "es"} running, ${outcomes.filter(item => item.outcome.reviewed).length} of ${input.batches.length} reviewed in this run, ${minutes} min elapsed${waiting}`);
  }, beat) : undefined;
  timer?.unref?.();
  try { await Promise.all(Array.from({ length: configured }, () => worker().catch((error: unknown) => { crash ??= { error }; }))); } finally { if (timer) clearInterval(timer); }
  if (crash) throw crash.error;
  if (queue.length && stopped) input.ledger.setPendingReason(input.scanId, stopped);
  return { outcomes, spentUsd: spent, batchCeilingUsd: ceiling, perBatch, ceilingHits, ...(tooSmall ? { tooSmall } : {}), ...(stopped ? { stopped } : {}), budgetHit, timedOut, interrupted, concurrency: { configured, lowest }, retried, failures, retriesAllowed: { allowed: maxRetries, providerConnection: connectionRetries } };
}

/** A ledger row as an inventory unit, to batch what is still pending. */
export function unitFromLedger(row: LedgerUnit): InventoryUnit {
  return { id: row.unitId, kind: row.kind as InventoryUnit["kind"], path: row.path, ...(row.startLine !== undefined ? { startLine: row.startLine } : {}), ...(row.name ? { name: row.name } : {}), ...(row.files ? { files: row.files } : {}) };
}

/** The `coverage` object of a report: counts, the sentence, and the first units not reached. */
export function coverageReport(summary: CoverageSummary, statement: string, units: readonly LedgerUnit[], run?: { retried: readonly BatchRetry[]; failures: readonly BatchFailure[]; retriesAllowed: number | { allowed: number; providerConnection: number }; files?: ScanFileCoverage; budget?: { totalUsd: number; spentUsd: number; reservedUsd?: number; batchCeilingUsd: number; perBatch: readonly BatchSpend[] } }): ScanCoverage {
  const pending = units.filter(unit => unit.status === "pending" || unit.status === "claimed");
  const pendingReason = (unit: LedgerUnit) => unit.status === "claimed" ? "claimed by a worker" : unit.reason;
  const batchIds = new Set(units.map(unit => unit.batch));
  const open = new Set(pending.map(unit => unit.batch));
  const batches = { total: batchIds.size, reviewed: batchIds.size - open.size };
  // Why each batch that is not reviewed is not: one entry per batch, the most common reason of its pending units.
  const byBatch = new Map<number, Map<string, number>>();
  for (const unit of pending) {
    const reasons = byBatch.get(unit.batch) ?? new Map<string, number>();
    const reason = pendingReason(unit) ?? "not reached";
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    byBatch.set(unit.batch, reasons);
  }
  const notReviewed = [...byBatch.entries()].sort((a, b) => a[0] - b[0]).map(([batch, reasons]) => ({ batch: batch + 1, units: [...reasons.values()].reduce((a, b) => a + b, 0), reason: [...reasons.entries()].sort((a, b) => b[1] - a[1])[0]![0] }));
  return {
    scanId: summary.scanId,
    complete: summary.complete,
    statement,
    entryPoints: summary.entryPoints,
    otherGroups: summary.otherGroups,
    byKind: summary.byKind,
    notReached: summary.notReached,
    batches: { total: batches.total, reviewed: batches.reviewed, pending: batches.total - batches.reviewed },
    ...(notReviewed.length ? { notReviewed } : {}),
    ...(run?.budget ? { budget: { runSpentUsd: run.budget.spentUsd, ...(run.budget.reservedUsd ? { reservedUsd: run.budget.reservedUsd } : {}), remainingUsd: Math.max(0, run.budget.totalUsd - run.budget.spentUsd - (run.budget.reservedUsd ?? 0)), batchCeilingUsd: run.budget.batchCeilingUsd, perBatch: run.budget.perBatch.map(item => ({ batch: item.batch, spentUsd: item.spentUsd, allowedUsd: item.allowedUsd, attempts: item.attempts, ...(item.ceilingHit ? { ceilingHit: true } : {}) })) } } : {}),
    ...(run ? { retries: { ...(typeof run.retriesAllowed === "number" ? { allowed: run.retriesAllowed } : { allowed: run.retriesAllowed.allowed, ...(run.retriesAllowed.providerConnection !== run.retriesAllowed.allowed ? { providerConnection: run.retriesAllowed.providerConnection } : {}) }), total: run.retried.reduce((sum, item) => sum + item.attempts - 1, 0), batches: run.retried.map(item => ({ batch: item.batch, attempts: item.attempts, causes: [...item.causes], recovered: item.recovered })) } } : {}),
    ...(run?.files ? run.files : {}),
    ...(run?.failures.some(item => item.cause === "provider_refusal") ? { refusedBatches: run.failures.filter(item => item.cause === "provider_refusal").length } : {}),
    ...(run?.failures.length ? { failures: run.failures.map(item => ({ batch: item.batch, cause: item.cause, message: item.message })) } : {}),
    pendingUnits: pending.slice(0, 100).map(unit => ({ kind: unit.kind, path: unit.path, ...(unit.startLine !== undefined ? { startLine: unit.startLine } : {}), ...(unit.name ? { name: unit.name } : {}), ...(unit.files ? { files: unit.files } : {}), batch: unit.batch + 1, ...(pendingReason(unit) ? { reason: pendingReason(unit) } : {}) })),
  };
}

export function fileCoverageOf(passes: ReadonlyArray<{ files: { expected: readonly string[]; unopened: readonly string[]; rounds: number } }>, allowed: number): ScanFileCoverage | undefined {
  const expected = new Set(passes.flatMap(pass => pass.files.expected));
  if (!expected.size) return undefined;
  const missed = [...expected].filter(file => passes.filter(pass => pass.files.expected.includes(file)).every(pass => pass.files.unopened.includes(file))).sort();
  return { inScope: expected.size, opened: expected.size - missed.length, unopened: missed.slice(0, 100), unopenedCount: missed.length, rounds: { allowed, used: passes.reduce((sum, pass) => sum + pass.files.rounds, 0) } };
}

export function summarizeBatchRuns(
  batches: readonly Batch[],
  batchRuns: ReadonlyMap<number, { attempts: number; durationMs: number; costUsd: number | null; threadIds: string[] }>,
  units: readonly LedgerUnit[],
  childrenCount: (threadId: string) => number | undefined,
  includeChildren: boolean,
) {
  return batches.map(batch => {
    const stats = batchRuns.get(batch.index) ?? { attempts: 0, durationMs: 0, costUsd: 0, threadIds: [] };
    const ids = new Set(batch.units.map(unit => unit.id));
    return {
      batch: batch.index + 1,
      ...(batch.module ? { module: batch.module } : {}),
      ...(batch.owners ? { owners: batch.owners } : {}),
      ...stats,
      reviewedUnits: units.filter(unit => ids.has(unit.unitId) && unit.status === "reviewed").length,
      totalUnits: ids.size,
      ...(includeChildren ? { children: stats.threadIds.reduce((sum, id) => sum + (childrenCount(id) ?? 0), 0) } : {}),
    };
  });
}
