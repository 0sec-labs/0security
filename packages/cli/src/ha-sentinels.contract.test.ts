// The Sentinel, workflow and webhook delivery stores on one machine (SQLite) and shared by replicas (the shared
// stores over SQLite, and over PostgreSQL when ZERO_TEST_POSTGRES_URL is set). Two handles stand for two replicas.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  SHARED_STORE_SQLITE_DDL, SecurityWorkflowStore, SentinelStore, SharedSecurityWorkflowStore, SharedSentinelStore, SharedWebhookDeliveryStore, SharedWorkflowTriggerStore, SqliteSharedSql, WorkflowTriggerStore,
} from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { sentinelStoreContract } from "./web/__fixtures__/sentinel-store-contract.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDb = () => { const dir = mkdtempSync(join(tmpdir(), "zero-ha-sentinels-")); dirs.push(dir); return join(dir, "control.db"); };

sentinelStoreContract("SQLite, one machine", async () => {
  const path = tempDb();
  return {
    open: async () => {
      const sentinels = new SentinelStore(path); const workflows = new SecurityWorkflowStore(path); const workflowTriggers = new WorkflowTriggerStore(path);
      return { sentinels, workflows, workflowTriggers, close: async () => { sentinels.close(); workflows.close(); workflowTriggers.close(); } };
    },
  };
});

// One connection for both handles: SQLite in this process waits for a lock synchronously, so two connections
// holding transactions across awaits would block each other. Two connections are tested on PostgreSQL below.
sentinelStoreContract("shared stores over SQLite", async () => {
  const db = new SqliteSharedSql(tempDb(), SHARED_STORE_SQLITE_DDL);
  let open = 0;
  return {
    open: async () => {
      open++;
      return { sentinels: new SharedSentinelStore(db), workflows: new SharedSecurityWorkflowStore(db), workflowTriggers: new SharedWorkflowTriggerStore(db), deliveries: new SharedWebhookDeliveryStore(db), close: async () => { if (--open === 0) await db.close(); } };
    },
  };
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("Postgres Sentinel and workflow stores (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });
  sentinelStoreContract("Postgres", async () => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    return {
      open: async () => {
        const handle = (await openHaSessionStore(env(), { schema }))!;
        return { sentinels: handle.sentinels, workflows: handle.workflows, workflowTriggers: handle.workflowTriggers, deliveries: handle.webhookDeliveries, close: () => handle.store.close() };
      },
    };
  }, !POSTGRES_URL);
});

describe("shared workflow store: learning events", () => {
  it("writes a finished run's events and work items once, with the run", async () => {
    const db = new SqliteSharedSql(tempDb(), SHARED_STORE_SQLITE_DDL);
    const store = new SharedSecurityWorkflowStore(db);
    const workflow = await store.save({ name: "Learn", instructions: "x", target: "source:/workspace", nodes: [{ id: "start", type: "trigger", label: "Manual", enabled: true }, { id: "audit", type: "audit", label: "Audit", enabled: true }], edges: [{ source: "start", target: "audit" }] });
    const run = await store.createExecution(workflow.id, "s");
    await store.updateExecution(run.id, { status: "running", nodeResults: { audit: { status: "completed" } } });
    await store.updateExecution(run.id, { status: "completed" });
    const events = await db.all("SELECT body FROM zero_ha_learning_events ORDER BY updated_at");
    expect(events.map(row => JSON.parse(String(row.body)).kind).sort()).toEqual(["workflow-run", "workflow-step"]);
    expect(await db.all("SELECT event_id FROM zero_ha_learning_work")).toHaveLength(2);
    await db.close();
  });
});
