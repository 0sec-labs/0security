// The shared findings record (HA phase 4): the store contract, and two replicas that publish their own databases and
// read each other's findings. Runs on the in-memory store always and on PostgreSQL when ZERO_TEST_POSTGRES_URL is set.
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { MemoryFindingsRecordStore, RECORD_COPY_READ_ONLY, osecDB, resetOsecDatabase, type FindingsRecordStore } from "@0/engine/storage";
import type { Finding } from "@0/engine/shared";

// Licensed findings server, so triage writes history rows. Only the license answer is replaced.
vi.mock("./findings-server-bridge.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./findings-server-bridge.js")>()),
  hasFindingsServer: () => true,
  canReadFindingsServer: () => true,
}));

// Commands on a replica's host open the shared record through the bridge; a test hands them its store instead.
let commandStore: FindingsRecordStore | undefined;
vi.mock("./ha-bridge.js", async importOriginal => {
  const bridge = await importOriginal<typeof import("./ha-bridge.js")>();
  return {
    ...bridge,
    openHaFindingsRecord: (env?: NodeJS.ProcessEnv, options?: { schema?: string }) => commandStore
      ? Promise.resolve({ store: commandStore, label: "test", migrated: [], close: async () => undefined })
      : bridge.openHaFindingsRecord(env, options),
  };
});

import { dropTestSchema, openHaFindingsRecord } from "./ha-bridge.js";
import { defaultVerifyDeps } from "./commands/verify.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { findingsRecordContract, type FindingsRecordHarness } from "./web/__fixtures__/findings-record-contract.js";
import { FindingsRecordSync } from "./web/findings-record-sync.js";
import { configureSharedFindings, findingsServiceFor } from "./web/findings-service.js";
import { handleFindingImpactOnRecord } from "./web/finding-impact.js";
import { FindingsReadApi } from "./web/findings-read-api.js";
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
  const sync = new FindingsRecordSync({ store, copyPath: join(dir, "ha-findings-record.db"), localPaths: () => [dbPath, runPath], mainPath: dbPath });
  cleanups.push(async () => { await sync.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, dbPath, runPath, sync };
}

/** The same replica after a restart: a new sync on the same files, which publishes everything its databases hold. */
function restart(store: FindingsRecordStore, previous: Replica): Replica {
  const sync = new FindingsRecordSync({ store, copyPath: previous.sync.copyPath, localPaths: () => [previous.dbPath, previous.runPath], mainPath: previous.dbPath });
  cleanups.push(() => sync.stop());
  return { ...previous, sync };
}

function read<T>(path: string, fn: (db: osecDB) => T): T {
  const db = new osecDB(path, { readOnly: true });
  try { return fn(db); } finally { db.close(); }
}

