// Finding edits from commands on a server replica's host: triage and variant hunts read the shared record's copy and
// write the record, so the other replica sees them. Runs on the in-memory record always and on PostgreSQL when
// ZERO_TEST_POSTGRES_URL is set.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Command } from "commander";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { MemoryFindingsRecordStore, osecDB, type FindingsRecordStore } from "@0/engine/storage";
import type { Finding } from "@0/engine/shared";

// Commands on a replica's host open the shared record through the bridge; a test hands them its store instead.
// The shared audit log is captured the same way.
let commandStore: FindingsRecordStore | undefined;
const sharedAudit: Array<{ action?: string; subject?: string }> = [];
vi.mock("./ha-bridge.js", async importOriginal => {
  const bridge = await importOriginal<typeof import("./ha-bridge.js")>();
  return {
    ...bridge,
    openHaFindingsRecord: (env?: NodeJS.ProcessEnv, options?: { schema?: string }) => commandStore
      ? Promise.resolve({ store: commandStore, label: "test", migrated: [], close: async () => undefined })
      : bridge.openHaFindingsRecord(env, options),
    openHaSessionStore: (env?: NodeJS.ProcessEnv, options?: { schema?: string }) => commandStore
      ? Promise.resolve({ audit: { append: async (event: { action?: string; subject?: string }) => { sharedAudit.push(event); } }, store: { close: async () => undefined } })
      : bridge.openHaSessionStore(env, options),
  };
});

import { dropTestSchema, openHaFindingsRecord } from "./ha-bridge.js";
import { refuseReplicaLocalWrite } from "./ha-finding-edits.js";
import { registerFindingsCommand } from "./commands/findings.js";
import { defaultVariantDeps, defaultVariantStore } from "./commands/variants.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { FindingsRecordSync } from "./web/findings-record-sync.js";
import { closeSharedDbs } from "./web/shared-db.js";

const replicaEnv = { ZERO_HA_DATABASE_URL: "postgres://zero@127.0.0.1:5432/zero" } as NodeJS.ProcessEnv;

