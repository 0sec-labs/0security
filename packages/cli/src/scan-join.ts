/**
 * `0security scan <folder> --join <coordinator-url> --scan-id <id>`: a worker in another process or on another machine
 * that takes batches from a coordinator (`scan --serve-ledger`, or the console that serves its ledger) over the
 * authenticated claim / lease / result routes in `web/scan-ledger-routes.ts`.
 *
 * The worker never opens the coordinator's database. It claims a batch, runs it with the same batch runner the
 * in-process workers use, renews the lease while it runs, and posts the outcome, cost and findings (full records, which the
 * coordinator stores in its own findings database for the report; see `scan-remote-findings.ts`). The coordinator
 * owns the budget (each claim carries a share of what is left), the retry cap and lease expiry: a worker that dies
 * stops renewing, its lease lapses and the batch goes back to pending for another worker. A worker whose `git HEAD`
 * differs from the scan's is refused at the first claim.
 */
import type { Batch, InventoryUnit } from "@0/engine";
import type { ClaimRefusal, LedgerUnit } from "@0/engine/storage";
import { UsageError } from "./commands/output.js";
import { isRetryable, retryAfterMs, retryDelayMs, type BatchOutcome } from "./scan-batches.js";
import { encodeRemoteFindings, type RemoteFinding } from "./scan-remote-findings.js";
import { failureCauseForCoordinator, inventoryUnitFromLedger } from "./scan-serve-ledger.js";

/** The coordinator refuses a cost above this many times the share (its default); the worker never reports more. */
const COST_OVERRUN_FACTOR = 2;
const MAX_UNITS_PER_CLAIM = 10_000;

export class LedgerHttpError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

/** The coordinator refused this worker because it is on another commit. Not retried. */
export class HeadMismatchError extends UsageError {}

export type RemoteClaim = { batch: number; leaseId: string; expiresAtMs: number; budgetShareUsd: number; units: LedgerUnit[]; totalBatches?: number };

export type RemoteResult = {
  leaseId: string;
  reviewed: boolean;
  costUsd: number;
  threadId?: string;
  /** The lease's units, so the coordinator can check the result is for the batch it handed out. */
  unitIds?: readonly string[];
  notOpenedUnitIds?: readonly string[];
  failureCause?: string;
  permanent?: boolean;
  /** Provider Retry-After (ms) after a rate limit: the coordinator pauses every claim for at least this long. */
  retryAfterMs?: number;
  /** The batch thread's findings as records: the coordinator cannot read this machine's database. */
  findings: RemoteFinding[];
};

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; redirect: "manual"; signal?: AbortSignal }) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

export interface LedgerClientOptions {
  /** Coordinator console URL, for example http://127.0.0.1:4000 or https://scan.example.internal. */
  url: string;
  /** The coordinator's engine token (server and team mode) or its console's control token, sent as a bearer. */
  token: string;
  scanId: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  allowInsecureHttp?: boolean;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Check the coordinator URL: http(s), no credentials, query or fragment, and plain HTTP only to this machine unless allowed. */
export function coordinatorUrl(raw: string, allowInsecureHttp = false): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new UsageError("--join must be the coordinator's URL, for example http://127.0.0.1:4000."); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UsageError("--join must start with https:// (or http:// on this machine).");
  if (url.username || url.password) throw new UsageError("Put no credentials in the --join URL; set ZERO_LEDGER_TOKEN.");
  if (url.search || url.hash) throw new UsageError("The --join URL must not have a query or fragment.");
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname) && !allowInsecureHttp) throw new UsageError("Refusing to send the ledger token over plain HTTP to another machine. Use https://, or pass --allow-insecure-http on a network you trust.");
  return url;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** A unit path from the coordinator must stay inside the worker's folder. */
const safePath = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096
  && !value.startsWith("/") && !/^[A-Za-z]:/.test(value) && !value.split(/[\\/]/).includes("..") && !/[\u0000-\u001f]/.test(value);

/** Read the units of a claim. The coordinator is trusted with the token, but its answer is still checked before any path is used. */
export function parseClaimUnits(raw: unknown, batch: number): LedgerUnit[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_UNITS_PER_CLAIM) throw new LedgerHttpError("The coordinator sent a claim without valid units.");
  return raw.map(item => {
    if (!isRecord(item) || typeof item.unitId !== "string" || !item.unitId || typeof item.kind !== "string" || !safePath(item.path)) throw new LedgerHttpError("The coordinator sent a unit with a missing id or a path outside the folder.");
    const files = item.files;
    if (files !== undefined && (!Array.isArray(files) || files.length > 1000 || !files.every(safePath))) throw new LedgerHttpError("The coordinator sent a unit with a file outside the folder.");
    return {
      unitId: item.unitId, kind: item.kind, path: item.path as string, batch, status: "claimed", updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : "",
      ...(typeof item.startLine === "number" && Number.isSafeInteger(item.startLine) && item.startLine > 0 ? { startLine: item.startLine } : {}),
      ...(typeof item.name === "string" ? { name: item.name.slice(0, 300) } : {}),
      ...(files !== undefined ? { files: files as string[] } : {}),
    } as LedgerUnit;
  });
}

