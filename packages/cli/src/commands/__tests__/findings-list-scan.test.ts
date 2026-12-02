import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoverageLedger, osecDB } from "@0/engine/storage";
import type { Finding } from "@0/engine/shared";

let paths: string[] = [];
vi.mock("../../finding-focus.js", async importOriginal => ({ ...(await importOriginal<typeof import("../../finding-focus.js")>()), findingDatabasePaths: () => paths }));
const { registerFindingsCommand } = await import("../findings.js");
const { runFindingsExport } = await import("../findings-export.js");

let directory: string;
let scanId: string;
const finding = (id: string, title: string, path: string, line: number, severity = "high"): Finding => ({ id, templateId: "manual", title, description: "Issue", severity, category: "xss", status: "confirmed", timestamp: 1800000000000,
  evidence: { request: "r", response: "x", analysis: "Reproduced" }, reviewAnnotation: { path, startLine: line } } as Finding);

beforeEach(() => {
  process.exitCode = 0;
  directory = mkdtempSync(join(tmpdir(), "0-cli-list-scan-"));
  const path = join(directory, "findings.db");
  paths = [path];
  const db = new osecDB(path);
  try {
    // A batched scan: its findings live under the threads of its batches, never under the scan id; the same flaw is found twice.
    for (const [thread, items] of [["thread-1", [finding("aaa11111", "Stored XSS in the page", "src/a.ts", 4)]], ["thread-2", [finding("bbb22222", "Open redirect", "src/b.ts", 9, "medium"), finding("ccc33333", "Stored XSS in the page", "src/a.ts", 4)]]] as const) {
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
afterEach(() => { process.exitCode = 0; vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }); });

async function list(...args: string[]): Promise<string> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => { lines.push(parts.join(" ")); });
  const program = new Command().exitOverride();
  registerFindingsCommand(program);
  await program.parseAsync(["node", "0", "findings", "list", ...args]);
  return lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
}
async function exported(scan: string): Promise<Array<{ id: string; title: string }>> {
  const out: Uint8Array[] = [];
  await runFindingsExport([], { format: "json", scan } as never, { out: () => {}, err: () => {}, writeBytes: () => {}, writeStdout: bytes => { out.push(bytes); } });
  return JSON.parse(Buffer.concat(out).toString("utf8")).findings;
}

describe("findings list --scan", () => {
  it("lists the same findings as the export, for a batched scan id, with the same totals line", async () => {
    const text = await list("--scan", scanId, "--limit", "5000");
    expect(text).not.toContain("No findings found");
    const shown = await exported(scanId);
    expect(shown).toHaveLength(2);
    for (const item of shown) expect(text).toContain(item.title);
    expect(text).toContain("2 findings (1 high, 1 medium); 1 merged");
    expect(text).toContain("also reported as");
    expect(text).not.toContain("found in scans");
  });
  it("maps the id of one batch thread to its whole scan, as the export does", async () => {
    const text = await list("--scan", "thread-1", "--limit", "5000");
    for (const item of await exported("thread-1")) expect(text).toContain(item.title);
    expect(text).toContain("2 findings");
  });
  it("narrows the list with the filters but states the totals of the whole scan", async () => {
    const text = await list("--scan", scanId, "--severity", "medium");
    expect(text).toContain("Open redirect");
    expect(text).not.toContain("Stored XSS in the page");
    expect(text).toContain("2 findings (1 high, 1 medium); 1 merged");
  });
  it("names the valid ids for an unknown scan instead of saying there are no findings", async () => {
    await expect(list("--scan", "scan-nope")).rejects.toThrow(/No scan or thread 'scan-nope'/);
  });

  it("prints foundInScans for a rescan chain on list and show", async () => {
    const path = join(directory, "findings.db");
    const db = new osecDB(path);
    try {
      db.createScan({ target: "repo", depth: "deep", format: "json" }, "t-old");
      db.saveFinding("t-old", finding("oldsame1", "SQL injection in user lookup", "src/a.ts", 1));
      db.completeScan("t-old", { target: "repo" } as never);
      db.createScan({ target: "repo", depth: "deep", format: "json" }, "t-new");
      db.saveFinding("t-new", finding("newsame1", "SQL injection in user lookup", "src/a.ts", 1));
      db.saveFinding("t-new", finding("newextra1", "Command injection in exec call", "lib/c.ts", 3));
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
      ledger.linkRescan({ scanId: secondId, previousScanId: firstId, model: "m2", settingsHash: "h2" });
    } finally { ledger.close(); }

    const listed = await list("--scan", secondId, "--limit", "5000");
    expect(listed).toContain(`found in scans: ${firstId}, ${secondId} (2 of 2)  already-known`);
    expect(listed).toContain(`found in scans: ${secondId} (1 of 2)  new`);

    const shown = await show("oldsame1", "--db-path", path);
    expect(shown).toContain(`Found in:   ${firstId}, ${secondId} (2 of 2)  already-known`);
    const json = JSON.parse(await show("newsame1", "--json", "--db-path", path)) as { foundInScans?: string[]; scansTotal?: number; rescanStatus?: string; description?: string };
    expect(json).toMatchObject({ foundInScans: [firstId, secondId], scansTotal: 2, rescanStatus: "already-known" });
    expect(json.description).not.toContain("Found in scans");
    const plain = JSON.parse(await show("aaa11111", "--json", "--db-path", path)) as { foundInScans?: string[] };
    expect(plain.foundInScans).toBeUndefined();
  });
});

async function show(...args: string[]): Promise<string> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => { lines.push(parts.join(" ")); });
  const program = new Command().exitOverride();
  registerFindingsCommand(program);
  await program.parseAsync(["node", "0", "findings", "show", ...args]);
  return lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
}
