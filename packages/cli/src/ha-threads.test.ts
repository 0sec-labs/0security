// Threads across replicas (docs/design/ha-server.md, Phase 6): one owner per live Thread through a lease, takeover
// with the history intact when the owner stops, fenced writes, one winner when replicas race, forwarding to a live
// owner. Runs on the shared store over SQLite, and on PostgreSQL when ZERO_TEST_POSTGRES_URL is set (each replica
// on its own HA handle and pool).
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ConsoleSession, ConsoleTurnOutcome, NativeMessage } from "@0/engine";
import { FsBlobStore, SHARED_THREAD_SQLITE_DDL, SharedThreadStore, SqliteSharedSql, ThreadLeaseLostError } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { ConsoleGateway, type ConsoleGatewaySessionFactoryInput } from "./web/console-gateway.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { ThreadOwnedElsewhereError, ThreadReplicator, type ThreadLocation } from "./web/thread-replication.js";
import { HA_FORWARD_HEADER, HA_OWNER_HEADER, ThreadRouter, isSiblingReplica, parseReplicaUrl, threadRouteTarget } from "./web/thread-routing.js";
import { reopenMission } from "./web/workspace-services.js";

const TTL = 600;
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("Timed out waiting for the condition."); await sleep(10); }
}

function outcome(text: string): ConsoleTurnOutcome {
  return { assistantText: text, toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, budget: { tokensUsed: 15, tokenBudget: Infinity, iterations: 1, maxToolIterations: 100 }, stopReason: "end_turn" };
}

/** A fake model: answers "<replica> heard: <text>" and records the history each session starts from. */
function fakeEngine(name: string, started: NativeMessage[][], hang?: { turns: Set<string> }) {
  return (input: ConsoleGatewaySessionFactoryInput): ConsoleSession => {
    const messages: NativeMessage[] = structuredClone(input.initialMessages ?? []);
    started.push(structuredClone(messages));
    return {
      workerPolicy: undefined, setWorkerPolicy: () => undefined,
      scanId: input.scanId, ready: Promise.resolve(), systemPrompt: "Fixture", tools: [], messages,
      approvals: "auto", configureWorkspace: () => undefined, webSearchEnabled: false, setWebSearchEnabled: () => undefined,
      setApprovals: () => undefined, reconfigureRuntime: () => undefined,
      clearConversation: () => { messages.splice(0); }, stopPersistentAgent: async () => true, stopPersistentAgents: async () => undefined,
      exportCheckpoint: () => { throw new Error("Fixture has no executable checkpoint"); }, prepareHandoff: async () => ({}), cleanup: async () => undefined,
      async send(text, _callbacks, options) {
        messages.push({ role: "user", content: [{ type: "text", text }] });
        if (hang?.turns.has(text)) await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
        const reply = `${name} heard: ${text}`;
        messages.push({ role: "assistant", content: [{ type: "text", text: reply }] });
        return outcome(reply);
      },
    } as ConsoleSession;
  };
}

type Store = SharedThreadStore;

function replica(name: string, store: Store, options: { hang?: Set<string>; announce?: (threadId: string) => void } = {}) {
  const home = tempDir(`zero-ha-thread-${name}-`);
  const started: NativeMessage[][] = [];
  const replicator = new ThreadReplicator({ store, owner: name, ttlMs: TTL, renewEveryMs: TTL / 4, onError: () => undefined, ...(options.announce ? { announce: options.announce } : {}) });
  const gateway = new ConsoleGateway({ homeDir: home, dbPath: join(home, "console.db"), projectPath: home, createId: randomUUID, threadReplication: replicator, createSession: fakeEngine(name, started, options.hang ? { turns: options.hang } : undefined) });
  replicator.attach(gateway);
  replicator.start();
  const texts = (id: string) => gateway.get(id).messages.map(message => message.content.map(block => block.type === "text" ? block.text : "").join(""));
  const turn = async (id: string, text: string) => {
    const before = gateway.get(id).messages.length;
    await gateway.send(id, text);
    await until(() => gateway.get(id).session.status === "ready" && gateway.get(id).messages.length >= before + 2);
    await replicator.flush(id);
  };
  return { name, home, store, started, replicator, gateway, texts, turn, close: async () => { replicator.stop(); await gateway.closeAll(); } };
}