export class LedgerHttpClient {
  readonly #base: string;
  readonly #token: string;
  readonly #scan: string;
  readonly #fetch: FetchLike;
  readonly #timeout: number;

  constructor(options: LedgerClientOptions) {
    if (!options.token.trim() || /[\r\n]/.test(options.token)) throw new UsageError("Set ZERO_LEDGER_TOKEN to the coordinator's engine token (its console's control token for a console on this machine).");
    if (!/^[A-Za-z0-9._:-]{1,200}$/.test(options.scanId)) throw new UsageError("--scan-id is not a scan id.");
    this.#base = coordinatorUrl(options.url, options.allowInsecureHttp).toString().replace(/\/+$/, "");
    this.#token = options.token;
    this.#scan = encodeURIComponent(options.scanId);
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#timeout = options.timeoutMs ?? 30_000;
  }

  async #post(path: string, body: unknown): Promise<Record<string, unknown>> {
    const url = `${this.#base}/api/scans/${this.#scan}${path}`;
    let response;
    try {
      response = await this.#fetch(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(this.#timeout), headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${this.#token}` }, body: JSON.stringify(body) });
    } catch (error) {
      throw new LedgerHttpError(`Could not reach the coordinator (${(error instanceof Error ? error.message : String(error)).split(this.#token).join("***")}).`);
    }
    const text = await response.text().catch(() => "");
    let parsed: unknown = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
    const message = (isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : text).replace(/\s+/g, " ").slice(0, 300).split(this.#token).join("***");
    if (response.status === 403) throw new LedgerHttpError("The coordinator refused the token (403). Set ZERO_LEDGER_TOKEN to its engine token (the value of its --engine-token-env variable) or, for a local console, its control token.", 403);
    if (response.status === 409 && /git HEAD/i.test(message)) throw new HeadMismatchError(`The coordinator refused this worker: ${message} Check out the scan's commit and join again.`);
    if (!response.ok) throw new LedgerHttpError(`The coordinator answered ${response.status}${message ? `: ${message}` : ""}`, response.status);
    if (!isRecord(parsed)) throw new LedgerHttpError("The coordinator sent an answer that is not JSON.");
    return parsed;
  }

