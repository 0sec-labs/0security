// Two server replicas on one shared Sentinel and workflow store: what one makes the other sees, a due trigger fires
// once, and only the elected leader polls. Runs on the shared stores over SQLite, and on PostgreSQL when
// ZERO_TEST_POSTGRES_URL is set (each replica on its own HA handle and pool).
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createSecurityWorkflowTemplate } from "@0/engine/shared";
import {
  SHARED_STORE_SQLITE_DDL, SharedSecurityWorkflowStore, SharedSentinelStore, SqliteSharedSql, type SentinelDataStore, type WorkflowDefinitionStore,
} from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { WebSentinelService } from "./web/sentinels.js";

const P = "/api/console/sentinels";
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Stores = { sentinels: SentinelDataStore; workflows: WorkflowDefinitionStore };

/** One replica: its own service, runner and threads on the shared stores. */
function replica(stores: Stores, leader: () => boolean) {
  const dir = mkdtempSync(join(tmpdir(), "zero-ha-sentinel-replica-"));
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
  const service = new WebSentinelService({ stores, mayPoll: leader, dbPath: join(dir, "local.db"), missions, persistentThread: () => false });
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL(`http://localhost${path}`);
    return (await service.handle(url.pathname, method, body, url.searchParams))!;
  };
  return { service, missions, call, stores };
}

function replicaSuite(name: string, open: () => Promise<{ a: Stores; b: Stores; close(): Promise<void> }>) {
  describe(`Sentinels on two replicas: ${name}`, () => {
    async function pair(leaders: { a: boolean; b: boolean } = { a: true, b: true }) {
      const opened = await open();
      const a = replica(opened.a, () => leaders.a);
      const b = replica(opened.b, () => leaders.b);
      const close = async () => { await a.service.dispose(); await b.service.dispose(); await opened.close(); };
      // A Sentinel with a reviewed schedule trigger, made on replica A.
      const created = (await a.call("POST", P, { name: "Watcher", skills: [], instructions: "Watch." })).data as { sentinel: { id: string } };
      const id = created.sentinel.id;
      expect((await a.call("POST", `${P}/${id}/resume`, { acknowledge: true })).status).toBe(200);
      const automation = await a.stores.workflows.save({ ...createSecurityWorkflowTemplate("dependency-review", { target: "." }), ownerSentinelId: id });
      const made = await b.call("POST", `${P}/${id}/triggers`, { automationId: automation.id, kind: "schedule", schedule: { frequency: "minutes", every: 5 }, enabled: true, approval: "enable-reviewed-trigger" });
      expect(made.status).toBe(201);
      const triggerId = (made.data as { trigger: { id: string } }).trigger.id;
      const due = Date.parse((await a.stores.sentinels.getTrigger(triggerId))!.nextFireAt!) + 1_000;
      return { a, b, id, triggerId, due, close };
    }

    it("a Sentinel and trigger made on one replica are served by the other", async () => {
      const p = await pair();
      try {
        const listed = (await p.b.call("GET", P)).data as { sentinels: Array<{ id: string; name: string }> };
        expect(listed.sentinels.map(s => s.id)).toContain(p.id);
        const triggers = (await p.a.call("GET", `${P}/${p.id}/triggers`)).data as { triggers: Array<{ id: string }> };
        expect(triggers.triggers.map(t => t.id)).toEqual([p.triggerId]);
        expect((await p.b.call("PATCH", `${P}/${p.id}`, { version: 1, name: "stale" })).status).toBe(409);
      } finally { await p.close(); }
    });

    it("a due trigger ticked on both replicas at once starts one run", async () => {
      const p = await pair();
      try {
        await Promise.all([p.a.service.tick(p.due), p.b.service.tick(p.due)]);
        expect(p.a.missions.send.mock.calls.length + p.b.missions.send.mock.calls.length).toBe(1);
        expect(await p.a.stores.sentinels.listActivations(p.id)).toHaveLength(1);
        const trigger = await p.b.stores.sentinels.getTrigger(p.triggerId);
        expect(trigger?.activeClaim).toBeUndefined();
        expect(Date.parse(trigger!.nextFireAt!)).toBeGreaterThan(p.due);
      } finally { await p.close(); }
    });

    it("only the leader polls due triggers", async () => {
      const p = await pair({ a: false, b: true });
      try {
        await p.a.service.tick(p.due);
        expect(p.a.missions.send).not.toHaveBeenCalled();
        expect((await p.a.stores.sentinels.getTrigger(p.triggerId))?.lastStatus).not.toBe("running");
        await p.b.service.tick(p.due);
        expect(p.b.missions.send).toHaveBeenCalledTimes(1);
      } finally { await p.close(); }
    });
  });
}

replicaSuite("shared stores over SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-ha-sentinel-shared-"));
  dirs.push(dir);
  const db = new SqliteSharedSql(join(dir, "shared.db"), SHARED_STORE_SQLITE_DDL);
  const stores = (): Stores => ({ sentinels: new SharedSentinelStore(db), workflows: new SharedSecurityWorkflowStore(db) });
  return { a: stores(), b: stores(), close: () => db.close() };
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("HA Sentinels across two replicas (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });
  replicaSuite("Postgres", async () => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    const a = (await openHaSessionStore(env(), { schema }))!;
    const b = (await openHaSessionStore(env(), { schema }))!;
    return { a: { sentinels: a.sentinels, workflows: a.workflows }, b: { sentinels: b.sentinels, workflows: b.workflows }, close: async () => { await a.store.close(); await b.store.close(); } };
  });
});
