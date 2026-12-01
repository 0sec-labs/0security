import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoverageLedger, osecDB } from "@0/engine/storage";
import type { Finding } from "@0/engine/shared";

let paths: string[] = [];
vi.mock("./finding-focus.js", async importOriginal => ({ ...(await importOriginal<typeof import("./finding-focus.js")>()), findingDatabasePaths: () => paths }));
const { loadScanSnapshot, rescanFieldsForFinding } = await import("./scan-snapshot.js");

let directory: string;
const finding = (id: string, path: string, title = "Stored XSS in the page", line = 4): Finding => ({ id, templateId: "manual", title, description: "Issue", severity: "high", category: "xss", status: "confirmed", timestamp: 1800000000000,
  evidence: { request: "r", response: "x", analysis: "Reproduced" }, reviewAnnotation: { path, startLine: line } } as Finding);

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "0-cli-snapshot-")); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("loadScanSnapshot", () => {
  it("reads the scan's folder by its real path too, so a finding that cites either path is the same flaw in the same place", () => {
    const real = join(directory, "real"); const link = join(directory, "link");
    mkdirSync(real); symlinkSync(real, link);
    const path = join(directory, "findings.db"); paths = [path];
    const db = new osecDB(path);
    try {
      for (const [thread, cited] of [["thread-1", `${realpathSync(real)}/src/a.ts`], ["thread-2", `${link}/src/a.ts`]] as const) {
        db.createScan({ target: "repo", depth: "deep", format: "json" }, thread);
        db.saveFinding(thread, finding(`id-${thread}`, cited));
        db.completeScan(thread, { target: "repo" } as never);
      }
    } finally { db.close(); }
    const ledger = new CoverageLedger(path);
    let scanId: string;
    try { scanId = ledger.createScan({ folder: link, label: "repo", batchSize: 10, budgetUsd: 3 }, []).id; ledger.addThread(scanId, "thread-1"); ledger.addThread(scanId, "thread-2"); } finally { ledger.close(); }
    const loaded = loadScanSnapshot(scanId);
    expect(loaded.report.findings).toHaveLength(1);
    expect(loaded.report.findings[0]!.reviewAnnotation?.path).toBe("src/a.ts");
    expect(loaded.report.findings[0]).not.toHaveProperty("foundInScans");
    expect(loaded.totals).toEqual({ total: 1, bySeverity: { critical: 0, high: 1, medium: 0, low: 0, info: 0 }, dismissed: 0, merged: 1, unlocated: 0 });
    expect(loaded.report.totals).toEqual(loaded.totals);
  });

  it("marks foundInScans across a rescan chain for findings list/export --scan", () => {
    const path = join(directory, "findings.db"); paths = [path];
    const db = new osecDB(path);
    try {
      db.createScan({ target: "repo", depth: "deep", format: "json" }, "t-old");
      db.saveFinding("t-old", finding("old-same", "src/a.ts", "SQL injection in user lookup", 1));
      db.saveFinding("t-old", finding("old-only", "src/b.ts", "Path traversal in download", 2));
      db.completeScan("t-old", { target: "repo" } as never);
      db.createScan({ target: "repo", depth: "deep", format: "json" }, "t-new");
      db.saveFinding("t-new", finding("new-same", "src/a.ts", "SQL injection in user lookup", 1));
      db.saveFinding("t-new", finding("new-extra", "lib/c.ts", "Command injection in exec call", 3));
      db.completeScan("t-new", { target: "repo" } as never);
    } finally { db.close(); }
    const ledger = new CoverageLedger(path);
    let firstId: string;
    let secondId: string;
    try {
      firstId = ledger.createScan({ folder: "/work/repo", label: "repo", batchSize: 10, budgetUsd: 3 }, []).id;
      ledger.addThread(firstId, "t-old");
      secondId = ledger.createScan({ folder: "/work/repo", label: "repo", batchSize: 10, budgetUsd: 3 }, []).id;
      ledger.addThread(secondId, "t-new");
      ledger.addThread(secondId, "thread-missing");
      ledger.linkRescan({ scanId: secondId, previousScanId: firstId, model: "m2", settingsHash: "h2" });
    } finally { ledger.close(); }

    const loaded = loadScanSnapshot(secondId);
    expect(loaded.report.findings).toHaveLength(3);
    const by = (title: RegExp) => loaded.report.findings.find(item => title.test(item.title))!;
    expect(by(/SQL injection/)).toMatchObject({ foundInScans: [firstId, secondId], scansTotal: 2, rescanStatus: "already-known" });
    expect(by(/Path traversal/)).toMatchObject({ foundInScans: [firstId], scansTotal: 2, rescanStatus: "already-known" });
    expect(by(/Command injection/)).toMatchObject({ foundInScans: [secondId], scansTotal: 2, rescanStatus: "new" });
    expect(loaded.report.findings.every(item => !item.description.includes("Found in scans"))).toBe(true);
    expect(loaded.report.warnings.some(warning => warning.message.includes("not in the databases searched"))).toBe(true);
    expect(rescanFieldsForFinding({ id: "new-same", scanId: "t-new" })).toMatchObject({ foundInScans: [firstId, secondId], scansTotal: 2, rescanStatus: "already-known" });
    expect(rescanFieldsForFinding({ id: "old-only", scanId: "t-old" })).toMatchObject({ foundInScans: [firstId], scansTotal: 2, rescanStatus: "already-known" });
    expect(loadScanSnapshot(firstId).report.findings[0]).not.toHaveProperty("foundInScans");
  });
});