  async claim(input: { gitHead: string; excludeBatches?: readonly number[] }): Promise<{ claim: RemoteClaim | null; reason?: ClaimRefusal; retryAfterMs?: number }> {
    const body = await this.#post("/claim", { gitHead: input.gitHead, ...(input.excludeBatches?.length ? { excludeBatches: [...input.excludeBatches] } : {}) });
    const raw = body.claim;
    const retryAfterMs = typeof body.retryAfterMs === "number" && Number.isFinite(body.retryAfterMs) && body.retryAfterMs >= 0 ? body.retryAfterMs : undefined;
    if (raw === null || raw === undefined) {
      return {
        claim: null,
        ...(typeof body.reason === "string" ? { reason: body.reason as ClaimRefusal } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    if (!isRecord(raw) || typeof raw.batch !== "number" || !Number.isSafeInteger(raw.batch) || raw.batch < 0 || typeof raw.leaseId !== "string" || !raw.leaseId
      || typeof raw.budgetShareUsd !== "number" || !Number.isFinite(raw.budgetShareUsd) || raw.budgetShareUsd < 0) throw new LedgerHttpError("The coordinator sent a claim this worker cannot read.");
    return { claim: { batch: raw.batch, leaseId: raw.leaseId, expiresAtMs: typeof raw.expiresAtMs === "number" ? raw.expiresAtMs : 0, budgetShareUsd: raw.budgetShareUsd, units: parseClaimUnits(raw.units, raw.batch), ...(typeof raw.totalBatches === "number" && Number.isSafeInteger(raw.totalBatches) && raw.totalBatches > raw.batch ? { totalBatches: raw.totalBatches } : {}) } };
  }

  async renew(batch: number, leaseId: string): Promise<void> {
    await this.#post(`/batches/${batch}/lease`, { leaseId });
  }

  async result(batch: number, result: RemoteResult): Promise<{ accepted: string; unitsMarkedReviewed: boolean }> {
    const body = await this.#post(`/batches/${batch}/result`, result);
    return { accepted: typeof body.accepted === "string" ? body.accepted : "unknown", unitsMarkedReviewed: body.unitsMarkedReviewed === true };
  }
}

export type JoinLedgerInput = {
  client: Pick<LedgerHttpClient, "claim" | "renew" | "result">;
  gitHead: string;
  /** `totalBatches` is the scan's batch count when the coordinator says it. */
  run: (batch: Batch, budgetUsd: number, totalBatches?: number) => Promise<BatchOutcome>;
  log?: (text: string) => void;
  shouldStop?: () => boolean;
  deadline?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Lease renewal while a batch runs (default 60 s, as the design says). */
  renewEveryMs?: number;
  /** Wait between claims while other workers hold every pending batch (default 2 s). */
  pollMs?: number;
  /** Coordinator errors in a row (network, 5xx) before the worker gives up (default 5). */
  maxCoordinatorErrors?: number;
};

export type JoinedBatch = { batch: number; reviewed: boolean; costUsd: number; accepted: string; failure?: string };

export type JoinLedgerResult = {
  batches: JoinedBatch[];
  /** What this worker spent, as reported to the coordinator plus any excess it could not report. */
  spentUsd: number;
  interrupted: boolean;
  timedOut: boolean;
  /** The coordinator had no budget left to hand out. */
  budgetHit: boolean;
  stopReason?: ClaimRefusal;
};

function claimBatch(claim: RemoteClaim): Batch {
  return { index: claim.batch, units: claim.units.map(unit => inventoryUnitFromLedger(unit) as InventoryUnit) };
}

/**
 * Claim and run batches from a remote coordinator until it has nothing left for this worker. One batch at a time; run
 * several workers (processes or machines) for more. Throws HeadMismatchError at once when the coordinator refuses the commit.
 */
export async function joinLedger(input: JoinLedgerInput): Promise<JoinLedgerResult> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const renewEveryMs = input.renewEveryMs ?? 60_000;
  const pollMs = input.pollMs ?? 2_000;
  const maxErrors = input.maxCoordinatorErrors ?? 5;
  const batches: JoinedBatch[] = [];
  /** Batches this worker will not take again in this run: a failure that is not transient stays for --resume, as in-process. */
  const finished = new Set<number>();
  let spentUsd = 0;
  let errors = 0;
  let rateLimitStreak = 0;
  let pausedUntil = 0;
  const result = (extra: Partial<JoinLedgerResult> = {}): JoinLedgerResult => ({ batches, spentUsd, interrupted: false, timedOut: false, budgetHit: false, ...extra });

  const coordinator = async <T>(what: string, call: () => Promise<T>): Promise<T> => {
    for (;;) {
      try { const value = await call(); errors = 0; return value; }
      catch (error) {
        if (error instanceof HeadMismatchError || (error instanceof LedgerHttpError && error.status !== undefined && error.status < 500 && error.status !== 429)) throw error;
        if (++errors >= maxErrors) throw error;
        const wait = retryDelayMs(errors, input.random);
        input.log?.(`${what}: ${error instanceof Error ? error.message : String(error)}; trying again in ${Math.max(1, Math.round(wait / 1000))}s`);
        await sleep(wait);
      }
    }
  };

  for (;;) {
    if (input.shouldStop?.()) return result({ interrupted: true });
    if (input.deadline !== undefined && now() > input.deadline) return result({ timedOut: true });
    if (pausedUntil > now()) await sleep(pausedUntil - now());

    const { claim, reason, retryAfterMs: claimRetryAfterMs } = await coordinator("claim", () => input.client.claim({ gitHead: input.gitHead, excludeBatches: [...finished] }));
    if (!claim) {
      // Shared rate-limit pause or other workers holding leases/shares: wait; a lapsed lease puts a batch back.
      if (reason === "rate_limited") {
        const wait = claimRetryAfterMs !== undefined && claimRetryAfterMs > 0 ? claimRetryAfterMs : pollMs;
        input.log?.(`claim: coordinator paused for a provider rate limit; waiting ${Math.max(1, Math.round(wait / 1000))}s`);
        await sleep(wait);
        continue;
      }
      if (reason === "all_leased" || reason === "budget_reserved") { await sleep(pollMs); continue; }
      return result({ budgetHit: reason === "budget_exhausted", ...(reason ? { stopReason: reason } : {}) });
    }

    const batch = claimBatch(claim);
    const label = `batch ${claim.batch + 1}`;
    input.log?.(`${label}: claimed from the coordinator (lease ${claim.leaseId}, share $${claim.budgetShareUsd.toFixed(4)}, ${claim.units.length} unit${claim.units.length === 1 ? "" : "s"})`);
    let leaseLost = false;
    const renewTimer = setInterval(() => {
      input.client.renew(claim.batch, claim.leaseId).catch(error => {
        // A dropped connection is tried on the next tick. A 404 or 409 means the lease is gone (it lapsed and another
        // worker may hold the batch): stop renewing; the result still goes up and is booked late, never counted twice.
        const gone = error instanceof LedgerHttpError && (error.status === 404 || error.status === 409);
        if (gone && !leaseLost) { leaseLost = true; clearInterval(renewTimer); }
        input.log?.(`${label}: ${gone ? "lost its lease" : "lease renewal failed"}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, renewEveryMs);
    renewTimer.unref?.();
    let outcome: BatchOutcome;
    try {
      try { outcome = await input.run(batch, claim.budgetShareUsd, claim.totalBatches); }
      catch (error) { outcome = { reviewed: false, budgetExhausted: false, timedOut: false, failed: true, error: error instanceof Error ? error.message : String(error) }; }
    } finally { clearInterval(renewTimer); }

    // A thread that ran but reported no cost is assumed to have used its share, as in-process.
    const costUsd = outcome.costUsd ?? (outcome.threadId ? claim.budgetShareUsd : 0);
    spentUsd += costUsd;
    const reportedCost = Math.min(costUsd, claim.budgetShareUsd * COST_OVERRUN_FACTOR);
    if (costUsd > reportedCost) input.log?.(`${label}: spent $${costUsd.toFixed(4)}, above what the coordinator accepts for its share; $${reportedCost.toFixed(4)} was reported`);

    const rateLimited = !outcome.reviewed && outcome.failure?.cause === "provider_rate_limit";
    rateLimitStreak = rateLimited ? rateLimitStreak + 1 : outcome.reviewed ? 0 : rateLimitStreak;
    const asked = rateLimited ? retryAfterMs(outcome.error ?? outcome.failure?.message) : undefined;
    if (rateLimited) {
      pausedUntil = Math.max(pausedUntil, now() + Math.max(retryDelayMs(rateLimitStreak, input.random), asked ?? 0));
    }
    const retryable = isRetryable(outcome);
    const permanent = !outcome.reviewed && !outcome.interrupted && outcome.failed && !outcome.budgetExhausted && !outcome.timedOut && !outcome.batchTimedOut && !retryable;
    if (!outcome.reviewed && !retryable) finished.add(claim.batch);

    const cause = failureCauseForCoordinator(outcome);
    // Only a reviewed batch's findings count on the coordinator, as for a local batch.
    const findings = outcome.reviewed ? encodeRemoteFindings(outcome.evidence?.records, text => input.log?.(`${label}: ${text}`)) : [];
    let accepted = "unsent";
    let sends = 0;
    try {
      const answer = await coordinator(`${label} result`, () => input.client.result(claim.batch, {
        leaseId: claim.leaseId,
        unitIds: claim.units.map(unit => unit.unitId),
        reviewed: outcome.reviewed,
        costUsd: reportedCost,
        ...(outcome.threadId !== undefined ? { threadId: outcome.threadId } : {}),
        ...(outcome.notOpenedUnitIds !== undefined ? { notOpenedUnitIds: outcome.notOpenedUnitIds } : {}),
        ...(cause !== undefined ? { failureCause: cause } : {}),
        ...(permanent ? { permanent: true } : {}),
        // So the coordinator pauses every worker's claims, not only this process.
        ...(rateLimited && asked !== undefined ? { retryAfterMs: asked } : rateLimited ? { retryAfterMs: retryDelayMs(rateLimitStreak, input.random) } : {}),
        findings,
      }).finally(() => { sends++; }));
      accepted = answer.accepted;
    } catch (error) {
      if (error instanceof HeadMismatchError) throw error;
      // A 409 "already completed" on a resend means the first upload landed and only its answer was lost.
      if (sends > 1 && error instanceof LedgerHttpError && error.status === 409 && /already completed/i.test(error.message)) accepted = "complete";
      else input.log?.(`${label}: the coordinator did not take the result: ${error instanceof Error ? error.message : String(error)}`);
    }
    batches.push({ batch: claim.batch, reviewed: outcome.reviewed, costUsd, accepted, ...(cause ? { failure: cause } : {}) });
    input.log?.(`${label}: ${outcome.reviewed ? "reviewed" : `not reviewed (${cause ?? "failed"})`}, $${costUsd.toFixed(4)}${accepted === "late" ? "; the lease had lapsed, so the coordinator kept its findings only if it reviewed units no other worker had" : ""}`);
    if (outcome.interrupted) return result({ interrupted: true });
  }
}

/** One line for the end of a worker run. */
export function joinSummary(result: JoinLedgerResult): string {
  const reviewed = result.batches.filter(item => item.reviewed).length;
  const stop = result.interrupted ? "interrupted" : result.timedOut ? "stopped at the time limit" : result.budgetHit ? "the coordinator's budget is used up" : result.stopReason === "no_pending" ? "nothing left to claim" : "stopped";
  return `worker: ${reviewed} of ${result.batches.length} claimed batch${result.batches.length === 1 ? "" : "es"} reviewed, $${result.spentUsd.toFixed(4)} spent; ${stop}. The coordinator's ledger holds the coverage and the findings.`;
}
