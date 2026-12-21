// Bridge to the key-gated enterprise package for high availability (see scripts/check-enterprise-boundary.mjs).
import { randomUUID } from "node:crypto";
import {
  HaConfigError,
  HaRuntime,
  JobWorker,
  PostgresAuditLogStore,
  PostgresAuthStateStore,
  PostgresCollaborationRoomStore,
  PostgresCounterStore,
  PostgresCursorStore,
  PostgresEngagementDocumentStore,
  PostgresFindingsAccessKeyStore,
  PostgresFindingsRecordStore,
  PostgresJobQueue,
  PostgresScimStore,
  PostgresSessionStore,
  PostgresSharedSql,
  PostgresTeamUserStore,
  PostgresWebhookSecretBackend,
  POSTGRES_NOW_MS_SQL,
  SHARED_STORE_LOCK_KEYS,
  createHaPool,
  featureMode,
  parseHaDatabaseConfig,
  requireFeature,
  runMigrations,
  setHaSchema,
} from "@0/enterprise";
import {
  AUDIT_CHAIN_KIT,
  FINDINGS_RECORD_KIT,
  FsBlobStore,
  SharedSecurityWorkflowStore,
  SharedThreadStore,
  SharedWorkerStore,
  SharedSentinelStore,
  SharedWebhookDeliveryStore,
  SharedWorkflowTriggerStore,
  type AuditLogStore,
  type ChangeFeed,
  type AuthStateStore,
  type BlobStore,
  type CollaborationRoomStore,
  type CounterStore,
  type EngagementDocumentStore,
  type FindingsAccessKeyStore,
  type FindingsRecordStore,
  type ReplicaLiveness,
  type ScimStore,
  type SentinelDataStore,
  type SessionStore,
  type SharedSqlDatabase,
  type TeamUserStore,
  type WebhookDeliveryStore,
  type WorkflowDefinitionStore,
  type WorkflowTriggerDataStore,
  type WebhookSecretBackend,
} from "@0/engine/storage";
import type { HaRuntimeOptions, Job, JobHandler, JobQueue, JobWorkerOptions, StopResult } from "@0/enterprise";

import { isAbsolute } from "node:path";

export { HaConfigError };

/** Names a directory on a volume every replica mounts, for shared files too large for a database row. Environment only. */
export const HA_BLOB_DIR_ENV = "ZERO_HA_BLOB_DIR";

/** The shared blob store the environment names, or undefined. A relative path is refused. */
export function haBlobStore(env: NodeJS.ProcessEnv): BlobStore | undefined {
  const dir = env[HA_BLOB_DIR_ENV]?.trim();
  if (!dir) return undefined;
  if (!isAbsolute(dir)) throw new HaConfigError(`${HA_BLOB_DIR_ENV} must be an absolute path.`);
  return new FsBlobStore(dir);
}
export type { Job, JobHandler, JobQueue, StopResult };

/** Whether the environment names a shared database (this host runs a server replica). Reads nothing else. */
export function haDatabaseNamed(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseHaDatabaseConfig(env) !== null;
}

/** Drop the throwaway schema a test made. The product never calls this. */
export async function dropTestSchema(env: NodeJS.ProcessEnv, schema: string): Promise<void> {
  const config = parseHaDatabaseConfig(env);
  if (config) await setHaSchema(config, schema, "drop");
}

interface OpenedPool { pool: ReturnType<typeof createHaPool>; label: string; migrated: number[] }

