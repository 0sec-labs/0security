// Live updates across two replicas (docs/design/ha-server.md, Phase 5 "Event fan-out"). A Sentinel write, a findings
// record write, an automation change or a Thread opened or closed on replica A reaches the team event stream of replica B promptly, and B pulls
// the findings record at once instead of on its next 2 second sync. Runs on the in-memory hub, and on PostgreSQL LISTEN
// and NOTIFY (each replica on its own runtime) when ZERO_TEST_POSTGRES_URL is set.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryChangeHub, SHARED_STORE_SQLITE_DDL, SHARED_THREAD_SQLITE_DDL, SharedSentinelStore, SharedThreadStore, SqliteSharedSql, type ChangeFeed, type FindingsRecordStore } from "@0/engine/storage";
import { changeFeed, dropTestSchema, openHaRuntime } from "./ha-bridge.js";
import { ChangeNotifier, notifyingFindingsRecord, notifyingSentinelStore, receiveChanges } from "./web/change-fanout.js";
import { CollaborationService, type CollaborationEvent } from "./web/collaboration.js";
import type { FindingsRecordSync } from "./web/findings-record-sync.js";
import { ThreadReplicator } from "./web/thread-replication.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const until = async (check: () => boolean, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  return check();
};

/** One replica: its team event stream (collaboration service), a findings sync that counts pulls, and its notifier. */
function replica(feed: ChangeFeed | undefined, shared: SqliteSharedSql, threads: SharedThreadStore, owner: string) {
  const dir = mkdtempSync(join(tmpdir(), "zero-ha-fanout-"));
  dirs.push(dir);
  const collaboration = new CollaborationService({ workspaceId: "ws", stateDir: dir, resolveSession: () => null });
  const events: CollaborationEvent[] = [];
  collaboration.subscribe(event => { if (event.type === "changed") events.push(event); });
  const sync = { pulls: 0, rows: 1, pull: async () => { sync.pulls++; return sync.rows; } };
  let sentinels = new SharedSentinelStore(shared) as unknown as ReturnType<typeof notifyingSentinelStore>;
  let notifier: ChangeNotifier | undefined;
  if (feed) {
    notifier = new ChangeNotifier(feed, () => collaboration, 20);
    collaboration.relayChanges((kind, id) => feed.publish({ kind, id }));
    receiveChanges(feed, { collaboration: () => collaboration, findings: () => sync as unknown as FindingsRecordSync });
    sentinels = notifyingSentinelStore(sentinels, notifier);
  }
  const record: FindingsRecordStore = { publish: async entries => entries.length, pull: async () => ({ entries: [], cursor: "0" }), triageFamily: async () => null, workflowFamily: async () => null, transact: async () => { throw new Error("not used"); }, retireOrigin: async () => 0, close: async () => undefined };
  // Threads announce themselves the way the server wires it: opened, saved, taken over and closed go on the feed.
  const replicator = new ThreadReplicator({ store: threads, owner, ttlMs: 5_000, ...(notifier ? { announce: (id: string) => notifier!.notify("conversation", id) } : {}) });
  return { collaboration, events, sync, sentinels, replicator, record: notifier ? notifyingFindingsRecord(record, notifier) : record };
}

