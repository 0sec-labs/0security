// The audit sink with several replicas on one shared audit log (docs/design/ha-server.md, Phase 5): only the leader
// sends, and a new leader continues at the place the last one saved in the shared database, so each event reaches the
// collector once across a handover. Runs on a shared SQLite audit log, and on PostgreSQL when ZERO_TEST_POSTGRES_URL is set.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { SqliteAuditLogStore, closeAuditLog, type AuditLogStore, type AuditSink, type AuditSinkCursor } from "@0/engine/storage";
import { startAuditPush } from "./audit-push.js";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";

const sinks: AuditSink[] = [];
const servers: Server[] = [];
const dirs: string[] = [];
const restores: Array<() => void> = [];
afterEach(async () => {
  for (const sink of sinks.splice(0)) await sink.stop();
  for (const server of servers.splice(0)) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
  closeAuditLog();
});
afterAll(() => {
  for (const restore of restores.splice(0)) restore();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function collector() {
  const subjects: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c as Buffer));
    req.on("end", () => {
      for (const line of Buffer.concat(chunks).toString("utf8").trim().split("\n")) if (line) subjects.push(String(JSON.parse(line).subject));
      res.statusCode = 200; res.end();
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  return { url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/ingest`, subjects };
}

interface Shared { stores: [AuditLogStore, AuditLogStore]; cursor: () => AuditSinkCursor; close(): Promise<void> }

function sinkSuite(name: string, open: () => Promise<Shared>) {
  describe(`audit sink on two replicas: ${name}`, () => {
    async function pair(options: { shared: boolean }) {
      restores.push(applyTestLicense(["siem-push"]));
      const shared = await open();
      const c = await collector();
      let leader: "a" | "b" = "a";
      const sink = (index: 0 | 1, id: "a" | "b") => {
        const started = startAuditPush({
          env: { ZERO_AUDIT_SINK_URL: c.url }, getDbPath: () => undefined, intervalMs: 3_600_000, refusal: () => null, warn: () => undefined,
          ...(options.shared ? { shared: { store: shared.stores[index], mayRun: () => leader === id, cursor: shared.cursor() } } : { }),
        })!;
        sinks.push(started);
        return started;
      };
      // Without the shared option each replica reads the same log by itself, as two single servers would.
      const a = options.shared ? sink(0, "a") : startUnshared(shared.stores[0], c.url);
      const b = options.shared ? sink(1, "b") : startUnshared(shared.stores[1], c.url);
      return { a, b, c, write: async (subject: string) => shared.stores[0].append({ actor: "test", action: "settings.update", subject }), lead: (id: "a" | "b") => { leader = id; }, close: shared.close };
    }
    function startUnshared(store: AuditLogStore, url: string) {
      const started = startAuditPush({ env: { ZERO_AUDIT_SINK_URL: url }, getDbPath: () => undefined, intervalMs: 3_600_000, refusal: () => null, warn: () => undefined,
        shared: { store, mayRun: () => true, cursor: { load: async () => null, save: async () => undefined } } })!;
      sinks.push(started);
      return started;
    }

    it("only the leader sends, and the next leader neither repeats nor skips events", async () => {
      const p = await pair({ shared: true });
      try {
        await p.a.poll(); await p.b.poll(); // the first sender takes its place: after the newest event
        await p.write("e1"); await p.write("e2");
        await p.a.poll(); await p.b.poll();
        expect(p.c.subjects).toEqual(["e1", "e2"]);
        p.lead("b");
        await p.write("e3"); await p.write("e4");
        await p.a.poll(); await p.b.poll();
        expect(p.c.subjects).toEqual(["e1", "e2", "e3", "e4"]);
        p.lead("a");
        await p.write("e5");
        await p.b.poll(); await p.a.poll();
        expect(p.c.subjects).toEqual(["e1", "e2", "e3", "e4", "e5"]);
      } finally { await p.close(); }
    });

    it("without the leader gate and shared place both replicas send every event", async () => {
      const p = await pair({ shared: false });
      try {
        await p.a.poll(); await p.b.poll();
        await p.write("e1");
        await p.a.poll(); await p.b.poll();
        expect(p.c.subjects).toEqual(["e1", "e1"]);
      } finally { await p.close(); }
    });
  });
}

sinkSuite("shared SQLite audit log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-ha-audit-sink-"));
  dirs.push(dir);
  const dbPath = join(dir, "audit.db");
  let place: number | null = null;
  return {
    stores: [new SqliteAuditLogStore({ dbPath }), new SqliteAuditLogStore({ dbPath })],
    cursor: () => ({ load: async () => place, save: async id => { place = id; } }),
    close: async () => undefined,
  };
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("audit sink on PostgreSQL (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => { for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema); });
  sinkSuite("Postgres", async () => {
    restores.push(applyTestLicense(["ha", "siem-push"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    const a = (await openHaSessionStore(env(), { schema }))!;
    const b = (await openHaSessionStore(env(), { schema }))!;
    let turn = 0;
    return {
      stores: [a.audit, b.audit],
      // Each replica reads and writes the place through its own connection pool.
      cursor: () => { const handle = turn++ % 2 === 0 ? a : b; return { load: () => handle.cursors.load("audit-sink"), save: id => handle.cursors.save("audit-sink", id) }; },
      close: async () => { await a.store.close(); await b.store.close(); },
    };
  });
});
