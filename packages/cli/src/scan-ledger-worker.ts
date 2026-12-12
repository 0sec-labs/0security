/**
 * Remote worker for a served batch ledger (#724): another process or machine claims batches from the coordinator over
 *   POST /api/scans/<id>/claim
 *   POST /api/scans/<id>/batches/<n>/lease
 *   POST /api/scans/<id>/batches/<n>/result
 * and runs each one with the budget share the claim gave it. The worker never opens the findings database: the
 * coordinator owns the budget, the attempt count and the re-queue, as it does for in-process workers.
 */
import type { Batch } from "@0/engine";
import type { ClaimRefusal } from "@0/engine/storage";
import { z } from "zod";
import { isRetryable, retryAfterMs, retryDelayMs, type BatchOutcome } from "./scan-batches.js";
import { COST_OVERRUN_FACTOR, failureCauseForCoordinator, findingsForCoordinator, inventoryUnitFromLedger } from "./scan-serve-ledger.js";

/** The coordinator answered with an error status. 409 on a claim means this worker cannot serve the scan (another git HEAD). */
export class LedgerRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "LedgerRequestError";
  }
}

export type LedgerEndpoint = {
  /** Base URL of the engine that serves the ledger, e.g. http://10.0.0.5:4040. */
  url: string;
  /** The engine's control token or engine bearer, sent as Authorization: Bearer. */
  token: string;
  scanId: string;
  fetch?: typeof fetch;
};

const REFUSALS = ["no_pending", "all_leased", "budget_exhausted", "budget_reserved"] as const satisfies readonly ClaimRefusal[];

const unitSchema = z.object({
  unitId: z.string(),
  kind: z.string(),
  path: z.string(),
  startLine: z.number().int().optional(),
  name: z.string().optional(),
  files: z.array(z.string()).optional(),
});

const claimSchema = z.union([
  z.object({
    claim: z.object({
      batch: z.number().int().nonnegative(),
      leaseId: z.string().min(1),
      expiresAtMs: z.number(),
      budgetShareUsd: z.number().nonnegative(),
      units: z.array(unitSchema).min(1),
    }),
  }),
  z.object({ claim: z.null(), reason: z.enum(REFUSALS) }),
]);

const renewSchema = z.object({ lease: z.object({ expiresAtMs: z.number() }) });
const resultSchema = z.object({ accepted: z.enum(["complete", "late"]), unitsMarkedReviewed: z.boolean() });

async function post<T>(endpoint: LedgerEndpoint, path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
  const url = endpoint.url.replace(/\/+$/, "") + "/api/scans/" + encodeURIComponent(endpoint.scanId) + path;
  const response = await (endpoint.fetch ?? fetch)(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + endpoint.token },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let data: unknown;
  try { data = JSON.parse(text); } catch { data = undefined; }
  if (!response.ok) {
    const message = data && typeof data === "object" && "error" in data && typeof data.error === "string" ? data.error : "HTTP " + response.status;
    throw new LedgerRequestError(message, response.status);
  }
  return schema.parse(data);
}

/** A transport failure or a 5xx: the request may be tried again. A 4xx is the coordinator's answer. */
function transient(error: unknown): boolean {
  return !(error instanceof LedgerRequestError) || error.status >= 500;
}

/** A batch outcome plus the findings to upload: the coordinator cannot read this worker's console database. */
export type RemoteBatchOutcome = BatchOutcome & {
  /** The thread's findings as stored, uploaded with the result. Without them only the evidence ids go up. */
  findings?: ReadonlyArray<Record<string, unknown>>;
};

export type LedgerWorkerInput = {
  endpoint: LedgerEndpoint;
  /** HEAD of the worker's checkout. The coordinator refuses the claim (409) when the scan recorded another one. */
  gitHead: string;
  /** Run one batch with at most budgetUsd. The signal aborts when the lease is lost: stop and report what was spent. */
  run: (batch: Batch, budgetUsd: number, signal: AbortSignal) => Promise<RemoteBatchOutcome>;
  /** Lease renewal while a batch runs (default 60 s, docs/design/scan-concurrency.md). */
  renewEveryMs?: number;
  /** Wait before asking again when every pending batch is leased or its money is held by live leases (default 5 s). */
  pollEveryMs?: number;
  /** Tries for one result upload over a dropped connection or a 5xx (default 3). */
  resultTries?: number;
  shouldStop?: () => boolean;
  deadline?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  log?: (text: string) => void;
};

export type LedgerWorkerStop = "no_pending" | "budget_exhausted" | "interrupted" | "timed_out";

export type LedgerWorkerResult = {
  /** Every batch this worker ran, in order, with what the coordinator made of its result. */
  batches: Array<{ batch: number; outcome: RemoteBatchOutcome; result: "complete" | "late" | "refused" }>;
  spentUsd: number;
  /** Cost above COST_OVERRUN_FACTOR x the share: the coordinator refuses it, so it is not on the scan's books. */
  unreportedUsd: number;
  stoppedBy: LedgerWorkerStop;
};

/**
 * Claim, run and report batches until the coordinator has nothing this worker can take. Several workers, in this
 * process or others, can drain one scan; the coordinator hands each batch to one lease at a time.
 */
