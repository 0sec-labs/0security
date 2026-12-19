// The shared findings record (HA phase 4): the store contract, and two replicas that publish their own databases and
// read each other's findings. Runs on the in-memory store always and on PostgreSQL when ZERO_TEST_POSTGRES_URL is set.
import { createServer, request, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { MemoryFindingsRecordStore, RECORD_COPY_READ_ONLY, osecDB, type FindingsRecordStore } from "@0/engine/storage";
import type { Finding } from "@0/engine/shared";

// Licensed findings server, so triage writes history rows. Only the license answer is replaced.
vi.mock("./findings-server-bridge.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./findings-server-bridge.js")>()),
  hasFindingsServer: () => true,
  canReadFindingsServer: () => true,
}));

import { dropTestSchema, openHaFindingsRecord } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { findingsRecordContract, type FindingsRecordHarness } from "./web/__fixtures__/findings-record-contract.js";
import { FindingsRecordSync } from "./web/findings-record-sync.js";
import { NOT_SHARED_YET, configureSharedFindings, findingsServiceFor } from "./web/findings-service.js";
import { handleFindingFamilyRequest } from "./web/finding-family-routes.js";
import { handleFindingsIngest } from "./web/findings-ingest.js";
import { handleFindingsDeleteRequest, pruneFindingsServer } from "./web/findings-delete.js";
import { errorStatusCode, json } from "./web/dashboard-http.js";
import { closeSharedDbs } from "./web/shared-db.js";

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;
const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const memoryHarness = async (): Promise<FindingsRecordHarness> => ({
  open: async () => { const store = new MemoryFindingsRecordStore(); return { a: store, b: store, close: async () => undefined }; },
});
const postgresHarness = async (): Promise<FindingsRecordHarness> => ({
  open: async () => {
    const restore = applyTestLicense(["ha"]);
    const schema = `t_${randomBytes(6).toString("hex")}`;
    const a = (await openHaFindingsRecord(env(), { schema }))!;
    const b = (await openHaFindingsRecord(env(), { schema }))!;
    return { a: a.store, b: b.store, close: async () => { await a.close(); await b.close(); await dropTestSchema(env(), schema); restore(); } };
  },
});

findingsRecordContract("memory", memoryHarness);
findingsRecordContract("Postgres", postgresHarness, !POSTGRES_URL);

const finding = (id: string, fingerprint: string, extra: Partial<Finding> = {}): Finding => ({ id, templateId: "t", title: `Finding ${id}`, description: "Issue", severity: "high", category: "xss", status: "confirmed",
  timestamp: 1_800_000_000_000, fingerprint, evidence: { request: "GET /", response: "200", analysis: "ok" }, ...extra } as Finding);

interface Replica { dir: string; dbPath: string; runPath: string; sync: FindingsRecordSync }

