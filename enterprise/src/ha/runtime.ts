// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// What one server replica runs against the shared database: the job queue, a worker factory, the election for the
// scheduler role and this replica's lease. The server asks this object whether it leads and shuts it down once.
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PostgresJobQueue, type JobQueue } from "./job-queue.js";
import { JobWorker, type JobWorkerOptions } from "./job-worker.js";
import { LEADER_KEYS, LeaderElector } from "./leader.js";
import { PostgresChangeFeed } from "./change-feed.js";
import { PostgresReplicaLeaseStore } from "./replica-lease.js";

const PROBE_TIMEOUT_MS = 2_000;
/** Leases that ran out this long ago are removed by the leader. Work naming a removed lease still counts as lapsed. */
const LEASE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export interface DrainResult {
  /** Jobs that finished while the replica drained. */
  finished: number;
  /** Jobs still running at the deadline, returned to the queue for another replica. */
  released: number;
}

export interface HaRuntimeOptions {
  /** Where the database is, safe to print. */
  label: string;
  migrated: number[];
  /** Names this replica in job owners. Defaults to a random id. */
  instanceId?: string;
  leaderIntervalMs?: number;
  /** How often to check that the database answers. */
  healthIntervalMs?: number;
  /** Tests use their own lock key so they do not contend with a running server. */
  schedulerKey?: number;
  /** How long this replica's lease lasts without renewal. Default 30 seconds. */
  leaseTtlMs?: number;
  /** How often the lease is renewed. Default a third of its length. */
  leaseIntervalMs?: number;
  /** The LISTEN and NOTIFY channel for change notices. Tests use their own, because channels span the whole database. */
  changeChannel?: string;
  onLeaderChange?: (leader: boolean) => void;
  onError?: (error: unknown) => void;
}

export class HaRuntime {
  readonly label: string;
  readonly migrated: number[];
  readonly instanceId: string;
  readonly queue: JobQueue;
  /** Change notices to and from the other replicas (LISTEN and NOTIFY). */
  readonly changes: PostgresChangeFeed;
  readonly #pool: Pool;
  readonly #scheduler: LeaderElector;
  readonly #workers = new Set<JobWorker>();
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #healthIntervalMs: number;
  readonly #leases: PostgresReplicaLeaseStore;
  readonly #leaseTtlMs: number;
  readonly #leaseIntervalMs: number;
  #leaseTimer: ReturnType<typeof setInterval> | undefined;
  #renewing: Promise<void> | undefined;
  #renewals = 0;
  #health = { ok: true, at: Date.now() };
  #healthTimer: ReturnType<typeof setInterval> | undefined;
  #probing = false;
  #closed = false;
  #draining: Promise<DrainResult> | undefined;

