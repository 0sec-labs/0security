// Replica leases (docs/design/ha-server.md, Phase 5). Two replicas share one Sentinel and workflow store. Replica A
// starts a run and a turn, then dies: it stops renewing its lease. Once the lease lapses, replica B (the leader)
// closes A's work out with the reason. Without leases the same run stays "running" for ever, which is what the
// control case shows. Runs on the shared stores over SQLite, and on PostgreSQL when ZERO_TEST_POSTGRES_URL is set.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createSecurityWorkflowTemplate } from "@0/engine/shared";
import {
  SHARED_STORE_SQLITE_DDL, SharedReplicaLeaseStore, SharedSecurityWorkflowStore, SharedSentinelStore, SqliteSharedSql,
  type ReplicaLiveness, type SentinelDataStore, type WorkflowDefinitionStore,
} from "@0/engine/storage";
import { dropTestSchema, openHaRuntime, openHaSessionStore, replicaLiveness, type HaRuntimeHandle } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { WebSentinelService } from "./web/sentinels.js";

const P = "/api/console/sentinels";
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Stores = { sentinels: SentinelDataStore; workflows: WorkflowDefinitionStore };
/** One replica as the test drives it: its stores (stamped with its id), its liveness, and a way to stop renewing. */
interface ReplicaHandle { id: string; stores: Stores; liveness: ReplicaLiveness; die(): Promise<void> }
interface Cluster { a: ReplicaHandle; b: ReplicaHandle; /** Wait until a lease that stopped renewing has lapsed. */ lapse(): Promise<void>; close(): Promise<void> }

function replica(handle: ReplicaHandle, options: { leader: () => boolean; lease: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "zero-ha-lease-replica-"));
  dirs.push(dir);
  let counter = 0;
  const missions = {
    create: vi.fn(() => ({ id: `mission-${randomBytes(3).toString("hex")}-${++counter}` })),
    send: vi.fn(async () => ({})),
    pendingDecisions: () => 0,
    subscribe: () => () => undefined,
    cancel: async () => ({}),
    usage: () => ({ costUsd: 0 }),
    exists: () => true,
  };
  const service = new WebSentinelService({ stores: handle.stores, ...(options.lease ? { lease: handle.liveness } : {}), mayPoll: options.leader, dbPath: join(dir, "local.db"), missions, persistentThread: () => false });
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL(`http://localhost${path}`);
    return (await service.handle(url.pathname, method, body, url.searchParams))!;
  };
  return { service, call, stores: handle.stores };
}