/** An upload as a CI job sends it. */
function upload(body: unknown): IncomingMessage {
  const text = JSON.stringify(body);
  return Object.assign(Readable.from([Buffer.from(text)]), { method: "POST", headers: { "content-length": String(Buffer.byteLength(text)) } }) as unknown as IncomingMessage;
}
const ingestUrl = (repo: string) => new URL(`http://localhost/api/v1/findings/ingest?repo=${repo}&source=ci`);
const uploaded = (title: string, severity = "high") => ({ findings: [{ title, severity, templateId: "rule", evidence: { request: `src/${title}.ts:1` } }] });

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

  it.skipIf(skip)("uploads from two replicas at once are stored once, and a known finding is recognised on the other replica", async () => {
    const stores = await open();
    cleanups.push(() => stores.close());
    const a = replica(stores.a, "a");
    const b = replica(stores.b, "b");
    configureSharedFindings(b.sync);
    const body = uploaded("sqli");
    const replies = await Promise.all([
      handleFindingsIngest(upload(body), ingestUrl("acme/app"), { name: "ci" }, a.dbPath),
      handleFindingsIngest(upload(body), ingestUrl("acme/app"), { name: "ci" }, b.dbPath),
    ]);
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 201]);
    // A different upload naming the same finding: known in this repository, so only its last-seen time moves.
    const second = await handleFindingsIngest(upload({ findings: [...body.findings, ...uploaded("xss", "low").findings] }), ingestUrl("acme/app"), { name: "ci" }, b.dbPath);
    expect(second.data).toMatchObject({ created: 1, known: 1 });
    await a.sync.sync();
    await b.sync.sync();
    for (const copy of [a.sync.copyPath, b.sync.copyPath, a.sync.mainCopyPath]) {
      expect(read(copy, db => db.listOrgFindings().map(row => row.title).sort())).toEqual(["sqli", "xss"]);
    }
    // Nothing was written to either replica's own database.
    expect([existsSync(a.dbPath), existsSync(b.dbPath)]).toEqual([false, false]);
  });

  it.skipIf(skip)("a delete on one replica holds when the replica that holds the rows publishes them again; retention too", async () => {
    const stores = await open();
    cleanups.push(() => stores.close());
    let a = replica(stores.a, "a");
    const b = replica(stores.b, "b");
    // Replica A stored uploads in its own database before it joined (one server, then replicas).
    const local = new osecDB(a.dbPath);
    const fp = (name: string) => `fx:${name.padEnd(32, "0")}`;
    try {
      local.ingestFindings({ scanId: "fx-old", digest: "old", repo: "acme/app", source: "ci", actor: "key:ci", format: "findings-json",
        findings: [finding("fx-1", fp("one")), finding("fx-2", fp("two"), { timestamp: 1_000 }), finding("fx-3", fp("three"))] });
    } finally { local.close(); }
    await a.sync.sync();
    configureSharedFindings(b.sync);
    const deleted = await handleFindingsDeleteRequest(new URL("http://localhost/api/findings/fx-1"), { kind: "finding", id: "fx-1" }, { dbPath: b.dbPath, account: null, actor: "owner" });
    expect(deleted).toMatchObject({ status: 200, data: { deleted: { fingerprint: fp("one"), findings: 1 } } });
    // Retention on B: the family last seen long ago goes.
    expect(await pruneFindingsServer(b.dbPath, 30, 1_000_000)).toMatchObject({ findings: 1, families: 1 });
    // A restarts and publishes everything its database still holds.
    a = restart(stores.a, a);
    await a.sync.sync();
    await b.sync.sync();
    for (const copy of [a.sync.copyPath, b.sync.copyPath]) {
      expect(read(copy, db => db.listOrgFindings().map(row => row.id))).toEqual(["fx-3"]);
      expect(read(copy, db => [db.getFinding("fx-1"), db.getFinding("fx-2")])).toEqual([undefined, undefined]);
    }
    // A finding that is not there, or not an ingested one, is a 404 as on one server.
    await expect(handleFindingsDeleteRequest(new URL("http://localhost/api/findings/fx-1"), { kind: "finding", id: "fx-1" }, { dbPath: b.dbPath, account: null, actor: "owner" })).rejects.toMatchObject({ statusCode: 404 });
    // The whole repository: its findings and its upload record.
    const repo = await handleFindingsDeleteRequest(new URL("http://localhost/api/findings?repo=acme/app"), { kind: "repo" }, { dbPath: b.dbPath, account: null, actor: "owner" });
    expect(repo.data).toMatchObject({ deleted: { findings: 1, uploads: 1 } });
    await a.sync.sync();
    expect(read(a.sync.copyPath, db => [db.listOrgFindings(), db.getScan("fx-old")])).toEqual([[], undefined]);
  });

  it.skipIf(skip)("an impact assessment made on replica B for replica A's finding is shared, and A's later changes keep it", async () => {
    const stores = await open();
    cleanups.push(() => stores.close());
    const a = replica(stores.a, "a");
    const b = replica(stores.b, "b");
    scan(a.dbPath, "scan-a1", [finding("f1", "fp-1")]);
    await a.sync.sync();
    const assessment = { reachability_tier: "remote-unauth", blast_radius: "Customer records", weaponizability: "info-leak", business_impact: "headline", rationale: "Customer records" };
    const path = "/api/findings/f1/impact-assessment";
    const result = await handleFindingImpactOnRecord(path, "POST", assessment, stores.b);
    expect(result).toMatchObject({ status: 200 });
    expect(await handleFindingImpactOnRecord("/api/findings/nope/impact-assessment", "POST", assessment, stores.b)).toMatchObject({ status: 404 });
    const local = new osecDB(a.dbPath);
    try { local.updateFindingStatus("f1", "verified"); } finally { local.close(); }
    await a.sync.sync();
    await b.sync.sync();
    const row = read(b.sync.copyPath, db => db.getFinding("f1"));
    expect(row).toMatchObject({ status: "verified" });
    expect(JSON.parse(String(row?.impactAssessment))).toMatchObject({ business_impact: "headline", assessment_source: "provided" });
    expect(read(a.sync.copyPath, db => db.getFinding("f1")?.impactAssessment)).toBe(row?.impactAssessment);
    // Clearing it is shared the same way.
    expect(await handleFindingImpactOnRecord(path, "DELETE", undefined, stores.a)).toMatchObject({ status: 200 });
    await b.sync.pull();
    expect(read(b.sync.copyPath, db => db.getFinding("f1")?.impactAssessment)).toBeNull();
  });

  it.skipIf(skip)("verification run on replica B's host is stored on the record for replica A's finding", async () => {
    const stores = await open();
    cleanups.push(() => stores.close());
    const a = replica(stores.a, "a");
    const b = replica(stores.b, "b");
    scan(a.dbPath, "scan-a1", [finding("f1", "fp-1", { severity: "low" })]);
    await a.sync.sync();
    await b.sync.sync();
    // B's host: the shared database is named in the environment and B's main database sits next to its read copy.
    vi.stubEnv("ZERO_HA_DATABASE_URL", "postgres://db.internal:5432/zero?sslmode=require");
    vi.stubEnv("ZERO_DB_PATH", b.dbPath);
    commandStore = stores.b;
    try {
      const candidate = defaultVerifyDeps.loadCandidates(undefined).find(row => row.id === "f1")!;
      expect(candidate.dbPath).toBe(b.sync.copyPath);
      const verdict = { verdict: "false-positive" as const, reasoning: "Guarded.", control: "guard.ts:2", confidence: "high" as const, claimMatchesCode: true, verifiedAt: "2026-12-19T00:00:00Z" };
      expect(await defaultVerifyDeps.saveAndSuppress!(candidate, verdict, "Pinned control", () => true)).toBeUndefined();
    } finally {
      commandStore = undefined;
      vi.unstubAllEnvs();
    }
    await a.sync.sync();
    const onA = read(a.sync.copyPath, db => ({ row: db.getFinding("f1"), verification: db.getFindingModelVerification("f1") }));
    expect(onA.row).toMatchObject({ triageStatus: "suppressed" });
    expect(onA.verification).toMatchObject({ verdict: "false-positive", applied: true });
    // B's own databases were not written.
    expect(existsSync(b.dbPath)).toBe(false);
  });

  it.skipIf(skip)("local deletes, a reset database and a removed run database leave the record", async () => {
    const stores = await open();
    cleanups.push(() => stores.close());
    let a = replica(stores.a, "a");
    const b = replica(stores.b, "b");
    scan(a.dbPath, "scan-1", [finding("f1", "fp-1")]);
    scan(a.dbPath, "scan-2", [finding("f2", "fp-2")]);
    scan(a.runPath, "run-1", [finding("r1", "fp-run")]);
    await a.sync.sync();
    await b.sync.pull();
    expect(read(b.sync.copyPath, db => db.listFindings().map(row => row.id).sort())).toEqual(["f1", "f2", "r1"]);
    // A scan deleted on A, with its findings, events and its case once no scan of the target is left.
    const local = new osecDB(a.dbPath);
    try { expect(local.deleteScan("scan-1")).toBe(true); } finally { local.close(); }
    await a.sync.sync();
    await b.sync.pull();
    expect(read(b.sync.copyPath, db => [db.getScan("scan-1"), db.getFinding("f1"), db.listFindings().map(row => row.id).sort()])).toEqual([undefined, undefined, ["f2", "r1"]]);
    // A's main database is reset while A is down, then holds one new scan.
    await a.sync.stop();
    resetOsecDatabase(a.dbPath);
    scan(a.dbPath, "scan-3", [finding("f3", "fp-3")]);
    a = restart(stores.a, a);
    await a.sync.sync();
    await b.sync.pull();
    expect(read(b.sync.copyPath, db => db.listFindings().map(row => row.id).sort())).toEqual(["f3", "r1"]);
    // The run database is removed.
    rmSync(join(a.dir, "runs"), { recursive: true, force: true });
    await a.sync.sync();
    await b.sync.pull();
    expect(read(b.sync.copyPath, db => db.listFindings().map(row => row.id))).toEqual(["f3"]);
    expect(read(b.sync.copyPath, db => db.listCases().map(row => row.id))).toEqual(["case:https%3A%2F%2Fapp.example"]);
  });

  it.skipIf(skip)("scan events, cases and work items agree on both replicas; the findings API reads main databases only", async () => {
    const stores = await open();
    cleanups.push(() => stores.close());
    const a = replica(stores.a, "a");
    const b = replica(stores.b, "b");
    scan(a.dbPath, "scan-a", [finding("f1", "fp-1")]);
    scan(a.runPath, "run-a", [finding("r1", "fp-run")]);
    const local = new osecDB(a.dbPath);
    try {
      local.logEvent({ scanId: "scan-a", stage: "attack", eventType: "probe_sent", findingId: "f1", payload: { n: 1 }, timestamp: 1_800_000_000_500 });
      local.transitionCaseWorkItem("scan-a", "poc_build", "in_progress", { owner: "agent-a" });
    } finally { local.close(); }
    scan(b.dbPath, "scan-b", [finding("f2", "fp-2")]);
    await a.sync.sync();
    await b.sync.sync();
    await a.sync.pull();
    const view = (db: osecDB) => ({
      cases: db.listCases().map(row => `${row.id}:${row.latestScanId}`).sort(),
      work: db.listWorkItems({ limit: 5000 }).map(row => `${row.id}:${row.status}`).sort(),
      events: db.listRecentEvents(100).map(row => `${row.id}`).sort(),
    });
    const onA = read(a.sync.mainCopyPath, view);
    const onB = read(b.sync.mainCopyPath, view);
    expect(onA).toEqual(onB);
    expect(onB.work).toContain("case:https%3A%2F%2Fapp.example:poc_build:in_progress");
    expect(onB.events.length).toBeGreaterThan(0);
    // What one server would show: A's and B's main databases together.
    const single = read(a.dbPath, view);
    for (const event of single.events) expect(onB.events).toContain(event);
    // The findings API on any replica: main databases only, as one server reads its main database.
    const api = new FindingsReadApi({ workspaceId: "w", dbPath: b.sync.mainCopyPath });
    expect(api.list(new URLSearchParams()).findings.map(item => item.finding.id).sort()).toEqual(["f1", "f2"]);
    expect(read(b.sync.copyPath, db => db.listFindings().map(row => row.id).sort())).toEqual(["f1", "f2", "r1"]);
    // The read copies refuse every other writer.
    const source = await (async () => { configureSharedFindings(b.sync); return findingsServiceFor(undefined).sourceOfFinding("f1"); })();
    await expect(source!.withDatabase("write", db => db.setFindingScope("f1", { scope: "in-scope", reason: "listed", source: "test" }))).rejects.toThrow(RECORD_COPY_READ_ONLY);
  });
});
