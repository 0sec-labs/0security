// Licensed under MIT OR Apache-2.0 (see LICENSING.md). Open stub: the enterprise edition replaces this file with the real implementation.
import { editionRequired } from "../edition.js";
import type { HaPool } from "./postgres.js";

export { createHaPool, setHaSchema } from "./postgres.js";
export type { ConnectOptions, HaPool } from "./postgres.js";

export const HA_DATABASE_URL_ENV = "ZERO_HA_DATABASE_URL";
export const HA_DATABASE_URL_FILE_ENV = "ZERO_HA_DATABASE_URL_FILE";

export class HaConfigError extends Error {
  override readonly name = "HaConfigError";
}
export interface HaDatabaseConfig {
  connectionString: string;
  label: string;
  source: "env" | "file";
}
export interface Job {
  id: string;
  kind: string;
  payload: unknown;
  attempts: number;
  maxAttempts: number;
}
export interface EnqueueOptions {
  kind: string;
  payload?: unknown;
  dedupeKey?: string;
  delayMs?: number;
  maxAttempts?: number;
}
export type FailOutcome = "retry" | "dead" | "lost";
export interface QueueStats {
  queued: number;
  running: number;
  done: number;
  dead: number;
}
export interface JobQueue {
  enqueue(options: EnqueueOptions): Promise<{ id: string; created: boolean }>;
  claim(owner: string, options: { kinds?: readonly string[]; leaseMs: number }): Promise<Job | null>;
  renew(id: string, owner: string, leaseMs: number): Promise<boolean>;
  complete(id: string, owner: string): Promise<boolean>;
  fail(id: string, owner: string, error: string, retryDelayMs: number): Promise<FailOutcome>;
  release(id: string, owner: string): Promise<boolean>;
  requeueExpired(): Promise<{ requeued: number; dead: number }>;
  purge(olderThanMs: number): Promise<number>;
  stats(): Promise<QueueStats>;
}
export type JobHandler = (job: Job, context: { signal: AbortSignal }) => Promise<void>;
export interface JobWorkerOptions {
  queue: JobQueue;
  owner: string;
  handlers: Readonly<Record<string, JobHandler>>;
  concurrency?: number;
  pollMs?: number;
  leaseMs?: number;
  retryDelayMs?: (attempt: number) => number;
  reapEveryMs?: number;
  onError?: (error: unknown) => void;
}
export interface StopResult {
  finished: number;
  released: number;
}
export interface DrainResult {
  finished: number;
  released: number;
}
export interface HaRuntimeOptions {
  label: string;
  migrated: number[];
  instanceId?: string;
  leaderIntervalMs?: number;
  healthIntervalMs?: number;
  schedulerKey?: number;
  onLeaderChange?: (leader: boolean) => void;
  onError?: (error: unknown) => void;
}
export interface HaSessionRecord {
  id: string;
  userId: string;
  role?: string;
  createdAt: number;
  expiresAt: number;
}
export interface HaNewSession {
  id: string;
  userId: string;
  role?: string;
  expiresAt: number;
}

export interface JobWorker {
  readonly active: number;
  readonly state: "idle" | "running" | "stopping" | "stopped";
  start(): void;
  poll(): Promise<void>;
  stop(graceMs: number): Promise<StopResult>;
}
export const JobWorker: new (options: JobWorkerOptions) => JobWorker = class {
  constructor() {
    editionRequired("High availability");
  }
} as never;

export interface PostgresJobQueue extends JobQueue {}
export const PostgresJobQueue: new (pool: HaPool) => PostgresJobQueue = class {
  constructor() {
    editionRequired("High availability");
  }
} as never;

export interface PostgresSessionStore {
  create(session: HaNewSession, now: number): Promise<void>;
  get(id: string, now: number): Promise<HaSessionRecord | null>;
  delete(id: string): Promise<boolean>;
  deleteForUser(userId: string): Promise<number>;
  clearRoleForUser(userId: string): Promise<number>;
  deleteExpired(now: number): Promise<number>;
  count(now: number): Promise<number>;
  close(): Promise<void>;
}
export const PostgresSessionStore: new (pool: HaPool, options?: { ownsPool?: boolean }) => PostgresSessionStore = class {
  constructor() {
    editionRequired("High availability");
  }
} as never;

export interface HaRuntime {
  readonly label: string;
  readonly migrated: number[];
  readonly instanceId: string;
  readonly queue: JobQueue;
  start(): Promise<void>;
  healthy(): boolean;
  isLeader(): boolean;
  createWorker(options: Omit<JobWorkerOptions, "queue" | "owner"> & { owner?: string }): JobWorker;
  drain(options: { graceMs: number }): Promise<DrainResult>;
  close(options?: { graceMs?: number }): Promise<void>;
}
export const HaRuntime: new (pool: HaPool, options: HaRuntimeOptions) => HaRuntime = class {
  constructor() {
    editionRequired("High availability");
  }
} as never;

export function parseHaDatabaseConfig(_env?: NodeJS.ProcessEnv): HaDatabaseConfig | null {
  return null;
}
export function runMigrations(_pool: HaPool): Promise<number[]> {
  return editionRequired("High availability");
}
