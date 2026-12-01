import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoverageLedger, osecDB } from "@0/engine/storage";
import type { Finding } from "@0/engine/shared";

let paths: string[] = [];
vi.mock("../../finding-focus.js", async importOriginal => ({ ...(await importOriginal<typeof import("../../finding-focus.js")>()), findingDatabasePaths: () => paths }));
const { runFindingsExport } = await import("../findings-export.js");

let directory: string;
let scanId: string;
const finding = (id: string, title: string, path: string, line: number): Finding => ({ id, templateId: "manual", title, description: "Issue", severity: "high", category: "xss", status: "confirmed", timestamp: 1800000000000,
  evidence: { request: "r", response: "x", analysis: "Reproduced" }, reviewAnnotation: { path, startLine: line } } as Finding);

beforeEach(() => {
  process.exitCode = 0;
  directory = mkdtempSync(join(tmpdir(), "0-cli-scan-id-"));
  const path = join(directory, "findings.db");
  paths = [path];
  const db = new osecDB(path);
  try {
    for (const [thread, items] of [["thread-1", [finding("aaa11111", "Stored XSS in the page", "src/a.ts", 4)]], ["thread-2", [finding("bbb22222", "Open redirect", "src/b.ts", 9), finding("ccc33333", "Stored XSS in the page", "src/a.ts", 4)]]] as const) {
      db.createScan({ target: "repo", depth: "deep", format: "json" }, thread);
      for (const item of items) db.saveFinding(thread, item);
      db.completeScan(thread, { target: "repo" } as never);
    }
  } finally { db.close(); }
  const ledger = new CoverageLedger(path);
  try {
    scanId = ledger.createScan({ folder: "/work/repo", label: "repo", batchSize: 10, budgetUsd: 3 }, []).id;
    ledger.addThread(scanId, "thread-1"); ledger.addThread(scanId, "thread-2");
  } finally { ledger.close(); }
});
afterEach(() => { process.exitCode = 0; rmSync(directory, { recursive: true, force: true }); });

function run(options: Record<string, unknown>) {
  const stdout: Uint8Array[] = []; const err: string[] = [];
  const done = runFindingsExport([], { format: "json", ...options } as never, { out: () => {}, err: text => err.push(text), writeBytes: () => {}, writeStdout: bytes => { stdout.push(bytes); } });
  return done.then(() => ({ err: err.join("\n"), json: stdout.length ? JSON.parse(Buffer.concat(stdout).toString("utf8")) : undefined }));
}

describe("findings export --scan with a batched scan", () => {
  it("accepts the scan id that the scan prints and merges the findings of every batch, the same flaw once", async () => {
    const result = await run({ scan: scanId });
    expect(process.exitCode).toBe(0);
    expect(result.json.findings.map((item: { title: string }) => item.title).sort()).toEqual(["Open redirect", "Stored XSS in the page"]);
    expect(result.json.summary.totalFindings).toBe(2);
  });
  it("maps the id of one batch's thread to its whole scan, as scan --coverage and --resume do", async () => {
    for (const thread of ["thread-1", "thread-2"]) {
      const result = await run({ scan: thread });
      expect(process.exitCode).toBe(0);
      expect(result.json.findings.map((item: { title: string }) => item.title).sort()).toEqual(["Open redirect", "Stored XSS in the page"]);
    }
  });
  it("keeps every finding with --no-dedupe", async () => {
    const result = await run({ scan: scanId, dedupe: false });
    expect(result.json.findings).toHaveLength(3);
  });
  it("refuses an unknown --sarif-unlocated mode", async () => {
    const result = await run({ scan: scanId, format: "sarif", sarifUnlocated: "bogus" });
    expect(process.exitCode).not.toBe(0);
    expect(result.err).toContain("--sarif-unlocated must be skip or repo-root");
  });
  it("names what a merge absorbed instead of hiding it", async () => {
    const result = await run({ scan: scanId, format: "sarif" });
    const merged = result.json.runs[0].results.find((item: { properties: { mergedFindingIds?: string[] } }) => item.properties.mergedFindingIds);
    expect(merged.message.text).toContain("Also reported as: Stored XSS in the page");
    expect(merged.properties.mergedFindingIds).toHaveLength(1);
  });
  it("names the valid ids when the id is unknown", async () => {
    const result = await run({ scan: "scan-nope" });
    expect(process.exitCode).not.toBe(0);
    expect(result.err).toContain("No scan or thread 'scan-nope'");
    expect(result.err).toContain(scanId);
    expect(result.err).toContain("thread-1");
  });
});