describe("refuseReplicaLocalWrite", () => {
  it("refuses a host-only findings write on a server replica's host", () => {
    expect(() => refuseReplicaLocalWrite("Triage from the CLI", undefined, replicaEnv)).toThrow(/server replica with a shared database.*console or through the findings API/);
  });

  it("allows it with no shared database, or with a database named on purpose", () => {
    expect(() => refuseReplicaLocalWrite("Triage from the CLI", undefined, {})).not.toThrow();
    expect(() => refuseReplicaLocalWrite("Triage from the CLI", "/tmp/one.db", replicaEnv)).not.toThrow();
  });
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;
const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const finding = (id: string, fingerprint: string, extra: Partial<Finding> = {}): Finding => ({ id, templateId: "t", title: `Finding ${id}`, description: "Issue", severity: "high", category: "sql-injection", status: "confirmed",
  timestamp: 1_800_000_000_000, fingerprint, evidence: { request: "src/db.ts:10", response: "200", analysis: "ok" }, reviewAnnotation: { path: "src/db.ts", startLine: 10 }, ...extra } as Finding);

interface Replica { dir: string; dbPath: string; sync: FindingsRecordSync }
function replica(store: FindingsRecordStore, name: string): Replica {
  const dir = mkdtempSync(join(tmpdir(), `0-ha-edits-${name}-`));
  const dbPath = join(dir, "data.db");
  mkdirSync(join(dir, "runs"), { recursive: true });
  const sync = new FindingsRecordSync({ store, copyPath: join(dir, "ha-findings-record.db"), localPaths: () => [dbPath], mainPath: dbPath });
  cleanups.push(async () => { await sync.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, dbPath, sync };
}
function read<T>(path: string, fn: (db: osecDB) => T): T {
  const db = new osecDB(path, { readOnly: true });
  try { return fn(db); } finally { db.close(); }
}

const stores: Array<[string, () => Promise<{ a: FindingsRecordStore; b: FindingsRecordStore; close(): Promise<void> }>, boolean]> = [
  ["memory", async () => { const store = new MemoryFindingsRecordStore(); return { a: store, b: store, close: async () => undefined }; }, false],
  ["Postgres", async () => {
    const restore = applyTestLicense(["ha"]);
    const env = { ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! };
    const schema = `t_${randomBytes(6).toString("hex")}`;
    const a = (await openHaFindingsRecord(env, { schema }))!;
    const b = (await openHaFindingsRecord(env, { schema }))!;
    return { a: a.store, b: b.store, close: async () => { await a.close(); await b.close(); await dropTestSchema(env, schema); restore(); } };
  }, !POSTGRES_URL],
];

describe.each(stores)("CLI edits on replica B's host for replica A's finding (%s)", (_name, open, skip) => {
  afterEach(() => { commandStore = undefined; vi.unstubAllEnvs(); closeSharedDbs(); });

  /** A scanned f1 and published it; B pulled it into its copy. The environment is now B's host. */
  async function onBsHost(): Promise<{ a: Replica; b: Replica }> {
    const stores = await open();
    cleanups.push(() => stores.close());
    const a = replica(stores.a, "a");
    const b = replica(stores.b, "b");
    const db = new osecDB(a.dbPath);
    try { db.createScan({ target: "https://app.example", depth: "quick", format: "json" }, "scan-a1"); db.saveFinding("scan-a1", finding("f1", "fp-1")); db.saveFinding("scan-a1", finding("f2", "fp-1", { timestamp: 1_800_000_001_000 })); db.completeScan("scan-a1", {}); }
    finally { db.close(); }
    await a.sync.sync();
    await b.sync.sync();
    vi.stubEnv("ZERO_HA_DATABASE_URL", "postgres://db.internal:5432/zero?sslmode=require");
    vi.stubEnv("ZERO_DB_PATH", b.dbPath);
    commandStore = stores.b;
    return { a, b };
  }

  it.skipIf(skip)("findings suppress on B's host suppresses A's family on the record", async () => {
    const { a, b } = await onBsHost();
    const program = new Command().exitOverride();
    registerFindingsCommand(program);
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
    try { await program.parseAsync(["node", "0", "findings", "suppress", "f1", "--note", "Test fixture only"]); }
    finally { log.mockRestore(); }
    expect(lines.join("\n")).toMatch(/Updated.*2.*findings in family/);
    await a.sync.sync();
    expect(read(a.sync.copyPath, db => db.getRelatedFindings("fp-1").map(row => `${row.id}:${row.triageStatus}:${row.triageNote}`).sort()))
      .toEqual(["f1:suppressed:Test fixture only", "f2:suppressed:Test fixture only"]);
    // A publishing its own database again keeps the decision: triage belongs to the record.
    await a.sync.sync();
    expect(read(a.sync.copyPath, db => db.getFinding("f1")?.triageStatus)).toBe("suppressed");
    // The audit event went to the shared log, and B's own databases were not written.
    expect(sharedAudit.splice(0)).toEqual([expect.objectContaining({ action: "finding.triage.suppressed" })]);
    expect(existsSync(b.dbPath)).toBe(false);
  });

  it.skipIf(skip)("a variant hunt on B's host stores the root cause and variants on the record, and marks one fixed pending merge", async () => {
    const { a, b } = await onBsHost();
    const parent = defaultVariantDeps.loadParent("f1", undefined);
    expect(parent.dbPath).toBe(b.sync.copyPath);
    const store = defaultVariantStore(() => 1_800_000_005_000);
    const rootCause = { bugClass: "SQL injection", unsafePattern: { sink: "db.query", source: "request query" }, missingGuard: "parameters", designOrigin: "the data layer" };
    await store.saveRootCause(parent, rootCause);
    const id = await store.saveVariant(parent, { title: "Same query in reports", severity: "critical", path: "src/reports.ts", startLine: 42, description: "String concatenation", evidence: "db.query(`... ${q}`)" }, rootCause);
    // Saving the same site again updates it rather than adding a second row.
    expect(await store.saveVariant(parent, { title: "Same query in reports", severity: "high", path: "src/reports.ts", startLine: 42, description: "String concatenation", evidence: "db.query(`... ${q}`)" }, rootCause)).toBe(id);

    await a.sync.sync();
    const onA = read(a.sync.copyPath, db => ({ cause: db.getFindingRootCause("f1"), variants: db.listVariantsOf("f1") }));
    expect(onA.cause).toEqual(rootCause);
    expect(onA.variants.map(row => ({ id: row.id, title: row.title, severity: row.severity }))).toEqual([{ id, title: "Same query in reports", severity: "medium" }]);

    await b.sync.pull();
    expect((await store.variantsOf(parent)).map(row => row.id)).toEqual([id]);
    await store.markFixedPendingMerge(parent, id);
    await a.sync.sync();
    expect(read(a.sync.copyPath, db => db.getFinding(id)?.status)).toBe("fixed-pending-merge");
    expect(existsSync(b.dbPath)).toBe(false);
  });
});