function leaseSuite(name: string, open: () => Promise<Cluster>) {
  describe(`Replica leases: ${name}`, () => {
    /** A starts a scheduled run and a user turn, both owned by A. B is the leader afterwards. */
    async function started(options: { bLease: boolean }) {
      const cluster = await open();
      let aLeads = true;
      const a = replica(cluster.a, { leader: () => aLeads, lease: true });
      const b = replica(cluster.b, { leader: () => !aLeads, lease: options.bLease });
      const close = async () => { await a.service.dispose(); await b.service.dispose(); await cluster.close(); };
      const created = (await a.call("POST", P, { name: "Watcher", skills: [], instructions: "Watch." })).data as { sentinel: { id: string } };
      const id = created.sentinel.id;
      expect((await a.call("POST", `${P}/${id}/resume`, { acknowledge: true })).status).toBe(200);
      const automation = await a.stores.workflows.save({ ...createSecurityWorkflowTemplate("dependency-review", { target: "." }), ownerSentinelId: id });
      const made = await a.call("POST", `${P}/${id}/triggers`, { automationId: automation.id, kind: "schedule", schedule: { frequency: "minutes", every: 5 }, enabled: true, approval: "enable-reviewed-trigger" });
      expect(made.status).toBe(201);
      const triggerId = (made.data as { trigger: { id: string } }).trigger.id;
      const due = Date.parse((await a.stores.sentinels.getTrigger(triggerId))!.nextFireAt!) + 1_000;
      await a.service.tick(due);
      const [run] = await a.stores.sentinels.listActivations(id);
      expect(run).toMatchObject({ status: "running", ownerReplica: cluster.a.id });
      const turn = await a.stores.sentinels.recordUserTurn({ agentId: id, sessionId: "mission-home", nowIso: new Date().toISOString(), ownerPid: process.pid });
      expect(turn.ownerReplica).toBe(cluster.a.id);
      const execution = await a.stores.workflows.createExecution(automation.id, "session-a");
      expect(execution.ownerReplica).toBe(cluster.a.id);
      aLeads = false;
      return { cluster, a, b, id, runId: run!.id, turnId: turn.id, executionId: execution.id, due, close };
    }

    it("leaves a live replica's work alone", async () => {
      const s = await started({ bLease: true });
      try {
        await s.b.service.tick(s.due + 1_000);
        expect((await s.b.stores.sentinels.getActivation(s.runId))?.status).toBe("running");
        expect((await s.b.stores.sentinels.getTurn(s.turnId))?.status).toBe("running");
        expect((await s.b.stores.workflows.getExecution(s.executionId))?.status).toBe("queued");
      } finally { await s.close(); }
    });

    it("closes out a dead replica's run, turn and execution on the leader, with the reason", async () => {
      const s = await started({ bLease: true });
      try {
        await s.cluster.a.die();
        await s.cluster.lapse();
        await s.b.service.tick(s.due + 1_000);
        const run = await s.b.stores.sentinels.getActivation(s.runId);
        expect(run?.status).toBe("failed");
        expect(run?.error).toMatch(/replica running this \(replica-a.*\) stopped .* before it finished/);
        expect(run?.finishedAt).toBeTruthy();
        const turn = await s.b.stores.sentinels.getTurn(s.turnId);
        expect(turn).toMatchObject({ status: "failed", note: "interrupted" });
        expect(turn?.error).toContain("stopped");
        const execution = await s.b.stores.workflows.getExecution(s.executionId);
        expect(execution).toMatchObject({ status: "interrupted" });
        expect(execution?.error).toContain("stopped");
        // The turn list the console reads says why, and nothing reads as completed.
        const turns = (await s.b.call("GET", `${P}/${s.id}/turns`)).data as { turns: Array<{ status: string; error?: string }> };
        expect(turns.turns.length).toBeGreaterThan(0);
        expect(turns.turns.every(t => t.status !== "completed")).toBe(true);
        expect(turns.turns.every(t => t.status !== "running")).toBe(true);
        // A second pass changes nothing.
        await s.b.service.tick(s.due + 2_000);
        expect((await s.b.stores.sentinels.getActivation(s.runId))?.finishedAt).toBe(run?.finishedAt);
      } finally { await s.close(); }
    });

    it("without leases a dead replica's run stays running", async () => {
      const s = await started({ bLease: false });
      try {
        await s.cluster.a.die();
        await s.cluster.lapse();
        await s.b.service.tick(s.due + 1_000);
        expect((await s.b.stores.sentinels.getActivation(s.runId))?.status).toBe("running");
        expect((await s.b.stores.sentinels.getTurn(s.turnId))?.status).toBe("running");
        expect((await s.b.stores.workflows.getExecution(s.executionId))?.status).toBe("queued");
      } finally { await s.close(); }
    });

    it("a standby replica does not close out work", async () => {
      const s = await started({ bLease: true });
      try {
        await s.cluster.a.die();
        await s.cluster.lapse();
        // A is no longer renewing but, in this case, still the leader: B is a standby and leaves the work to the leader.
        const standby = replica(s.cluster.b, { leader: () => false, lease: true });
        try {
          await standby.service.tick(s.due + 1_000);
          expect((await s.b.stores.sentinels.getActivation(s.runId))?.status).toBe("running");
        } finally { await standby.service.dispose(); }
      } finally { await s.close(); }
    });
  });
}