function replica(store: FindingsRecordStore, name: string): Replica {
  const dir = mkdtempSync(join(tmpdir(), `0-ha-findings-${name}-`));
  const dbPath = join(dir, "data.db");
  const runPath = join(dir, "runs", "r1", "state.db");
  mkdirSync(join(dir, "runs", "r1"), { recursive: true });
  const sync = new FindingsRecordSync({ store, copyPath: join(dir, "ha-findings-record.db"), localPaths: () => [dbPath, runPath] });
  cleanups.push(async () => { await sync.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, dbPath, runPath, sync };
}

function scan(path: string, scanId: string, findings: Finding[]): void {
  const db = new osecDB(path);
  try { db.createScan({ target: "https://app.example", depth: "quick", format: "json" }, scanId); for (const item of findings) db.saveFinding(scanId, item); db.completeScan(scanId, {}); } finally { db.close(); }
}

/** Replica B's routes for one finding family, served over HTTP as the console calls them. */
async function serveFamilyRoutes(): Promise<{ call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }>; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      try {
        const family = /^\/api\/finding-family\/([^/]+)(?:\/(triage|workflow))?$/.exec(url.pathname);
        if (family) { await handleFindingFamilyRequest(req, res, decodeURIComponent(family[1]!), family[2] as "triage" | undefined, undefined, "control", undefined, { engineRequest: false, userId: "user-b" }); return; }
        json(res, 404, { error: "not found" });
      } catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : String(error) }); }
    })();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  return {
    call: (method, path, body) => new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request({ host: "127.0.0.1", port, path, method, headers: { "x-0-control-token": "control", ...(payload ? { "Content-Type": "application/json" } : {}) } }, res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(chunk as Buffer));
        res.on("end", () => { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null }); });
      });
      req.on("error", reject);
      req.end(payload);
    }),
    close: () => new Promise(done => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

const stores: Array<[string, () => Promise<{ a: FindingsRecordStore; b: FindingsRecordStore; close(): Promise<void> }>, boolean]> = [
  ["memory", async () => (await memoryHarness()).open(), false],
  ["Postgres", async () => (await postgresHarness()).open(), !POSTGRES_URL],
];

describe.each(stores)("two replicas on one findings record (%s)", (_name, open, skip) => {
  afterEach(() => { configureSharedFindings(undefined); closeSharedDbs(); });

  it.skipIf(skip)("a scan on replica A is listed, opened and triaged on replica B, and A's next scan keeps the decision", async () => {
    const stores = await open();
    cleanups.push(() => stores.close());
    const a = replica(stores.a, "a");
    const b = replica(stores.b, "b");
    scan(a.dbPath, "scan-a1", [finding("f1", "fp-1"), finding("f2", "fp-2", { severity: "critical" })]);
    scan(a.runPath, "run-a1", [finding("r1", "fp-run", { severity: "low" })]);
    await a.sync.sync();

    configureSharedFindings(b.sync);
    const listed = await findingsServiceFor(undefined).list();
    expect(listed.families.map(family => family.key).sort()).toEqual(["fp-1", "fp-2", "fp-run"]);
    expect(listed.families[0]!.key).toBe("fp-2");
    expect(listed.scans.map(item => item.id).sort()).toEqual(["run-a1", "scan-a1"]);

    const routes = await serveFamilyRoutes();
    try {
      const detail = await routes.call("GET", "/api/finding-family/fp-1");
      expect(detail.status).toBe(200);
      expect(detail.json.latest).toMatchObject({ id: "f1", title: "Finding f1" });
      expect((await routes.call("POST", "/api/finding-family/fp-1/triage", { triageStatus: "suppressed", triageNote: "Test fixture only" })).status).toBe(200);
      expect((await routes.call("GET", "/api/finding-family/fp-1")).json.latest).toMatchObject({ triageStatus: "suppressed", workflowStatus: "cancelled" });
    } finally { await routes.close(); }

    // A still holds "new" for fp-1 in its own database. A rescan and an edit there must not undo B's decision.
    scan(a.dbPath, "scan-a2", [finding("f3", "fp-1", { timestamp: 1_800_000_009_000 })]);
    const local = new osecDB(a.dbPath);
    try { local.updateFindingStatus("f1", "scored"); expect(local.getFinding("f3")?.triageStatus).toBe("new"); } finally { local.close(); }
    await a.sync.sync();
    await b.sync.sync();
    const copy = new osecDB(b.sync.copyPath, { readOnly: true });
    try {
      expect(copy.getFinding("f1")).toMatchObject({ status: "scored", triageStatus: "suppressed" });
      expect(copy.getFinding("f3")).toMatchObject({ triageStatus: "suppressed", triageNote: "Test fixture only" });
      expect(copy.listFindingHistory("fp-1")).toEqual([expect.objectContaining({ actor: "user-b", action: "suppress", prevState: "new", newState: "suppressed" })]);
    } finally { copy.close(); }

    // A reads the shared decision from its own copy.
    await a.sync.pull();
    const copyA = new osecDB(a.sync.copyPath, { readOnly: true });
    try { expect(copyA.getLatestFindingByFingerprint("fp-1")).toMatchObject({ id: "f3", triageStatus: "suppressed" }); } finally { copyA.close(); }
  });

  it.skipIf(skip)("concurrent triage of one finding from both replicas ends in one decision on both, with every change in the history", async () => {
    const stores = await open();
    cleanups.push(() => stores.close());
    const a = replica(stores.a, "a");
    const b = replica(stores.b, "b");
    scan(a.dbPath, "scan-1", [finding("f1", "fp")]);
    scan(b.dbPath, "scan-2", [finding("f2", "fp", { timestamp: 1_800_000_001_000 })]);
    await Promise.all([a.sync.sync(), b.sync.sync()]);
    const decide = (store: FindingsRecordStore, status: "accepted" | "suppressed", actor: string) => store.triageFamily({
      fingerprint: "fp", triageStatus: status, triageNote: actor,
      history: ({ before }) => ({ actor, action: status === "accepted" ? "accept" : "suppress", prevState: String(before.triageStatus), newState: status }),
    });
    await Promise.all(Array.from({ length: 8 }, (_, index) => index % 2 ? decide(stores.a, "accepted", `a${index}`) : decide(stores.b, "suppressed", `b${index}`)));
    await Promise.all([a.sync.sync(), b.sync.sync()]);
    const read = (path: string) => { const db = new osecDB(path, { readOnly: true }); try { return { rows: db.getRelatedFindings("fp"), history: db.listFindingHistory("fp") }; } finally { db.close(); } };
    const onA = read(a.sync.copyPath);
    const onB = read(b.sync.copyPath);
    expect(onA.rows.map(row => row.id).sort()).toEqual(["f1", "f2"]);
    expect(new Set([...onA.rows, ...onB.rows].map(row => `${row.triageStatus}:${row.triageNote}`)).size).toBe(1);
    expect(onA.history).toHaveLength(8);
    expect(onB.history.map(row => row.id).sort()).toEqual(onA.history.map(row => row.id).sort());
    expect(onA.history.filter(row => row.prevState === "new")).toHaveLength(1);
  });

  it.skipIf(skip)("changes that would stay on one replica are refused, never written locally", async () => {
    const stores = await open();
    cleanups.push(() => stores.close());
    const b = replica(stores.b, "b");
    scan(b.dbPath, "scan-1", [finding("f1", "fp")]);
    await b.sync.sync();
    configureSharedFindings(b.sync);
    const ingest = Object.assign([] as never, { method: "POST", headers: {} });
    await expect(handleFindingsIngest(ingest, new URL("http://localhost/api/v1/findings/ingest?repo=acme/app"), { name: "ci" }, undefined)).rejects.toMatchObject({ message: NOT_SHARED_YET, statusCode: 409 });
    await expect(handleFindingsDeleteRequest(new URL("http://localhost/api/findings/f1"), { kind: "finding", id: "f1" }, { dbPath: undefined, account: null, actor: "owner" })).rejects.toMatchObject({ statusCode: 409 });
    await expect(pruneFindingsServer(undefined, 30, Date.now())).rejects.toMatchObject({ statusCode: 409 });
    // A route that was not moved and writes through the view fails loudly instead of changing only this copy.
    const source = await findingsServiceFor(undefined).sourceOfFinding("f1");
    await expect(source!.withDatabase("write", db => db.setFindingScope("f1", { scope: "in-scope", reason: "listed", source: "test" }))).rejects.toThrow(RECORD_COPY_READ_ONLY);
  });
});
