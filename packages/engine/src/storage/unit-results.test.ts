import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoverageLedger } from "./coverage-ledger.js";
import { createShimmedDatabase } from "./wasm-shim.js";
import { SCHEMA_TABLES_SQL } from "./schema-migrations.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const dbPath = () => { const dir = mkdtempSync(join(tmpdir(), "unit-results-")); dirs.push(dir); return join(dir, "db.sqlite"); };
const units = [{ id: "a", kind: "http-route", path: "a.js", batch: 0 }, { id: "b", kind: "http-route", path: "b.js", batch: 0 }];
const base = { model: "m1", settingsHash: "h1", batchUnits: 2, startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:01:00Z", outcome: "reviewed" as const };

describe("unit results", () => {
  it("appends rows with a growing attempt number and refuses to update them", () => {
    const path = dbPath();
    const ledger = new CoverageLedger(path);
    const scan = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 1 }, units);
    ledger.appendUnitResults([{ scanId: scan.id, unitId: "a", ...base, findingIds: ["f1"], costUsd: 0.5, inputTokens: 10, outputTokens: 5, threadId: "t1", settings: { skill: "scan" } }]);
    ledger.appendUnitResults([{ scanId: scan.id, unitId: "a", ...base, outcome: "budget", findingIds: [] }]);
    const rows = ledger.unitResults(scan.id, "a");
    expect(rows.map(row => [row.attempt, row.outcome])).toEqual([[1, "reviewed"], [2, "budget"]]);
    expect(rows[0]).toMatchObject({ findingIds: ["f1"], costUsd: 0.5, model: "m1", settingsHash: "h1", settings: { skill: "scan" }, threadId: "t1", inputTokens: 10 });
    ledger.close();
    const raw = createShimmedDatabase(path);
    expect(() => raw.exec("UPDATE unit_results SET model = 'x'")).toThrow(/append-only/);
    raw.close();
    const again = new CoverageLedger(path);
    expect(again.unitResults(scan.id).map(row => row.model)).toEqual(["m1", "m1"]);
    again.close();
  });

  it("links a rescan to the scan before it and walks the chain oldest first", () => {
    const ledger = new CoverageLedger(dbPath());
    const first = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 1 }, units);
    const second = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 1 }, units);
    ledger.linkRescan({ scanId: second.id, previousScanId: first.id, unitIds: ["a"], model: "m2", settingsHash: "h2" });
    expect(ledger.rescanLink(second.id)).toMatchObject({ previousScanId: first.id, unitIds: ["a"], model: "m2" });
    expect(ledger.rescanLink(first.id)).toBeUndefined();
    expect(ledger.scanChain(second.id).map(scan => scan.id)).toEqual([first.id, second.id]);
    expect(ledger.scanChain(first.id).map(scan => scan.id)).toEqual([first.id]);
    expect(ledger.nextRescan(first.id)).toBe(second.id);
    expect(ledger.nextRescan(second.id)).toBeUndefined();
    ledger.close();
  });

  it("adds the tables to a database written before they existed, keeping its rows", () => {
    const path = dbPath();
    const old = createShimmedDatabase(path);
    old.exec(SCHEMA_TABLES_SQL);
    old.prepare("INSERT INTO coverage_scans(id,folder,label,batchSize,budgetUsd,spentUsd,createdAt,updatedAt) VALUES('scan-old','/r','r',8,1,0,'2026-01-01','2026-01-01')").run();
    expect((old.prepare("SELECT name FROM sqlite_master WHERE name = 'unit_results'").all() as unknown[]).length).toBe(0);
    old.close();
    const ledger = new CoverageLedger(path);
    expect(ledger.getScan("scan-old")?.folder).toBe("/r");
    expect(ledger.unitResults("scan-old")).toEqual([]);
    ledger.appendUnitResults([{ scanId: "scan-old", unitId: "a", ...base, findingIds: [] }]);
    expect(ledger.unitResults("scan-old")).toHaveLength(1);
    ledger.close();
  });

  it("stores and reads a failure class and redacted error on a failed attempt", () => {
    const ledger = new CoverageLedger(dbPath());
    const scan = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 1 }, units);
    ledger.appendUnitResults([{
      scanId: scan.id, unitId: "a", ...base, outcome: "failed", findingIds: [],
      failureCause: "provider_connection", error: "The model provider dropped the connection: [UND_ERR_SOCKET]",
    }]);
    expect(ledger.unitResults(scan.id, "a")[0]).toMatchObject({
      attempt: 1, outcome: "failed", failureCause: "provider_connection",
      error: "The model provider dropped the connection: [UND_ERR_SOCKET]",
    });
    ledger.close();
  });

  it("adds failureCause and error columns to a unit_results table written before they existed", () => {
    const path = dbPath();
    const old = createShimmedDatabase(path);
    old.exec(SCHEMA_TABLES_SQL);
    old.exec(`CREATE TABLE unit_results (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, scanId TEXT NOT NULL, unitId TEXT NOT NULL, attempt INTEGER NOT NULL,
      threadId TEXT, model TEXT NOT NULL, settingsHash TEXT NOT NULL, settings TEXT, findingIds TEXT NOT NULL,
      costUsd REAL, inputTokens INTEGER, outputTokens INTEGER, batchUnits INTEGER NOT NULL DEFAULT 1,
      startedAt TEXT NOT NULL, finishedAt TEXT NOT NULL, outcome TEXT NOT NULL, UNIQUE(scanId, unitId, attempt)
    )`);
    old.close();
    const ledger = new CoverageLedger(path);
    const scan = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 1 }, units);
    ledger.appendUnitResults([{ scanId: scan.id, unitId: "a", ...base, outcome: "failed", findingIds: [], failureCause: "provider_server", error: "server error" }]);
    expect(ledger.unitResults(scan.id, "a")[0]).toMatchObject({ failureCause: "provider_server", error: "server error" });
    ledger.close();
  });
});