const sharedTexts = async (store: Store, savedId: string) => {
  const record = await store.getTranscript(savedId);
  const messages = (JSON.parse(record!.body) as { messages: NativeMessage[] }).messages;
  return { record: record!, texts: messages.map(message => message.content.map(block => block.type === "text" ? block.text : "").join("")) };
};

function replicaSuite(name: string, open: (count: number) => Promise<{ stores: Store[]; close(): Promise<void> }>) {
  describe(`Threads on several replicas: ${name}`, () => {
    it("A runs a turn and stops renewing; B takes the Thread over with its history and continues it; A's late write is refused", async () => {
      const opened = await open(2);
      const a = replica("replica-a", opened.stores[0]!);
      const b = replica("replica-b", opened.stores[1]!);
      try {
        const id = a.gateway.create().id;
        await a.gateway.replicated(id);
        await a.turn(id, "first question");
        expect(a.texts(id)).toEqual(["first question", "replica-a heard: first question"]);
        // While A renews, B sees A as the owner and does not take the Thread.
        expect(await b.replicator.locate(id)).toEqual({ kind: "remote", owner: "replica-a", ownerUrl: null });
        expect(b.gateway.isLive(id)).toBe(false);

        a.replicator.stop(); // A dies: its lease is no longer renewed.
        await sleep(TTL + 150);
        expect(await b.replicator.locate(id)).toEqual({ kind: "local" });
        expect(b.texts(id)).toEqual(["first question", "replica-a heard: first question"]);
        await b.turn(id, "second question");
        // B's model started from A's history and the Thread kept its id.
        expect(b.started.at(-1)!.map(message => message.role)).toEqual(["user", "assistant"]);
        expect(b.texts(id)).toEqual(["first question", "replica-a heard: first question", "second question", "replica-b heard: second question"]);
        const shared = await sharedTexts(opened.stores[0]!, id);
        expect(shared.texts).toHaveLength(4);
        expect(shared.record.writer).toBe("replica-b");

        // A comes back and saves its stale copy: the write is fenced off and A drops the Thread.
        a.gateway.save(id);
        await a.replicator.flush();
        await until(() => !a.gateway.isLive(id));
        expect((await sharedTexts(opened.stores[1]!, id)).texts).toHaveLength(4);
        expect(await a.replicator.locate(id)).toEqual({ kind: "remote", owner: "replica-b", ownerUrl: null });
      } finally { await a.close(); await b.close(); await opened.close(); }
    });

    it("each replica lists the Threads live on the other, marked with that replica, and announces its own", async () => {
      const opened = await open(2);
      const announced: string[] = [];
      const a = replica("replica-a", opened.stores[0]!, { announce: id => announced.push(id) });
      const b = replica("replica-b", opened.stores[1]!);
      try {
        const id = a.gateway.create({ title: "Shared live" }).id;
        await a.gateway.replicated(id);
        await a.turn(id, "first question");
        // Opened, then saved at least at turn start and end.
        expect(announced.filter(item => item === id).length).toBeGreaterThanOrEqual(2);
        expect(await b.gateway.listAcrossReplicas()).toEqual([expect.objectContaining({ id, replica: "replica-a", title: "Shared live", messageCount: 2, status: "ready", role: "audit" })]);
        // A lists it as its own: no replica mark.
        const own = await a.gateway.listAcrossReplicas();
        expect(own.map(row => [row.id, row.replica])).toEqual([[id, undefined]]);

        // A Thread on B shows on A, and both lists hold both Threads once.
        const other = b.gateway.create({ title: "Other live" }).id;
        await b.gateway.replicated(other);
        expect((await a.gateway.listAcrossReplicas()).map(row => `${row.id}:${row.replica ?? "here"}`).sort()).toEqual([`${id}:here`, `${other}:replica-b`].sort());
        expect((await b.gateway.listAcrossReplicas()).map(row => `${row.id}:${row.replica ?? "here"}`).sort()).toEqual([`${id}:replica-a`, `${other}:here`].sort());

        // Closed on A: gone from B's list (it is in the saved list), and announced.
        const before = announced.length;
        await a.gateway.close(id);
        await a.replicator.flush();
        expect(announced.length).toBeGreaterThan(before);
        expect((await b.gateway.listAcrossReplicas()).map(row => row.id)).toEqual([other]);

        // A Thread whose owner stopped renewing drops from the list once its lease lapses; the next request takes it over.
        const third = a.gateway.create().id;
        await a.gateway.replicated(third);
        expect((await b.gateway.listAcrossReplicas()).map(row => row.id).sort()).toEqual([other, third].sort());
        a.replicator.stop();
        await sleep(TTL + 150);
        expect((await b.gateway.listAcrossReplicas()).map(row => row.id)).toEqual([other]);
      } finally { await a.close(); await b.close(); await opened.close(); }
    });

    it("replicas racing to take over a lapsed Thread produce one owner", async () => {
      const opened = await open(4);
      const a = replica("replica-a", opened.stores[0]!);
      const others = [replica("replica-b", opened.stores[1]!), replica("replica-c", opened.stores[2]!), replica("replica-d", opened.stores[3]!)];
      try {
        const id = a.gateway.create().id;
        await a.turn(id, "hello");
        a.replicator.stop();
        await sleep(TTL + 150);
        const results = await Promise.all(others.map(other => other.replicator.locate(id)));
        const winners = others.filter((_, index) => results[index]!.kind === "local");
        expect(winners).toHaveLength(1);
        const winner = winners[0]!;
        for (const [index, other] of others.entries()) {
          if (other === winner) continue;
          expect(results[index]).toEqual({ kind: "remote", owner: winner.name, ownerUrl: null });
          expect(other.gateway.isLive(id)).toBe(false);
        }
        expect(winner.texts(id)).toEqual(["hello", "replica-a heard: hello"]);
        const lease = await opened.stores[0]!.lease(id);
        expect(lease).toMatchObject({ owner: winner.name, epoch: 2, live: true });
      } finally { await a.close(); for (const other of others) await other.close(); await opened.close(); }
    });

    it("a turn cut off by a dying owner is reported on the new owner, with the prompt kept", async () => {
      const opened = await open(2);
      const a = replica("replica-a", opened.stores[0]!, { hang: new Set(["long task"]) });
      const b = replica("replica-b", opened.stores[1]!);
      try {
        const id = a.gateway.create().id;
        await a.gateway.send(id, "long task");
        await until(() => a.gateway.get(id).session.status === "working");
        await a.replicator.flush(id);
        expect((await opened.stores[0]!.getTranscript(id))?.turnInFlight).toBe(true);
        a.replicator.stop();
        await sleep(TTL + 150);
        expect(await b.replicator.locate(id)).toEqual({ kind: "local" });
        const snapshot = b.gateway.get(id);
        expect(b.texts(id)).toEqual(["long task"]);
        expect(snapshot.events.some(event => event.type === "notice" && event.text.includes("replica-a stopped during a turn"))).toBe(true);
        await b.turn(id, "long task again");
        expect(b.texts(id).at(-1)).toBe("replica-b heard: long task again");
      } finally { await a.close(); await b.close(); await opened.close(); }
    });

    it("a replica that shuts down hands its Threads over at once", async () => {
      const opened = await open(2);
      const a = replica("replica-a", opened.stores[0]!);
      const b = replica("replica-b", opened.stores[1]!);
      try {
        const id = a.gateway.create().id;
        await a.turn(id, "before restart");
        await a.replicator.shutdown(() => a.gateway.closeAll());
        expect(await b.replicator.locate(id)).toEqual({ kind: "local" });
        expect(b.texts(id)).toEqual(["before restart", "replica-a heard: before restart"]);
      } finally { await a.close(); await b.close(); await opened.close(); }
    });

    it("saved transcripts, archive state and deletes reach the other replica's saved list", async () => {
      const opened = await open(2);
      const a = replica("replica-a", opened.stores[0]!);
      const b = replica("replica-b", opened.stores[1]!);
      try {
        const id = a.gateway.create({ title: "Shared chat" }).id;
        await a.turn(id, "remember this");
        await a.gateway.close(id);
        await a.replicator.flush();
        expect(await b.replicator.locateSaved(id)).toEqual({ kind: "unknown" });
        expect(b.gateway.loadSaved(id).meta.messageCount).toBe(2);
        a.gateway.archiveSaved(id, { archived: true });
        await a.replicator.flush();
        await sleep(1_050);
        await b.replicator.pull();
        expect(b.gateway.listSaved({}).find(item => item.id === id)?.archived).toBe(true);
        a.gateway.deleteSaved(id);
        await a.replicator.flush();
        await sleep(1_050);
        await b.replicator.pull();
        expect(b.gateway.listSaved({}).some(item => item.id === id)).toBe(false);
      } finally { await a.close(); await b.close(); await opened.close(); }
    });

    it("a saved transcript resumed on one replica is reported as live there to the others", async () => {
      const opened = await open(2);
      const a = replica("replica-a", opened.stores[0]!);
      const b = replica("replica-b", opened.stores[1]!);
      try {
        const id = a.gateway.create().id;
        await a.turn(id, "one");
        await a.gateway.close(id);
        await a.replicator.flush();
        await b.replicator.locateSaved(id);
        const resumed = await b.gateway.resume(id);
        await b.gateway.replicated(resumed.id);
        expect(resumed.id).not.toBe(id);
        expect(await a.replicator.locateSaved(id)).toEqual({ kind: "remote", owner: "replica-b", ownerUrl: null });
        expect(await a.replicator.locate(resumed.id)).toEqual({ kind: "remote", owner: "replica-b", ownerUrl: null });
      } finally { await a.close(); await b.close(); await opened.close(); }
    });
  });
}