/** Check the license, open the pool and migrate. Returns null when no shared database is named. */
async function openPool(env: NodeJS.ProcessEnv, options: { schema?: string }): Promise<OpenedPool | null> {
  const config = parseHaDatabaseConfig(env);
  if (!config) return null;
  if (featureMode("ha", env) !== "full") throw new Error(requireFeature("ha", env) ?? "High availability needs an enterprise license.");
  if (options.schema) await setHaSchema(config, options.schema, "create");
  const pool = createHaPool(config, options.schema ? { schema: options.schema } : {});
  try {
    return { pool, label: config.label, migrated: await runMigrations(pool) };
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
}

export interface HaSessionStoreHandle {
  store: SessionStore;
  /** Access-token gate sessions. Separate from team sessions so the two capacity limits stay apart. */
  accessStore: SessionStore;
  /** OIDC and SAML in-flight state, SAML tickets and the SAML replay cache. */
  state: AuthStateStore;
  /** Login counters and SCIM failed-token counters. */
  counters: CounterStore;
  /** Team accounts shared across replicas. */
  teamUsers: TeamUserStore;
  /** SCIM tokens and groups shared across replicas. */
  scim: ScimStore;
  /** Audit log with a single-writer hash chain. */
  audit: AuditLogStore;
  /** Findings API keys for one workspace. */
  findingsAccess(workspaceId: string): FindingsAccessKeyStore;
  /** Collaboration rooms for one workspace. */
  collaboration(workspaceId: string): CollaborationRoomStore;
  /** Shared reports ("engagements") for one canonical workspace. */
  engagements(workspace: string): EngagementDocumentStore;
  /** Webhook secrets (GitHub and signed triggers). */
  webhookSecrets: WebhookSecretBackend;
  /** Sentinels, their files, triggers, activations and turns. */
  sentinels: SentinelDataStore;
  /** Workflow definitions, versions and run history. */
  workflows: WorkflowDefinitionStore;
  /** Workflow schedules. */
  workflowTriggers: WorkflowTriggerDataStore;
  /** Webhook delivery ids each replica claims once, so a delivery starts work on one replica only. */
  webhookDeliveries: WebhookDeliveryStore;
  /** Named places in the shared database (where the audit sink and the SIEM push stopped), for the leader that sends. */
  cursors: { load(name: string): Promise<number | null>; save(name: string, value: number): Promise<void> };
  /** Thread leases and transcripts, so a Thread resumes on another replica when its owner stops. */
  threads: SharedThreadStore;
  /** Every replica's workers and heartbeats, for the queue panel. */
  workers: SharedWorkerStore;
  /** Where the sessions live, safe to print: host and database. */
  label: string;
  /** Migration versions this call applied. */
  migrated: number[];
}

/**
 * Open the session store in the shared database the environment names. Returns null when none is named, so the
 * caller keeps its single-node store. Throws when one is named and the license does not allow it, or when
 * the setting is refused. Nothing is read from a repository, a project file or the database.
 */
export async function openHaSessionStore(env: NodeJS.ProcessEnv = process.env, options: { schema?: string; /** This replica's lease id (the runtime's instance id), stamped on the runs and turns it starts. */ replicaId?: string } = {}): Promise<HaSessionStoreHandle | null> {
  const opened = await openPool(env, options.schema ? { schema: options.schema } : {});
  if (!opened) return null;
  // Postgres stores have the same shape as the open-engine interfaces. These assignments are the compile-time proof.
  const store: SessionStore = new PostgresSessionStore(opened.pool, { ownsPool: true });
  const accessStore: SessionStore = new PostgresSessionStore(opened.pool, { table: "zero_ha_access_sessions" });
  const state: AuthStateStore = new PostgresAuthStateStore(opened.pool);
  const counters: CounterStore = new PostgresCounterStore(opened.pool);
  const teamUsers: TeamUserStore = new PostgresTeamUserStore(opened.pool);
  const scim: ScimStore = new PostgresScimStore(opened.pool);
  const audit: AuditLogStore = new PostgresAuditLogStore(opened.pool, AUDIT_CHAIN_KIT);
  const findingsAccess = (workspaceId: string): FindingsAccessKeyStore => new PostgresFindingsAccessKeyStore(opened.pool, workspaceId);
  const collaboration = (workspaceId: string): CollaborationRoomStore => new PostgresCollaborationRoomStore(opened.pool, workspaceId);
  const engagements = (workspace: string): EngagementDocumentStore => new PostgresEngagementDocumentStore(opened.pool, workspace);
  const webhookSecrets: WebhookSecretBackend = new PostgresWebhookSecretBackend(opened.pool);
  // The engine's shared stores hold the logic; the enterprise side runs their SQL on the pool, one write lock per store.
  const sql = (lockKey: number): SharedSqlDatabase => new PostgresSharedSql(opened.pool, { lockKey });
  const owner = options.replicaId ? { ownerReplica: options.replicaId } : {};
  const sentinels: SentinelDataStore = new SharedSentinelStore(sql(SHARED_STORE_LOCK_KEYS.sentinels), owner);
  const workflows: WorkflowDefinitionStore = new SharedSecurityWorkflowStore(sql(SHARED_STORE_LOCK_KEYS.workflows), owner);
  const workflowTriggers: WorkflowTriggerDataStore = new SharedWorkflowTriggerStore(sql(SHARED_STORE_LOCK_KEYS.workflowTriggers));
  const webhookDeliveries: WebhookDeliveryStore = new SharedWebhookDeliveryStore(sql(SHARED_STORE_LOCK_KEYS.sentinels));
  let blobs: BlobStore | undefined;
  try { blobs = haBlobStore(env); } catch (error) { await opened.pool.end().catch(() => undefined); throw error; }
  const threads = new SharedThreadStore(sql(SHARED_STORE_LOCK_KEYS.threads), { nowSql: POSTGRES_NOW_MS_SQL, ...(blobs ? { blobs } : {}) });
  return {
    store, accessStore, state, counters, teamUsers, scim, audit, findingsAccess, collaboration, engagements, webhookSecrets,
    sentinels, workflows, workflowTriggers, webhookDeliveries, cursors: new PostgresCursorStore(opened.pool), threads,
    workers: new SharedWorkerStore(sql(SHARED_STORE_LOCK_KEYS.workers), { nowSql: POSTGRES_NOW_MS_SQL }),
    label: opened.label, migrated: opened.migrated,
  };
}

export interface HaJobsHandle {
  queue: JobQueue;
  /** A worker on this queue. The caller starts it and stops it on shutdown. */
  createWorker(options: Omit<JobWorkerOptions, "queue">): JobWorker;
  label: string;
  migrated: number[];
  close(): Promise<void>;
}

/** Open the durable job queue in the shared database the environment names, or null when none is named. */
export async function openHaJobs(env: NodeJS.ProcessEnv = process.env, options: { schema?: string } = {}): Promise<HaJobsHandle | null> {
  const opened = await openPool(env, options);
  if (!opened) return null;
  const queue = new PostgresJobQueue(opened.pool);
  return {
    queue,
    createWorker: workerOptions => new JobWorker({ ...workerOptions, queue }),
    label: opened.label,
    migrated: opened.migrated,
    close: () => opened.pool.end(),
  };
}

export type HaRuntimeHandle = HaRuntime;

/** A new replica id for this process. The runtime renews a lease under it and the shared stores stamp it on new work. */
export function newReplicaId(): string { return `replica-${randomUUID()}`; }

/** The runtime's LISTEN and NOTIFY channel as the open engine's change feed. The assignment is the compile-time proof. */
export function changeFeed(runtime: HaRuntime): ChangeFeed { const feed: ChangeFeed = runtime.changes; return feed; }

/** The runtime's lease as the open engine's liveness check, for the Sentinel runner. */
export function replicaLiveness(runtime: HaRuntime): ReplicaLiveness {
  return { replicaId: runtime.replicaId, lapsedReplicas: ids => runtime.lapsedReplicas(ids) };
}

/**
 * Open what a server replica runs against the shared database: the job queue and the scheduler election.
 * Returns null when no shared database is named. The caller calls `start()` and later `close()`.
 */
export async function openHaRuntime(env: NodeJS.ProcessEnv = process.env, options: { schema?: string } & Pick<HaRuntimeOptions, "instanceId" | "leaderIntervalMs" | "healthIntervalMs" | "schedulerKey" | "leaseTtlMs" | "leaseIntervalMs" | "changeChannel" | "onLeaderChange" | "onError"> = {}): Promise<HaRuntimeHandle | null> {
  const { schema, ...runtimeOptions } = options;
  const opened = await openPool(env, schema ? { schema } : {});
  if (!opened) return null;
  return new HaRuntime(opened.pool, { label: opened.label, migrated: opened.migrated, ...runtimeOptions });
}

export interface HaFindingsRecordHandle {
  /** The shared findings record: scans, findings, verdicts and triage history of every replica. */
  store: FindingsRecordStore;
  label: string;
  migrated: number[];
  close(): Promise<void>;
}

/** Open the shared findings record in the shared database the environment names, or null when none is named. */
export async function openHaFindingsRecord(env: NodeJS.ProcessEnv = process.env, options: { schema?: string } = {}): Promise<HaFindingsRecordHandle | null> {
  const opened = await openPool(env, options);
  if (!opened) return null;
  // The assignment is the compile-time proof that the Postgres store matches the open-engine interface.
  const store: FindingsRecordStore = new PostgresFindingsRecordStore(opened.pool, FINDINGS_RECORD_KIT);
  return { store, label: opened.label, migrated: opened.migrated, close: () => opened.pool.end() };
}
