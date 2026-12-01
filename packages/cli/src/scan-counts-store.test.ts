/**
 * One scan, read two ways: by the scan while it runs (each batch's report, taken when its pass ends) and from the stored rows
 * (`findings export --scan`, `findings list --scan`). A batch whose first thread dropped its connection was retried on a new thread,
 * but the first thread kept running and stored three more findings (medium, no file or line) after the scan had read it. The scan
 * stated 158 findings and the export 161. Every output now reads the store, so they state the same numbers. The rows are trimmed
 * from that WebGoat scan (__fixtures__/counts-store-rows.json).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoverageLedger, osecDB } from "@0/engine/storage";
import { exportReport } from "@0/engine";
import { findingTotals, type Finding, type ScanReport } from "@0/engine/shared";
import sameSite from "./__fixtures__/counts-store-rows.json" with { type: "json" };
import { buildCodeInsights, readInsightFindings } from "./code-insights.js";
import { scanExitCode, scanJson, scanTotals, toScanReport, totalsLine, type ScanOutcome } from "./scan-report.js";
import { mergeScanFindings } from "./scan-rescan.js";

let paths: string[] = [];
vi.mock("./finding-focus.js", async importOriginal => ({ ...(await importOriginal<typeof import("./finding-focus.js")>()), findingDatabasePaths: () => paths }));
const { loadScanSnapshot } = await import("./scan-snapshot.js");
const { retainedScanSnapshot } = await import("./web/report-artifacts.js");
const { renderScanList } = await import("./commands/findings-list-scan.js");

interface Row { id: string; title: string; category: string; description: string; evidence: { request: string; response: string; analysis: string }; reviewAnnotation: { path: string; startLine: number; endLine: number } }
const fromRow = (row: Row, severity: Finding["severity"], status: Finding["status"] = "confirmed"): Finding => ({ id: row.id, templateId: "manual", title: row.title, description: row.description, severity, category: row.category, status, timestamp: 1800000000000, evidence: row.evidence, reviewAnnotation: row.reviewAnnotation } as Finding);
const plain = (id: string, title: string, severity: Finding["severity"], status: Finding["status"], place?: { path: string; startLine: number }): Finding => ({ id, templateId: "manual", title, description: `${title}.`, severity, category: "broken-access-control", status, timestamp: 1800000000001, evidence: { request: "r", response: "x", analysis: "Read" }, ...(place ? { reviewAnnotation: place } : {}) } as Finding);

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "0-cli-counts-")); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("a scan states the same totals everywhere, also when a thread stored findings after its pass ended", () => {
  const north = sameSite.northstar as unknown as Row[];
  const reset = sameSite.resetToken as unknown as Row[];
  const csrf = sameSite.csrfRoutes as unknown as Row[];
  const jwt = sameSite.jwtKeyspace as unknown as Row[];

  async function build() {
    const path = join(directory, "findings.db"); paths = [path];
    const db = new osecDB(path);
    const start = (thread: string, at: string, end: string) => { db.createScan({ target: "repo", depth: "deep", format: "json" }, thread); db.completeScan(thread, { target: "repo" } as never); void at; void end; };
    // Batch 1: the Northstar redirect reported three ways, a dismissed record, one finding without a location.
    start("t-1", "", "");
    for (const row of north) db.saveFinding("t-1", fromRow(row, "medium"));
    db.saveFinding("t-1", plain("dismissed-1", "Looked, found nothing", "low", "false-positive", { path: "src/none.java", startLine: 3 }));
    db.saveFinding("t-1", plain("no-place-1", "Missing check somewhere", "medium", "discovered"));
    // Batch 2: reset token (two hardcoded rows merge, the randomness row stays apart), registration CSRF and another route, the JWT key pair.
    start("t-2", "", "");
    db.saveFinding("t-2", fromRow(reset[0]!, "high")); db.saveFinding("t-2", fromRow(reset[1]!, "high")); db.saveFinding("t-2", fromRow(reset[2]!, "medium"));
    for (const row of csrf) db.saveFinding("t-2", fromRow(row, "medium"));
    for (const row of jwt) db.saveFinding("t-2", fromRow(row, "medium"));
    // Batch 3, first attempt: dropped its connection; its pass reads one finding, the thread then stores two more without a location.
    start("t-3a", "", "");
    db.saveFinding("t-3a", plain("early-3a", "Admin endpoint has no role check", "high", "confirmed", { path: "src/Admin.java", startLine: 10 }));
    // Batch 3, retry.
    start("t-3b", "", "");
    db.saveFinding("t-3b", plain("retry-3b", "Report export reads any user's file", "medium", "confirmed", { path: "src/Export.java", startLine: 20 }));
    db.close();
    const ledger = new CoverageLedger(path);
    const scan = ledger.createScan({ folder: join(directory, "repo"), label: "repo", batchSize: 10, budgetUsd: 3 }, []);
    for (const thread of ["t-1", "t-2", "t-3a", "t-3b"]) ledger.addThread(scan.id, thread);
    // What the scan holds when each pass ends.
    const known = new Map(["t-1", "t-2", "t-3a", "t-3b"].map(id => [id, { stored: retainedScanSnapshot(id, path) }] as const));
    const late = new osecDB(path);
    late.saveFinding("t-3a", plain("late-3a-1", "Users listing exposes password hashes", "medium", "discovered"));
    late.saveFinding("t-3a", plain("late-3a-2", "Request body can create administrators", "medium", "discovered"));
    late.close();
    return { path, ledger, scan, known };
  }
  const outcome: ScanOutcome = { target: "repo", roots: [], threadId: "t-1", startedAt: "2026-01-01T10:00:00.000Z", completedAt: "2026-01-01T10:30:00.000Z", budgetUsd: 3, budgetExhausted: false, failed: false };

  it("the live scan, the scan JSON, every export, Code Insights and the findings list state one total", async () => {
    const { path, ledger, scan, known } = await build();
    // The scan, as it runs: it reads the store again when it merges.
    const { merged } = await mergeScanFindings({ ledger, scan: ledger.getScan(scan.id)!, known, load: async id => retainedScanSnapshot(id, path), roots: [], dedupe: true, err: () => {} });
    ledger.close();
    const live = scanTotals(outcome, merged);
    // The stored rows, as the export reads them.
    const loaded = loadScanSnapshot(scan.id);
    expect(loaded.totals).toEqual(live);
    // The two late rows are counted; the pairs the rules know are one flaw are one finding, the pairs that look alike stay apart.
    expect(live.unlocated).toBe(3);
    expect(live.dismissed).toBe(1);
    const byTitle = (title: RegExp) => loaded.report.findings.filter(finding => title.test(finding.title));
    expect(byTitle(/Northstar|northstar/)).toHaveLength(1);
    expect(byTitle(/reset token|Reset token|reset-token/i)).toHaveLength(2);
    expect(byTitle(/registration|cia\/quiz/i)).toHaveLength(2);
    expect(byTitle(/JWT/)).toHaveLength(2);
    expect(live.merged).toBe(merged.reduce((sum, finding) => sum + (finding.mergedFindingIds?.length ?? 0), 0));
    const line = totalsLine(live);

    // JSON of the scan.
    const json = scanJson(outcome, merged) as Record<string, any>;
    expect(json.totals).toEqual(live);
    expect(json.counts.total).toBe(live.total);
    // The array holds the counted findings and the dismissed record, each dismissed row labelled; nothing else.
    expect(json.findings).toHaveLength(live.total + live.dismissed);
    expect(json.findings.filter((finding: { dismissed?: boolean }) => finding.dismissed)).toHaveLength(live.dismissed);

    // Exports: the scan's report and the stored report, in every format that states totals.
    const decode = (body: Uint8Array) => new TextDecoder().decode(body);
    for (const report of [toScanReport(outcome, { ...loaded.report, findings: merged } as ScanReport), loaded.report]) {
      expect(report.totals).toEqual(live);
      expect(findingTotals(report.findings)).toEqual(live);
      const exported = JSON.parse(decode((await exportReport(report, "json")).body));
      expect(exported.totals).toEqual(live);
      expect(exported.summary.totalFindings).toBe(live.total);
      expect(exported.findings).toHaveLength(live.total + live.dismissed);
      const sarif = JSON.parse(decode((await exportReport(report, "sarif")).body));
      expect(sarif.runs[0].properties.totals).toEqual(live);
      const markdown = decode((await exportReport(report, "markdown")).body);
      expect(markdown).toContain(`- **Findings:** ${live.total}`);
      expect(markdown).toContain(`- **Merged:** ${live.merged}`);
    }
    // The stored report of a scan the ledger knows: no legacy note, and the clock's duration, not the sum of the batches.
    const markdown = decode((await exportReport(loaded.report, "markdown")).body);
    expect(markdown).not.toContain("reconstructed from retained");
    expect(loaded.report.warnings.some(warning => /reconstructed from retained/.test(warning.message))).toBe(false);
    expect(loaded.report.durationMs).toBe(Math.max(0, Date.parse(loaded.report.completedAt) - Date.parse(loaded.report.startedAt)));

    // Code Insights.
    for (const platform of ["bitbucket-cloud", "bitbucket-dc"] as const) {
      const payload = buildCodeInsights(readInsightFindings(JSON.stringify(json)), platform);
      expect(payload.totals).toEqual(live);
      expect(payload.total).toBe(live.total);
      expect(String(payload.report["details"])).toContain(line);
    }

    // Exit code agrees on what is counted (a counted high fails --fail-on high).
    expect(scanExitCode(outcome, merged, "high")).toBe(1);

    // findings list --scan: the header line and the listed rows.
    const out: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { out.push(args.join(" ")); });
    try { renderScanList({ scan: scan.id, limit: "500" }); } finally { log.mockRestore(); }
    const text = out.join("\n").replace(/\u001B\[[0-9;]*m/g, "");
    expect(text).toContain(line);
    expect(text).toContain(`(${loaded.report.findings.length})`);
  });
});