replicaSuite("shared store over SQLite", async count => {
  const db = new SqliteSharedSql(join(tempDir("zero-ha-threads-"), "shared.db"), SHARED_THREAD_SQLITE_DDL);
  return { stores: Array.from({ length: count }, () => new SharedThreadStore(db)), close: () => db.close() };
});

describe("Shared Thread store", () => {
  const open = () => {
    const db = new SqliteSharedSql(join(tempDir("zero-ha-thread-store-"), "shared.db"), SHARED_THREAD_SQLITE_DDL);
    let now = 1_000;
    return { db, store: (blobs?: FsBlobStore) => new SharedThreadStore(db, { clock: () => now, ...(blobs ? { blobs, inlineLimitBytes: 64 } : {}) }), tick: (ms: number) => { now += ms; } };
  };

  it("claims, renews, refuses a live lease, takes over a lapsed one and fences the old owner", async () => {
    const { db, store: make, tick } = open();
    const store = make();
    try {
      expect(await store.claim({ threadId: "t1", savedId: "t1", owner: "a", ttlMs: 100 })).toEqual({ ok: true, epoch: 1, takeover: false, previousOwner: null });
      await store.putTranscript({ savedId: "t1", body: "{\"v\":1}", fence: { threadId: "t1", owner: "a", epoch: 1 } });
      tick(60);
      expect([...await store.renew("a", 100)]).toEqual([["t1", 1]]);
      tick(60);
      expect(await store.claim({ threadId: "t1", savedId: "t1", owner: "b", ttlMs: 100 })).toMatchObject({ ok: false, lease: { owner: "a", live: true } });
      tick(120);
      expect(await store.claim({ threadId: "t1", savedId: "t1", owner: "b", ttlMs: 100 })).toEqual({ ok: true, epoch: 2, takeover: true, previousOwner: "a" });
      await expect(store.putTranscript({ savedId: "t1", body: "{\"v\":2}", fence: { threadId: "t1", owner: "a", epoch: 1 } })).rejects.toBeInstanceOf(ThreadLeaseLostError);
      expect((await store.getTranscript("t1"))?.body).toBe("{\"v\":1}");
      expect(await store.renew("a", 100)).toEqual(new Map());
      expect(await store.release("t1", "a")).toBe(false);
      expect(await store.release("t1", "b")).toBe(true);
      expect(await store.claim({ threadId: "t1", savedId: "t1", owner: "c", ttlMs: 100 })).toMatchObject({ ok: true, epoch: 3, takeover: true, previousOwner: null });
      expect((await store.changesSince(0)).map(change => change.savedId)).toEqual(["t1"]);
      expect(await store.sharedSecret("x")).toBe(await make().sharedSecret("x"));
    } finally { await db.close(); }
  });

  it("puts large transcripts in the blob store by content and removes them with the transcript", async () => {
    const { db, store: make } = open();
    const blobs = new FsBlobStore(join(tempDir("zero-ha-blobs-"), "blobs"));
    const store = make(blobs);
    try {
      const big = JSON.stringify({ text: "x".repeat(500) });
      await store.putTranscript({ savedId: "s1", body: big });
      expect((await db.all("SELECT body, blob_key FROM zero_ha_thread_transcripts"))[0]).toMatchObject({ body: null });
      expect((await store.getTranscript("s1"))?.body).toBe(big);
      const key = String((await db.all("SELECT blob_key FROM zero_ha_thread_transcripts"))[0]!.blob_key);
      await store.putTranscript({ savedId: "s1", body: "{}" });
      expect(await blobs.get(key)).toBeNull();
      expect((await store.getTranscript("s1"))?.body).toBe("{}");
      await store.deleteTranscript("s1");
      expect(await store.getTranscript("s1")).toMatchObject({ deleted: true, body: "" });
      // A replica without the blob store says so instead of serving nothing.
      await store.putTranscript({ savedId: "s2", body: big });
      await expect(make().getTranscript("s2")).rejects.toThrow(/ZERO_HA_BLOB_DIR/);
    } finally { await db.close(); }
  });
});