leaseSuite("shared stores over SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-ha-lease-shared-"));
  dirs.push(dir);
  const db = new SqliteSharedSql(join(dir, "shared.db"), SHARED_STORE_SQLITE_DDL);
  let clock = Date.now();
  const leases = new SharedReplicaLeaseStore(db, () => clock);
  const TTL = 30_000;
  const alive = new Set<string>();
  const handle = (id: string): ReplicaHandle => ({
    id,
    stores: { sentinels: new SharedSentinelStore(db, { ownerReplica: id }), workflows: new SharedSecurityWorkflowStore(db, { ownerReplica: id }) },
    liveness: { replicaId: id, lapsedReplicas: ids => leases.lapsed(ids) },
    die: async () => { alive.delete(id); },
  });
  for (const id of ["replica-a", "replica-b"]) { alive.add(id); await leases.renew(id, TTL); }
  return {
    a: handle("replica-a"), b: handle("replica-b"),
    // Time passes past the lease; every replica still alive renews on the way.
    lapse: async () => { clock += TTL + 1; for (const id of alive) await leases.renew(id, TTL); },
    close: () => db.close(),
  };
});

describe("SharedReplicaLeaseStore", () => {
  it("renews, reports a lapse, releases and prunes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zero-ha-lease-store-"));
    dirs.push(dir);
    const db = new SqliteSharedSql(join(dir, "shared.db"), SHARED_STORE_SQLITE_DDL);
    let clock = 1_000_000;
    const leases = new SharedReplicaLeaseStore(db, () => clock);
    try {
      expect(await leases.renew("r1", 100)).toEqual({ lapsed: false });
      expect([...await leases.lapsed(["r1", "unknown"])]).toEqual([["unknown", null]]);
      clock += 150;
      expect((await leases.lapsed(["r1"])).get("r1")).toBe(new Date(1_000_100).toISOString());
      expect(await leases.renew("r1", 100)).toEqual({ lapsed: true });
      await leases.release("r1");
      expect((await leases.lapsed(["r1"])).has("r1")).toBe(true);
      clock += 1_000;
      expect(await leases.prune(500)).toBe(1);
      expect((await leases.lapsed(["r1"])).get("r1")).toBeNull();
    } finally { await db.close(); }
  });
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("Replica leases on PostgreSQL (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });
  const TTL = 400;

  async function cluster(): Promise<Cluster> {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    const schedulerKey = 7_000_000_000 + Math.floor(Math.random() * 1_000_000);
    const open = async (id: string) => {
      const runtime = (await openHaRuntime(env(), { schema, instanceId: id, schedulerKey, leaseTtlMs: TTL, leaseIntervalMs: 100 }))!;
      await runtime.start();
      const handle = (await openHaSessionStore(env(), { schema, replicaId: id }))!;
      return { runtime, handle };
    };
    const a = await open(`replica-a-${randomBytes(3).toString("hex")}`);
    const b = await open(`replica-b-${randomBytes(3).toString("hex")}`);
    const asHandle = (r: { runtime: HaRuntimeHandle; handle: NonNullable<Awaited<ReturnType<typeof openHaSessionStore>>> }): ReplicaHandle => ({
      id: r.runtime.replicaId,
      stores: { sentinels: r.handle.sentinels, workflows: r.handle.workflows },
      liveness: replicaLiveness(r.runtime),
      die: async () => { r.runtime.stopRenewingForTest(); },
    });
    return {
      a: asHandle(a), b: asHandle(b),
      lapse: () => new Promise(resolve => setTimeout(resolve, TTL + 200)),
      close: async () => {
        for (const r of [a, b]) { await r.runtime.close(); await r.handle.store.close(); }
      },
    };
  }

  leaseSuite("Postgres", cluster);

  it("a replica that stops cleanly ends its lease at once; one that never started has none", async () => {
    const c = await cluster();
    try {
      const b = c.b.liveness;
      expect((await b.lapsedReplicas([c.a.id])).size).toBe(0);
      expect((await b.lapsedReplicas(["replica-never"])).get("replica-never")).toBeNull();
    } finally { await c.close(); }
    // Both runtimes closed: both leases ended without waiting for them to run out.
    restores.push(applyTestLicense(["ha"]));
    const probe = (await openHaRuntime(env(), { schema: schemas.at(-1)!, instanceId: "probe", schedulerKey: 7_100_000_000, leaseTtlMs: 60_000 }))!;
    try {
      await probe.start();
      const lapsed = await probe.lapsedReplicas([c.a.id, c.b.id]);
      expect([...lapsed.keys()].sort()).toEqual([c.a.id, c.b.id].sort());
    } finally { await probe.close(); }
  });
});
