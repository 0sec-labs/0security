import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoverageLedger, osecDB } from "@0/engine/storage";
import type { Finding } from "@0/engine/shared";

let paths: string[] = [];
vi.mock("./finding-focus.js", async importOriginal => ({ ...(await importOriginal<typeof import("./finding-focus.js")>()), findingDatabasePaths: () => paths }));
const { loadScanSnapshot } = await import("./scan-snapshot.js");

let directory: string;
const finding = (id: string, path: string): Finding => ({ id, templateId: "manual", title: "Stored XSS in the page", description: "Issue", severity: "high", category: "xss", status: "confirmed", timestamp: 1800000000000,
  evidence: { request: "r", response: "x", analysis: "Reproduced" }, reviewAnnotation: { path, startLine: 4 } } as Finding);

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
    expect(loaded.totals).toEqual({ total: 1, bySeverity: { critical: 0, high: 1, medium: 0, low: 0, info: 0 }, dismissed: 0, merged: 1, unlocated: 0 });
    expect(loaded.report.totals).toEqual(loaded.totals);
  });
});
