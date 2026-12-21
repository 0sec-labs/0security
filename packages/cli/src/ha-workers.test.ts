// The queue panel's worker list across replicas (docs/design/ha-server.md, Phase 4 "Workers"): each replica publishes
// the workers its own database records, every replica lists all of them marked with their replica, and a replica that
// stops publishing drops out. Runs on the shared store over SQLite, and on PostgreSQL when ZERO_TEST_POSTGRES_URL is set
// (each replica on its own HA handle and pool).
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { SHARED_WORKER_SQLITE_DDL, SharedWorkerStore, SqliteSharedSql, osecDB } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { WorkerPublisher, configureSharedWorkers, sharedWorkerRows } from "./web/shared-workers.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** One replica's own database with one worker heartbeating in it. */
function localWorkers(label: string) {
  const db = new osecDB(join(tempDir(`zero-ha-workers-${label}-`), "data.db"));
  db.upsertWorker({ id: `worker-${label}`, role: "orchestrator", status: "running", label, heartbeatAt: new Date().toISOString() } as Parameters<typeof db.upsertWorker>[0]);
  return db;
}

function workerSuite(name: string, open: () => Promise<{ a: SharedWorkerStore; b: SharedWorkerStore; close(): Promise<void> }>) {
  describe(`shared worker list: ${name}`, () => {
    afterEach(() => configureSharedWorkers(undefined));

    it("lists every replica's workers, marked with their replica; a new publish replaces the old one", async () => {
      const stores = await open();
      const dbA = localWorkers("a");
      const dbB = localWorkers("b");
      try {
        const a = new WorkerPublisher({ store: stores.a, replica: "replica-a", read: async () => dbA.listWorkers(200) as unknown as Array<Record<string, unknown>> });
        const b = new WorkerPublisher({ store: stores.b, replica: "replica-b", read: async () => dbB.listWorkers(200) as unknown as Array<Record<string, unknown>> });
        await Promise.all([a.publish(), b.publish()]);
        configureSharedWorkers(stores.b);
        expect((await sharedWorkerRows(50))!.map(row => `${row.replica}:${row.id}:${row.status}`).sort()).toEqual(["replica-a:worker-a:running", "replica-b:worker-b:running"]);

        // A's worker stops and a second one starts: A's next publish replaces its rows, B's stay.
        dbA.upsertWorker({ id: "worker-a", role: "orchestrator", status: "stopped", label: "a", heartbeatAt: new Date().toISOString() } as Parameters<typeof dbA.upsertWorker>[0]);
        dbA.upsertWorker({ id: "worker-a2", role: "orchestrator", status: "running", label: "a2", heartbeatAt: new Date().toISOString() } as Parameters<typeof dbA.upsertWorker>[0]);
        await a.publish();
        expect((await stores.a.list()).map(row => `${row.replica}:${row.id}:${row.status}`).sort()).toEqual(["replica-a:worker-a2:running", "replica-a:worker-a:stopped", "replica-b:worker-b:running"]);

        // A clean stop takes A's rows out at once.
        await a.stop();
        expect((await stores.b.list()).map(row => row.replica)).toEqual(["replica-b"]);
        await b.stop();
        expect(await stores.a.list()).toEqual([]);
      } finally { dbA.close(); dbB.close(); await stores.close(); }
    });

    it("a replica that stops publishing drops out of the list", async () => {
      const stores = await open();
      const dbA = localWorkers("a");
      const dbB = localWorkers("b");
      try {
        await stores.a.publish("replica-a", dbA.listWorkers(200) as unknown as Array<Record<string, unknown>>);
        await stores.b.publish("replica-b", dbB.listWorkers(200) as unknown as Array<Record<string, unknown>>);
        expect((await stores.b.list(50, 400)).map(row => row.replica).sort()).toEqual(["replica-a", "replica-b"]);
        // A dies: B keeps publishing, A does not.
        await sleep(500);
        await stores.b.publish("replica-b", dbB.listWorkers(200) as unknown as Array<Record<string, unknown>>);
        expect((await stores.b.list(50, 400)).map(row => row.replica)).toEqual(["replica-b"]);
        // A replica with no workers still counts as alive and lists nothing.
        await stores.a.publish("replica-a", []);
        expect((await stores.a.list(50, 400)).map(row => row.replica)).toEqual(["replica-b"]);
      } finally { dbA.close(); dbB.close(); await stores.close(); }
    });
  });
}

workerSuite("SQLite", async () => {
  const sql = new SqliteSharedSql(join(tempDir("zero-ha-workers-shared-"), "shared.db"), SHARED_WORKER_SQLITE_DDL);
  return { a: new SharedWorkerStore(sql), b: new SharedWorkerStore(sql), close: () => sql.close() };
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;
describe.skipIf(!POSTGRES_URL)("shared worker list on PostgreSQL (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! }, schema);
    for (const restore of restores.splice(0)) restore();
  });
  workerSuite("PostgreSQL", async () => {
    restores.push(applyTestLicense(["ha"]));
    const env = { ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! };
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    const first = (await openHaSessionStore(env, { schema }))!;
    const second = (await openHaSessionStore(env, { schema }))!;
    return { a: first.workers, b: second.workers, close: async () => { await first.store.close(); await second.store.close(); } };
  });
});