function fanoutSuite(name: string, open: () => Promise<{ feeds: [ChangeFeed, ChangeFeed] | undefined; close(): Promise<void> }>) {
  describe(`change fan-out on two replicas: ${name}`, () => {
    async function pair(withFeed = true) {
      const dir = mkdtempSync(join(tmpdir(), "zero-ha-fanout-shared-"));
      dirs.push(dir);
      const shared = new SqliteSharedSql(join(dir, "shared.db"), SHARED_STORE_SQLITE_DDL);
      const threadSql = new SqliteSharedSql(join(dir, "threads.db"), SHARED_THREAD_SQLITE_DDL);
      const threads = new SharedThreadStore(threadSql);
      const opened = await open();
      const feeds = withFeed ? opened.feeds : undefined;
      const a = replica(feeds?.[0], shared, threads, "replica-a");
      const b = replica(feeds?.[1], shared, threads, "replica-b");
      return { a, b, close: async () => { await opened.close(); await shared.close(); await threadSql.close(); } };
    }

    it("a Sentinel write on one replica reaches the other replica's browsers", async () => {
      const p = await pair();
      try {
        await p.a.sentinels.create({ name: "Watcher", skills: [], instructions: "Watch." });
        expect(await until(() => p.b.events.some(e => e.type === "changed" && e.kind === "sentinel"))).toBe(true);
        // The writer's own browsers hear about it too.
        expect(p.a.events.some(e => e.type === "changed" && e.kind === "sentinel")).toBe(true);
      } finally { await p.close(); }
    });

    it("a findings record write makes the other replica pull at once and tell its browsers", async () => {
      const p = await pair();
      try {
        await p.a.record.publish([{ kind: "scan", id: "s1", row: {} } as never]);
        expect(await until(() => p.b.sync.pulls > 0)).toBe(true);
        expect(await until(() => p.b.events.some(e => e.type === "changed" && e.kind === "findings"))).toBe(true);
        expect(p.a.sync.pulls).toBe(0);
      } finally { await p.close(); }
    });

    it("an automation change announced on one replica reaches the other, once", async () => {
      const p = await pair();
      try {
        p.a.collaboration.notifyChanged("workflow", "wf-1");
        expect(await until(() => p.b.events.some(e => e.type === "changed" && e.kind === "workflow" && e.id === "wf-1"))).toBe(true);
        await new Promise(r => setTimeout(r, 100));
        expect(p.b.events.filter(e => e.type === "changed" && e.kind === "workflow")).toHaveLength(1);
        expect(p.a.events.filter(e => e.type === "changed" && e.kind === "workflow")).toHaveLength(1);
      } finally { await p.close(); }
    });

    it("a Thread opened and closed on one replica reaches the other replica's browsers", async () => {
      const p = await pair();
      try {
        const conversation = (events: CollaborationEvent[]) => events.filter(e => e.type === "changed" && e.kind === "conversation" && e.id === "thread-1").length;
        p.a.replicator.opened("thread-1", "thread-1");
        await p.a.replicator.flush("thread-1");
        expect(await until(() => conversation(p.b.events) === 1)).toBe(true);
        p.a.replicator.closed("thread-1");
        await p.a.replicator.flush("thread-1");
        expect(await until(() => conversation(p.b.events) === 2)).toBe(true);
        // B announces nothing of its own: it ran no Thread.
        expect(conversation(p.a.events)).toBe(2);
      } finally { p.a.replicator.stop(); await p.close(); }
    });

    it("without the feed the other replica hears nothing until it polls", async () => {
      const p = await pair(false);
      try {
        await p.a.sentinels.create({ name: "Watcher", skills: [], instructions: "Watch." });
        p.a.collaboration.notifyChanged("workflow", "wf-1");
        p.a.replicator.opened("thread-1", "thread-1");
        await p.a.replicator.flush("thread-1");
        await new Promise(r => setTimeout(r, 150));
        expect(p.b.events).toEqual([]);
        expect(p.b.sync.pulls).toBe(0);
      } finally { await p.close(); }
    });
  });
}

fanoutSuite("in-memory hub", async () => {
  const hub = new MemoryChangeHub();
  return { feeds: [hub.feed(), hub.feed()], close: async () => undefined };
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("change fan-out on PostgreSQL (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });
  fanoutSuite("LISTEN and NOTIFY", async () => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    // Channels span the whole database, so this run listens on its own.
    const changeChannel = `zero_test_${randomBytes(6).toString("hex")}`;
    const schedulerKey = 7_200_000_000 + Math.floor(Math.random() * 1_000_000);
    const open = async (id: string) => { const runtime = (await openHaRuntime(env(), { schema, instanceId: id, schedulerKey, changeChannel }))!; await runtime.start(); return runtime; };
    const a = await open("replica-a"); const b = await open("replica-b");
    return { feeds: [changeFeed(a), changeFeed(b)], close: async () => { await a.close(); await b.close(); } };
  });
});