describe("Thread routing", () => {
  const secret = randomBytes(32).toString("hex");
  const listen = (server: Server) => new Promise<string>(resolve => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  const stub = (where: ThreadLocation) => ({ owner: "replica-b", ttlMs: 15_000, locate: async () => where, locateSaved: async () => where, pull: async () => undefined });
  const call = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => new Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }>((resolve, reject) => {
    const req = request(url, { method: init.method ?? "GET", headers: init.headers }, res => { let body = ""; res.on("data", chunk => { body += chunk; }); res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body })); });
    req.on("error", reject); req.end(init.body);
  });

  it("names the Thread a console request is about", () => {
    expect(threadRouteTarget("/api/console/sessions/abc/messages", "POST")).toEqual({ kind: "thread", id: "abc" });
    expect(threadRouteTarget("/api/console/sessions/abc", "GET")).toEqual({ kind: "thread", id: "abc" });
    expect(threadRouteTarget("/api/console/sessions", "POST")).toBeNull();
    expect(threadRouteTarget("/api/console/saved/s1/resume", "POST")).toEqual({ kind: "saved", id: "s1" });
    expect(threadRouteTarget("/api/console/saved", "GET")).toEqual({ kind: "list" });
    expect(threadRouteTarget("/api/console/sentinels", "GET")).toBeNull();
    expect(parseReplicaUrl(" http://10.0.0.5:4321 ")).toBe("http://10.0.0.5:4321");
    expect(parseReplicaUrl(undefined)).toBeUndefined();
    expect(() => parseReplicaUrl("http://u:p@10.0.0.5")).toThrow();
    expect(() => parseReplicaUrl("http://10.0.0.5/path")).toThrow();
    // Lease rows name the owner's address; signed-in requests go only to siblings of this replica's own address.
    expect(isSiblingReplica("http://10.0.0.6:4321", "http://10.0.0.5:4321")).toBe(true);
    expect(isSiblingReplica("http://zero-1.zero.ns.svc.cluster.local:4321", "http://zero-0.zero.ns.svc.cluster.local:4321")).toBe(true);
    expect(isSiblingReplica("http://10.0.0.6:4321", undefined)).toBe(false);
    expect(isSiblingReplica("http://203.0.113.9:4321", "http://10.0.0.5:4321")).toBe(false);
    expect(isSiblingReplica("http://10.0.0.6:9999", "http://10.0.0.5:4321")).toBe(false);
    expect(isSiblingReplica("https://10.0.0.6:4321", "http://10.0.0.5:4321")).toBe(false);
    expect(isSiblingReplica("http://evil.example.com:4321", "http://zero-0.zero.ns.svc.cluster.local:4321")).toBe(false);
  });

  it("forwards a request to the live owner with the cluster secret, and the owner accepts it", async () => {
    const ownerRouter = new ThreadRouter({ replicator: stub({ kind: "local" }), secret });
    const seen: Array<{ method?: string; url?: string; forwarded: boolean; body: string; control?: string; host?: string }> = [];
    const owner = createServer((req, res) => {
      let body = ""; req.on("data", chunk => { body += chunk; });
      req.on("end", () => { seen.push({ method: req.method, url: req.url, forwarded: ownerRouter.isForwarded(req), body, control: req.headers["x-0-control-token"] as string | undefined, host: req.headers.host }); res.writeHead(202, { "Content-Type": "application/json" }); res.end("{\"ok\":true}"); });
    });
    const ownerUrl = await listen(owner);
    const router = new ThreadRouter({ replicator: stub({ kind: "remote", owner: "replica-a", ownerUrl }), secret, self: ownerUrl.replace("127.0.0.1", "127.0.0.2") });
    const front = createServer(async (req, res) => { if (!await router.route(req, res, new URL(req.url!, "http://front"))) { res.writeHead(404); res.end(); } });
    const frontUrl = await listen(front);
    try {
      const reply = await call(`${frontUrl}/api/console/sessions/t1/messages?x=1`, { method: "POST", headers: { "Content-Type": "application/json", "X-0-Control-Token": "front-token", Host: "console.example.com" }, body: "{\"text\":\"hi\"}" });
      expect(reply.status).toBe(202);
      expect(reply.body).toBe("{\"ok\":true}");
      expect(reply.headers[HA_OWNER_HEADER]).toBe("replica-a");
      expect(seen).toEqual([{ method: "POST", url: "/api/console/sessions/t1/messages?x=1", forwarded: true, body: "{\"text\":\"hi\"}", control: "front-token", host: "console.example.com" }]);
      // A client cannot claim to be a replica.
      const forged = await call(`${ownerUrl}/x`, { headers: { [HA_FORWARD_HEADER]: "0".repeat(64) } });
      expect(forged.status).toBe(202);
      expect(seen.at(-1)!.forwarded).toBe(false);
    } finally { owner.close(); front.close(); }
  });

  it("answers 421 with the owner when it cannot forward, and never forwards twice", async () => {
    const noUrl = new ThreadRouter({ replicator: stub({ kind: "remote", owner: "replica-a", ownerUrl: null }), secret });
    const once = new ThreadRouter({ replicator: stub({ kind: "remote", owner: "replica-a", ownerUrl: "http://127.0.0.1:9" }), secret, self: "http://127.0.0.2:9" });
    const outside = new ThreadRouter({ replicator: stub({ kind: "remote", owner: "replica-a", ownerUrl: "http://203.0.113.9:9" }), secret, self: "http://127.0.0.2:9" });
    const server = createServer(async (req, res) => {
      const router = req.url!.startsWith("/once") ? once : req.url!.startsWith("/outside") ? outside : noUrl;
      const url = new URL(req.url!.replace(/^\/(once|outside)/, ""), "http://front");
      if (!await router.route(req, res, url)) { res.writeHead(404); res.end(); }
    });
    const base = await listen(server);
    try {
      const refused = await call(`${base}/api/console/sessions/t1`);
      expect(refused.status).toBe(421);
      expect(refused.headers["retry-after"]).toBe("15");
      expect(JSON.parse(refused.body)).toMatchObject({ code: "thread_owned_elsewhere", owner: "replica-a" });
      const looped = await call(`${base}/once/api/console/sessions/t1`, { headers: { [HA_FORWARD_HEADER]: secret } });
      expect(looped.status).toBe(421);
      expect((await call(`${base}/outside/api/console/sessions/t1`)).status).toBe(421);
      expect((await call(`${base}/api/console/sentinels`)).status).toBe(404);
    } finally { server.close(); }
  });

  it("a Sentinel's standing Thread follows the same rule", async () => {
    const resume = async (id: string) => ({ id: `resumed-${id}` }) as never;
    await expect(reopenMission({ resume }, "home", stub({ kind: "remote", owner: "replica-a", ownerUrl: null }))).rejects.toBeInstanceOf(ThreadOwnedElsewhereError);
    expect(await reopenMission({ resume }, "home", stub({ kind: "local" }))).toEqual({ id: "home" });
    expect(await reopenMission({ resume }, "home", stub({ kind: "unknown" }))).toEqual({ id: "resumed-home" });
    expect(await reopenMission({ resume }, "home")).toEqual({ id: "resumed-home" });
  });
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("HA Threads across replicas (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });
  replicaSuite("Postgres", async count => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    const handles: NonNullable<Awaited<ReturnType<typeof openHaSessionStore>>>[] = [];
    for (let index = 0; index < count; index++) handles.push((await openHaSessionStore(env(), { schema }))!);
    return { stores: handles.map(handle => handle.threads), close: async () => { for (const handle of handles) await handle.store.close(); } };
  });
});