  constructor(pool: Pool, options: HaRuntimeOptions) {
    this.#pool = pool;
    this.label = options.label;
    this.migrated = options.migrated;
    this.instanceId = options.instanceId ?? `replica-${randomUUID()}`;
    this.queue = new PostgresJobQueue(pool);
    this.#onError = options.onError;
    this.#healthIntervalMs = options.healthIntervalMs ?? 2_000;
    if (this.#healthIntervalMs < 20) throw new Error("The health interval must be at least 20 milliseconds.");
    this.#leases = new PostgresReplicaLeaseStore(pool);
    this.changes = new PostgresChangeFeed(pool, { replicaId: this.instanceId, ...(options.changeChannel ? { channel: options.changeChannel } : {}), ...(options.onError ? { onError: options.onError } : {}) });
    this.#leaseTtlMs = options.leaseTtlMs ?? 30_000;
    this.#leaseIntervalMs = options.leaseIntervalMs ?? Math.floor(this.#leaseTtlMs / 3);
    if (this.#leaseIntervalMs < 10 || this.#leaseIntervalMs >= this.#leaseTtlMs) throw new Error("The lease must be renewed more often than it lasts, and at most every 10 milliseconds.");
    this.#scheduler = new LeaderElector({
      pool,
      key: options.schedulerKey ?? LEADER_KEYS.scheduler,
      ...(options.leaderIntervalMs ? { intervalMs: options.leaderIntervalMs } : {}),
      ...(options.onLeaderChange ? { onChange: options.onLeaderChange } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
    });
  }

  /** Take this replica's lease, then begin the health checks and the election. Resolves after the first round. Throws when the lease cannot be taken. */
  async start(): Promise<void> {
    if (this.#healthTimer || this.#closed) return;
    await this.#leases.renew(this.instanceId, this.#leaseTtlMs);
    this.#leaseTimer = setInterval(() => void this.renewLease(), this.#leaseIntervalMs);
    this.#leaseTimer.unref();
    this.#healthTimer = setInterval(() => void this.#probe(), this.#healthIntervalMs);
    this.#healthTimer.unref();
    await this.#probe();
    await this.#scheduler.start();
    await this.changes.start();
  }

  /** This replica's lease id. Work it starts in the shared stores names it. */
  get replicaId(): string { return this.instanceId; }

  /** Renew the lease now. A failure is reported, not thrown: the timer tries again before the lease runs out. */
  renewLease(): Promise<void> {
    this.#renewing ??= (async () => {
      try {
        const { lapsed } = await this.#leases.renew(this.instanceId, this.#leaseTtlMs);
        if (lapsed) this.#onError?.(new Error("This replica's lease lapsed before it was renewed; another replica may have closed out its runs."));
        // The leader removes long-lapsed leases now and then.
        if (++this.#renewals % 30 === 0 && this.isLeader()) await this.#leases.prune(LEASE_KEEP_MS);
      } catch (error) { this.#onError?.(error); }
    })().finally(() => { this.#renewing = undefined; });
    return this.#renewing;
  }

  /** Of these replica ids, the ones whose lease lapsed, with when (ISO); null for an id with no lease. */
  lapsedReplicas(replicaIds: readonly string[]): Promise<Map<string, string | null>> { return this.#leases.lapsed(replicaIds); }

  /** Stop renewing without ending the lease, as a replica that hangs or dies would. Tests only. */
  stopRenewingForTest(): void { if (this.#leaseTimer) clearInterval(this.#leaseTimer); this.#leaseTimer = undefined; }

  async #endLease(): Promise<void> {
    if (this.#leaseTimer) clearInterval(this.#leaseTimer);
    this.#leaseTimer = undefined;
    // Other replicas close out this replica's unfinished work at once instead of after the lease runs out. A database
    // that does not answer must not hold up the shutdown: the lease then simply runs out.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      (async () => { await this.#renewing; await this.#leases.release(this.instanceId); })().catch(error => this.#onError?.(error)),
      new Promise<void>(resolve => { timer = setTimeout(resolve, PROBE_TIMEOUT_MS); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
  }

  /**
   * Whether the database answered the last check, and the check is recent. It answers from memory, so a
   * readiness probe returns at once even when the database hangs. A check that stops completing counts as a failure.
   */
  healthy(): boolean {
    return !this.#closed && !this.#draining && this.#health.ok && Date.now() - this.#health.at <= this.#healthIntervalMs * 3 + PROBE_TIMEOUT_MS;
  }

  async #probe(): Promise<void> {
    if (this.#probing || this.#closed) return;
    this.#probing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Reading the migration table proves the connection, the credentials and the schema.
      await Promise.race([
        this.#pool.query("SELECT MAX(version) AS v FROM zero_schema_migrations"),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The shared database did not answer in time.")), PROBE_TIMEOUT_MS); }),
      ]);
      this.#health = { ok: true, at: Date.now() };
    } catch (error) {
      if (this.#health.ok) this.#onError?.(error);
      this.#health = { ok: false, at: Date.now() };
    } finally { clearTimeout(timer); this.#probing = false; }
  }

  /** True while this replica holds the scheduler lock. Gate work that must run on one replica at a time. */
  isLeader(): boolean { return this.#scheduler.isLeader(); }

  createWorker(options: Omit<JobWorkerOptions, "queue" | "owner"> & { owner?: string }): JobWorker {
    const worker = new JobWorker({ onError: this.#onError, ...options, owner: options.owner ?? this.instanceId, queue: this.queue });
    this.#workers.add(worker);
    return worker;
  }

  /**
   * Leave the cluster without dropping work. Resign leadership first, so another replica takes the scheduler
   * role while this one finishes. Then stop claiming jobs, wait up to `graceMs` for the running ones, and
   * return the rest to the queue without using an attempt. After this, `healthy()` is false. Calling it again
   * returns the first result.
   */
  drain(options: { graceMs: number }): Promise<DrainResult> {
    this.#draining ??= (async () => {
      await this.#scheduler.stop();
      const results = await Promise.all([...this.#workers].map(worker => worker.stop(options.graceMs)));
      return { finished: results.reduce((n, r) => n + r.finished, 0), released: results.reduce((n, r) => n + r.released, 0) };
    })();
    return this.#draining;
  }

  /** Resign leadership, stop the workers, end the lease, then close the pool. Safe to call twice. */
  async close(options: { graceMs?: number } = {}): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#healthTimer) clearInterval(this.#healthTimer);
    await this.#scheduler.stop();
    await Promise.all([...this.#workers].map(worker => worker.stop(options.graceMs ?? 0)));
    this.#workers.clear();
    await this.changes.close();
    await this.#endLease();
    await this.#pool.end().catch(() => undefined);
  }
}