export async function runLedgerWorker(input: LedgerWorkerInput): Promise<LedgerWorkerResult> {
  const { endpoint, gitHead, log } = input;
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const renewEveryMs = input.renewEveryMs ?? 60_000;
  const pollEveryMs = input.pollEveryMs ?? 5_000;
  const resultTries = Math.max(1, input.resultTries ?? 3);
  const batches: LedgerWorkerResult["batches"] = [];
  let spentUsd = 0;
  let unreportedUsd = 0;
  let rateLimitStreak = 0;
  let pausedUntil = 0;
  /** Batches that ended unreviewed for a reason a retry does not fix (ceiling, timeout, a final failure): left pending for --resume. */
  const finished = new Set<number>();
  const stop = (stoppedBy: LedgerWorkerStop): LedgerWorkerResult => ({ batches, spentUsd, unreportedUsd, stoppedBy });

  for (;;) {
    if (input.shouldStop?.()) return stop("interrupted");
    if (input.deadline !== undefined && now() > input.deadline) return stop("timed_out");
    if (pausedUntil > now()) {
      await sleep(pausedUntil - now());
      continue;
    }

    const claimed = await post(endpoint, "/claim", { gitHead, excludeBatches: [...finished] }, claimSchema);
    if (!claimed.claim) {
      // Leases held elsewhere end in a result or expire back to pending, so wait for them.
      if (claimed.reason === "all_leased" || claimed.reason === "budget_reserved") {
        await sleep(pollEveryMs);
        continue;
      }
      return stop(claimed.reason);
    }

    const claim = claimed.claim;
    const batch: Batch = { index: claim.batch, units: claim.units.map(inventoryUnitFromLedger) };
    const label = "batch " + (claim.batch + 1);
    log?.(label + ": claimed (lease " + claim.leaseId + ", share $" + claim.budgetShareUsd.toFixed(4) + ")");
    const lease = new AbortController();
    const renewTimer = setInterval(() => {
      post(endpoint, "/batches/" + claim.batch + "/lease", { leaseId: claim.leaseId }, renewSchema).catch((error: unknown) => {
        // A dropped connection is tried again on the next tick; a 404 or 409 means the lease is gone for good.
        if (transient(error) || lease.signal.aborted) return;
        log?.(label + ": lost its lease (" + (error instanceof Error ? error.message : String(error)) + "); stopping the batch");
        lease.abort(error);
      });
    }, renewEveryMs);
    renewTimer.unref?.();

    let outcome: RemoteBatchOutcome;
    try {
      outcome = await input.run(batch, claim.budgetShareUsd, lease.signal);
    } catch (error) {
      outcome = { reviewed: false, budgetExhausted: false, timedOut: false, failed: true, error: error instanceof Error ? error.message : String(error) };
    } finally {
      clearInterval(renewTimer);
    }

    // A thread that ran but reported no cost is assumed to have used its share (as runBatches does).
    const costUsd = outcome.costUsd ?? (outcome.threadId ? claim.budgetShareUsd : 0);
    const reportedUsd = Math.min(costUsd, claim.budgetShareUsd * COST_OVERRUN_FACTOR);
    spentUsd += costUsd;
    if (costUsd > reportedUsd) {
      unreportedUsd += costUsd - reportedUsd;
      log?.(label + ": spent $" + costUsd.toFixed(4) + ", more than the coordinator accepts for a $" + claim.budgetShareUsd.toFixed(4) + " share; $" + (costUsd - reportedUsd).toFixed(4) + " is not on the scan's books");
    }

    // Transient failures go back to pending and the coordinator counts the attempt; anything else is final now.
    const retryable = isRetryable(outcome);
    const permanent = !outcome.reviewed && outcome.failed && !outcome.budgetExhausted && !outcome.timedOut && !outcome.batchTimedOut && !outcome.interrupted && !retryable;
    if (!outcome.reviewed && !retryable) finished.add(claim.batch);
    const rateLimited = !outcome.reviewed && outcome.failure?.cause === "provider_rate_limit";
    rateLimitStreak = rateLimited ? rateLimitStreak + 1 : outcome.reviewed ? 0 : rateLimitStreak;
    if (rateLimited) {
      const delay = Math.max(retryDelayMs(rateLimitStreak, input.random), retryAfterMs(outcome.error ?? outcome.failure?.message) ?? 0);
      pausedUntil = Math.max(pausedUntil, now() + delay);
    }

    const cause = failureCauseForCoordinator(outcome);
    const body = {
      leaseId: claim.leaseId,
      reviewed: outcome.reviewed,
      costUsd: reportedUsd,
      unitIds: claim.units.map(unit => unit.unitId),
      ...(outcome.threadId !== undefined ? { threadId: outcome.threadId } : {}),
      ...(outcome.notOpenedUnitIds !== undefined ? { notOpenedUnitIds: outcome.notOpenedUnitIds } : {}),
      ...(cause !== undefined ? { failureCause: cause } : {}),
      ...(permanent ? { permanent: true } : {}),
      findings: outcome.findings ?? findingsForCoordinator(outcome),
    };
    let result: "complete" | "late" | "refused" = "refused";
    for (let attempt = 1; ; attempt++) {
      try {
        result = (await post(endpoint, "/batches/" + claim.batch + "/result", body, resultSchema)).accepted;
        break;
      } catch (error) {
        // A 409 after a lost response is the coordinator saying the first upload landed.
        if (attempt > 1 && error instanceof LedgerRequestError && error.status === 409) { result = "complete"; break; }
        if (transient(error) && attempt < resultTries) {
          await sleep(retryDelayMs(attempt, input.random));
          continue;
        }
        if (transient(error)) throw error;
        log?.(label + ": the coordinator refused the result: " + (error instanceof Error ? error.message : String(error)));
        break;
      }
    }
    batches.push({ batch: claim.batch, outcome, result });
    if (outcome.interrupted) return stop("interrupted");
  }
}
