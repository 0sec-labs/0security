import type { Finding, ScanReport } from "@0/engine/shared";
import { CoverageLedger, LedgerCoordinator, osecDB } from "@0/engine/storage";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planBatchedScan } from "./scan-batched.js";
import { runBatches, type BatchOutcome } from "./scan-batches.js";
import { orderBatches, recordSkips, type TriageDecision } from "./scan-triage.js";
import { mergeScanFindings, rescanPlan, selectRescanUnits, validateRescan } from "./scan-rescan.js";
import { loadScanSnapshot } from "./scan-snapshot.js";
import { emptyFindingSnapshot, retainedScanSnapshot } from "./web/report-artifacts.js";
import { scanJson, toScanReport, type ScanOutcome } from "./scan-report.js";
import { unitEvidence, unitRecord } from "./scan-unit-results.js";

const dirs: string[] = [];
const ledgerPaths = new Map<CoverageLedger, string>();
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const open = (): CoverageLedger => { const path = join(tmp(), "db.sqlite"); const ledger = new CoverageLedger(path); ledgerPaths.set(ledger, path); return ledger; };
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "rescan-")); dirs.push(dir); return dir; };
const units = [{ id: "u1", kind: "http-route", path: "a.js", startLine: 1, batch: 0 }, { id: "u2", kind: "http-route", path: "b.js", startLine: 2, batch: 0 }, { id: "u3", kind: "exec", path: "lib/c.js", startLine: 3, batch: 1 }];
const finding = (id: string, path: string, line: number, title = "SQL injection in user lookup", severity = "high"): Finding => ({
  id, templateId: "manual", title, description: "", severity, category: "sql-injection", status: "discovered", timestamp: 1, fingerprint: id,
  evidence: { request: "r", response: "s", analysis: "id reaches the query" }, reviewAnnotation: { path, startLine: line },
} as Finding);
const report = (findings: Finding[]): ScanReport => ({ findings } as unknown as ScanReport);
const ok = (threadId: string, found: Finding[], cost = 0.2): BatchOutcome => ({ threadId, reviewed: true, costUsd: cost, budgetExhausted: false, timedOut: false, failed: false, evidence: unitEvidence({ stored: { findings: found }, done: { usage: { inputTokens: 100, outputTokens: 40 } } }) });
const toBatches = (list: typeof units) => [{ index: 0, units: list.filter(unit => unit.batch === 0).map(({ batch: _b, ...unit }) => ({ ...unit, kind: unit.kind as "http-route" })) }, { index: 1, units: list.filter(unit => unit.batch === 1).map(({ batch: _b, ...unit }) => ({ ...unit, kind: unit.kind as "exec" })) }];
const plan = (ledger: CoverageLedger, folder: string, over: Record<string, unknown>) => planBatchedScan({ folder, label: folder, mode: "auto", batchSize: 8, budgetUsd: 5, passes: 1, singleThread: false, dbPath: ledgerPaths.get(ledger)!, openLedger: path => new CoverageLedger(path), gitHead: async () => undefined, err: () => {}, ...over });

describe("unit results from runBatches", () => {
  it("appends one row per unit with the model, settings, findings and a share of the cost, and never changes them", async () => {
    const ledger = open();
    const scan = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 5 }, units);
    const record = unitRecord("model-a", { skill: "scan", batchSize: "8" }, ["/r"]);
    await runBatches({ batches: toBatches(units), ledger, scanId: scan.id, budgetUsd: 5, deadline: Infinity, concurrency: 1, record, run: async batch => (batch.index === 0 ? ok("t1", [finding("f1", "a.js", 1), finding("f2", "/r/b.js", 2)]) : { ...ok("t2", []), reviewed: false, failed: true, error: "boom" }) });
    const rows = ledger.unitResults(scan.id);
    expect(rows.map(row => [row.unitId, row.attempt, row.outcome, row.findingIds])).toEqual([["u1", 1, "reviewed", ["f1"]], ["u2", 1, "reviewed", ["f2"]], ["u3", 1, "failed", []]]);
    expect(rows[0]).toMatchObject({ model: "model-a", settingsHash: record.settingsHash, settings: { skill: "scan" }, costUsd: 0.1, inputTokens: 50, outputTokens: 20, batchUnits: 2, threadId: "t1" });
    const before = JSON.stringify(rows);
    // A resume runs the unit again: a second row, the first untouched.
    await runBatches({ batches: [toBatches(units)[1]!], ledger, scanId: scan.id, budgetUsd: 5, deadline: Infinity, concurrency: 1, record: unitRecord("model-b", {}), run: async () => ok("t3", [finding("f3", "lib/c.js", 3)]) });
    expect(ledger.unitResults(scan.id).slice(0, 3)).toEqual(JSON.parse(before));
    expect(ledger.unitResults(scan.id, "u3").map(row => [row.attempt, row.model, row.outcome])).toEqual([[1, "model-a", "failed"], [2, "model-b", "reviewed"]]);
    ledger.close();
  });

  it("writes no result row for a unit triage skipped: it stays skipped in the ledger, with its score and model", async () => {
    const ledger = new CoverageLedger(join(tmp(), "db.sqlite"));
    const scan = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 5 }, units);
    const decisions: TriageDecision[] = [{ unitId: "u2", kind: "http-route", path: "b.js", score: 0, model: "cheap", skipped: true }, { unitId: "u1", kind: "http-route", path: "a.js", score: 3, model: "cheap", skipped: false }, { unitId: "u3", kind: "exec", path: "lib/c.js", score: 2, model: "cheap", skipped: false }];
    recordSkips(ledger, scan.id, decisions, 1);
    await runBatches({ batches: orderBatches(toBatches(units), decisions), ledger, scanId: scan.id, budgetUsd: 5, deadline: Infinity, concurrency: 1, record: unitRecord("m", {}), run: async () => ok("t", []) });
    expect(ledger.unitResults(scan.id).map(row => row.unitId).sort()).toEqual(["u1", "u3"]);
    expect(ledger.units(scan.id).find(unit => unit.unitId === "u2")).toMatchObject({ status: "skipped", reason: expect.stringContaining("model cheap") });
    ledger.close();
  });

  it("records nothing when no model record is given", async () => {
    const ledger = open();
    const scan = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 5 }, units);
    await runBatches({ batches: toBatches(units), ledger, scanId: scan.id, budgetUsd: 5, deadline: Infinity, concurrency: 1, run: async () => ok("t", []) });
    expect(ledger.unitResults(scan.id)).toEqual([]);
    expect(ledger.units(scan.id, "reviewed")).toHaveLength(3);
    ledger.close();
  });

  it("gives the same settings hash for the same settings and another for a changed one", () => {
    expect(unitRecord("m", { skill: "scan" }).settingsHash).toBe(unitRecord("m", { skill: "scan" }).settingsHash);
    expect(unitRecord("m", { skill: "scan" }).settingsHash).not.toBe(unitRecord("m2", { skill: "scan" }).settingsHash);
  });
});

describe("planning a rescan and a resume", () => {
  it("reconciles a durable pinned batch before offering remaining units on resume", async () => {
    const ledger = open();
    try {
      const folder = tmp();
      const head = "a".repeat(40);
      const scan = ledger.createScan({ folder, label: "fixture", gitHead: head, batchSize: 8, budgetUsd: 5 }, units);
      const claim = new LedgerCoordinator(ledger).claimPinnedSource({ scanId: scan.id, gitHead: head })!;
      const opts = { resume: scan.id, gitHead: async () => head };
      await expect(plan(ledger, folder, opts)).rejects.toThrow(/prevent replay/);
      const db = new osecDB(ledgerPaths.get(ledger));
      try {
        db.createScan({ target: "fixture", depth: "default", format: "json" }, claim.runId);
        db.completeScan(claim.runId, { source: "pi-committed-batch", receipt: {
          runId: claim.runId, leaseId: claim.leaseId, scanId: scan.id, batch: claim.batch, gitHead: head,
          reviewed: true, costUsd: 0.1, unitIds: claim.units.map(unit => unit.unitId),
        } });
      } finally { db.close(); }
      const resumed = await plan(ledger, folder, opts);
      try {
        expect(resumed?.scan).toMatchObject({ spentUsd: 0.1, threadIds: [claim.runId] });
        expect(resumed?.batches.flatMap(batch => batch.units.map(unit => unit.id))).toEqual(["u3"]);
      } finally { resumed?.ledger.close(); }
    } finally { ledger.close(); }
  });

  it("creates a new scan linked to the earlier one, which is left as it was", async () => {
    const ledger = open();
    const first = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 5 }, units);
    ledger.mark(first.id, ["u1", "u2"], { status: "reviewed" });
    const setup = await plan(ledger, "/r", { rescan: "latest", rescanRecord: { model: "model-b", settingsHash: "h2" } });
    expect(setup).toMatchObject({ rescanOf: first.id, resumed: false });
    expect(setup!.scan.id).not.toBe(first.id);
    expect(setup!.batches.flatMap(batch => batch.units.map(unit => unit.id)).sort()).toEqual(["u1", "u2", "u3"]);
    expect(ledger.units(setup!.scan.id).every(unit => unit.status === "pending")).toBe(true);
    expect(ledger.rescanLink(setup!.scan.id)).toMatchObject({ previousScanId: first.id, model: "model-b", settingsHash: "h2" });
    expect(ledger.rescanLink(setup!.scan.id)?.unitIds).toBeUndefined();
    expect(ledger.units(first.id, "reviewed")).toHaveLength(2);
    ledger.close();
  });

  it("queues only the units named by id, path or glob", async () => {
    const ledger = open();
    const first = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 5 }, units);
    const setup = await plan(ledger, "/r", { rescan: first.id, rescanUnits: "u1,lib/*" });
    expect(ledger.units(setup!.scan.id).map(unit => unit.unitId).sort()).toEqual(["u1", "u3"]);
    expect(ledger.rescanLink(setup!.scan.id)?.unitIds?.sort()).toEqual(["u1", "u3"]);
    await expect(plan(ledger, "/r", { rescan: first.id, rescanUnits: "nothing-like-this" })).rejects.toThrow(/matches no unit/);
    ledger.close();
  });

  it("refuses a rescan of another folder or after the HEAD moved, unless forced", async () => {
    const ledger = open();
    const first = ledger.createScan({ folder: "/r", label: "r", gitHead: "aaaaaaa1", batchSize: 8, budgetUsd: 5 }, units);
    await expect(plan(ledger, "/other", { rescan: first.id })).rejects.toThrow(/not \/other/);
    await expect(plan(ledger, "/r", { rescan: first.id })).rejects.toThrow(/HEAD of \/r changed/);
    expect(await plan(ledger, "/r", { rescan: first.id, force: true })).toMatchObject({ rescanOf: first.id });
    ledger.close();
  });

  it("leaves resume as it was: the same scan, only the pending units, no link", async () => {
    const ledger = open();
    const first = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 5 }, units);
    ledger.mark(first.id, ["u1"], { status: "reviewed" });
    const setup = await plan(ledger, "/r", { resume: first.id });
    expect(setup).toMatchObject({ resumed: true });
    expect(setup!.scan.id).toBe(first.id);
    expect(setup!.rescanOf).toBeUndefined();
    expect(setup!.batches.flatMap(batch => batch.units.map(unit => unit.id)).sort()).toEqual(["u2", "u3"]);
    expect(ledger.rescanLink(first.id)).toBeUndefined();
    expect(ledger.recentScans()).toHaveLength(1);
    ledger.close();
  });
});

describe("rescan options", () => {
  const base = { passes: "1" };
  it("refuses the combinations that make no sense", () => {
    const git = /^https?:/;
    expect(() => validateRescan({ ...base, rescanUnits: "u1" }, ".", git)).toThrow(/only applies to --rescan/);
    expect(() => validateRescan({ ...base, rescan: "latest", resume: "latest" }, ".", git)).toThrow(/--resume/);
    expect(() => validateRescan({ ...base, rescan: "latest", batches: "off" }, ".", git)).toThrow(/batches off/);
    expect(() => validateRescan({ ...base, rescan: "latest" }, "https://example.com/x.git", git)).toThrow(/git URL/);
    expect(() => validateRescan({ ...base, rescan: "latest" }, ".", git)).not.toThrow();
    expect(rescanPlan({ ...base }, "m")).toEqual({});
  });

  it("selects units by exact name or glob", () => {
    const rows = units.map(unit => ({ unitId: unit.id, kind: unit.kind, path: unit.path, startLine: unit.startLine, batch: unit.batch, status: "pending" as const, updatedAt: "" }));
    expect(selectRescanUnits(rows, undefined)).toHaveLength(3);
    expect(selectRescanUnits(rows, "a.js:1").map(unit => unit.unitId)).toEqual(["u1"]);
    expect(selectRescanUnits(rows, "**/*.js,u2").map(unit => unit.unitId)).toEqual(["u1", "u2", "u3"]);
  });

  it("selects a grouped unit by a saved file path", () => {
    const group = { unitId: "group", kind: "other", path: ".", files: ["settings.ts", "lib/policy.ts"],
      batch: 0, status: "reviewed" as const, updatedAt: "" };
    expect(selectRescanUnits([group], "settings.ts,lib/*.ts")).toEqual([group]);
    expect(selectRescanUnits([group], "group")).toEqual([group]);
    expect(() => selectRescanUnits([group], "missing.ts")).toThrow(/matches no unit/);
  });
});

it.each([
  { linked: false, match: "same" }, { linked: false, match: "different digest" },
  { linked: true, match: "same" }, { linked: true, match: "different digest" },
  { linked: true, match: "different commit" },
])("checks saved Pi citations within a pinned snapshot (linked=$linked, snapshot=$match)", async ({ linked, match }) => {
  const ledger = open();
  const path = ledgerPaths.get(ledger)!;
  const head = "a".repeat(40);
  const scan = ledger.createScan({ folder: "/fixture", label: "fixture", gitHead: head,
    executionMode: "pinned-source", batchSize: 8, budgetUsd: 5 }, []);
  const matches = match === "same";
  const otherHead = match === "different commit" ? "d".repeat(40) : head;
  const rescan = linked ? ledger.createScan({ folder: scan.folder, label: "fixture", gitHead: otherHead,
    executionMode: "pinned-source", batchSize: 8, budgetUsd: 5 }, []) : scan;
  if (linked) ledger.linkRescan({ scanId: rescan.id, previousScanId: scan.id, model: "fixture", settingsHash: "fixture" });
  const db = new osecDB(path);
  try {
    for (const [id, file, locationAnchor, worktreeDigest, owner] of [
      ["left", "a.js", "ungrounded", "b".repeat(64), scan],
      ["right", "b.js", "grounded", (match === "different digest" ? "c" : "b").repeat(64), rescan],
    ] as const) {
      db.createScan({ target: "fixture", depth: "default", format: "json" }, id);
      const item = finding(id, file, 1, "Access control check");
      db.saveFinding(id, { ...item, description: "Review `persistSettings`.",
        reviewAnnotation: { path: file, startLine: 1, locationAnchor } });
      db.completeScan(id, { source: "pi-committed-batch", originalReport: {
        ...emptyFindingSnapshot(), sourceReview: { runner: "pi", head: owner.gitHead!, worktreeDigest, files: 1, reviewed: 1 },
      } });
      ledger.addThread(owner.id, id);
    }
    const retained = retainedScanSnapshot("left", path).findings[0];
    expect(retained?.reviewAnnotation?.locationAnchor).toBe("ungrounded");
    expect(retained?.reviewAnnotation?.locationMismatch).toBeUndefined();
    const loaded = ledger.getScan(rescan.id)!;
    const live = await mergeScanFindings({ ledger, scan: loaded, known: new Map(),
      load: async id => retainedScanSnapshot(id, path), roots: ["/fixture"], dedupe: true, err() {} });
    const exported = loadScanSnapshot(rescan.id, { dbPath: path }).report;
    for (const rows of [live.merged, exported.findings]) {
      const left = rows.find(row => row.id === "left");
      expect(left?.reviewAnnotation?.locationMismatch).toBe(matches ? true : undefined);
      expect(left?.publishability).toBe(matches ? "needs_verify" : undefined);
      expect(rows.find(row => row.id === "right")?.reviewAnnotation?.locationMismatch).toBeUndefined();
    }
    expect(retainedScanSnapshot("left", path).findings[0]?.reviewAnnotation?.locationMismatch).toBeUndefined();
  } finally { db.close(); ledger.close(); }
});

describe("merging scans", () => {
  const setup = () => {
    const ledger = open();
    const first = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 5 }, units);
    const second = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 5 }, units);
    ledger.linkRescan({ scanId: second.id, previousScanId: first.id, model: "m2", settingsHash: "h" });
    ledger.addThread(first.id, "t-old");
    ledger.addThread(second.id, "t-new");
    const reports: Record<string, ScanReport> = {
      "t-old": report([finding("old-same", "a.js", 1), finding("old-only", "b.js", 2, "Path traversal in download", "medium")]),
      "t-new": report([finding("new-same", "a.js", 1), finding("new-extra", "lib/c.js", 3, "Command injection in exec call", "high")]),
    };
    return { ledger, first, second, reports };
  };

  it("merges the same flaw across scans, keeps earlier findings and marks the scans that found each", async () => {
    const { ledger, first, second, reports } = setup();
    const loaded: string[] = [];
    const { merged, stored } = await mergeScanFindings({ ledger, scan: ledger.getScan(second.id)!, known: new Map([["t-new", { stored: reports["t-new"]! }]]), load: async id => { loaded.push(id); return reports[id]!; }, roots: ["/r"], dedupe: true, err: () => {} });
    expect(loaded.sort()).toEqual(["t-new", "t-old"]);
    expect(stored).toEqual([reports["t-new"]]);
    expect(merged).toHaveLength(3);
    const by = (title: RegExp) => merged.find(item => title.test(item.title))!;
    expect(by(/SQL injection/)).toMatchObject({ foundInScans: [first.id, second.id], scansTotal: 2, rescanStatus: "already-known" });
    expect(by(/Path traversal/)).toMatchObject({ foundInScans: [first.id], rescanStatus: "already-known" });
    expect(by(/Command injection/)).toMatchObject({ foundInScans: [second.id], rescanStatus: "new" });
    expect(merged.some(item => "foundInPasses" in item)).toBe(false);
    ledger.close();
  });

  it("counts what a thread stored after its pass ended: the store is read again, the pass's own copy is only a fallback", async () => {
    const { ledger, second, reports } = setup();
    // The pass of t-new took its report early; its thread went on and stored one more finding (a batch retried on another thread).
    const early = report([finding("new-same", "a.js", 1)]);
    const { merged } = await mergeScanFindings({ ledger, scan: ledger.getScan(second.id)!, known: new Map([["t-new", { stored: early }]]), load: async id => reports[id]!, roots: ["/r"], dedupe: true, err: () => {} });
    expect(merged).toHaveLength(3);
    expect(merged.map(item => item.id)).toContain("new-extra");
    const errors: string[] = [];
    const fallback = await mergeScanFindings({ ledger, scan: ledger.getScan(second.id)!, known: new Map([["t-new", { stored: early }]]), load: async id => { if (id === "t-new") throw new Error("gone"); return reports[id]!; }, roots: ["/r"], dedupe: true, err: text => errors.push(text) });
    expect(fallback.stored).toEqual([early]);
    expect(errors).toEqual([]);
  });

  it("says in the JSON which scans found a finding and keeps that out of the exported description", async () => {
    const { ledger, first, second, reports } = setup();
    const { merged } = await mergeScanFindings({ ledger, scan: ledger.getScan(second.id)!, known: new Map(), load: async id => reports[id]!, roots: ["/r"], dedupe: true, err: () => {} });
    const outcome: ScanOutcome = { target: "r", threadId: "t-new", startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:01:00.000Z", budgetUsd: 5, budgetExhausted: false, failed: false, summary: "" };
    const json = scanJson(outcome, merged) as { findings: Array<Record<string, unknown>> };
    const sql = json.findings.find(item => /SQL/.test(String(item["title"])))!;
    expect(sql).toMatchObject({ foundInScans: [first.id, second.id], scansTotal: 2, rescanStatus: "already-known" });
    const exported = toScanReport(outcome, { ...report(merged), summary: {} } as unknown as ScanReport);
    const finding = exported.findings.find(item => /SQL/.test(item.title))!;
    expect(finding).toMatchObject({ foundInScans: [first.id, second.id], scansTotal: 2, rescanStatus: "already-known" });
    expect(finding.description).not.toContain("Found in scans");
    ledger.close();
  });

  it("merges nothing across scans with dedupe off", async () => {
    const { ledger, second, reports } = setup();
    const { merged } = await mergeScanFindings({ ledger, scan: ledger.getScan(second.id)!, known: new Map(), load: async id => reports[id]!, roots: ["/r"], dedupe: false, err: () => {} });
    expect(merged).toHaveLength(4);
    ledger.close();
  });

  it("adds no scan list to a scan that is not a rescan", async () => {
    const ledger = open();
    const only = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 5 }, units);
    ledger.addThread(only.id, "t1");
    ledger.addThread(only.id, "t2");
    const { merged } = await mergeScanFindings({ ledger, scan: ledger.getScan(only.id)!, known: new Map(), load: async id => report([finding(`f-${id}`, "a.js", 1)]), roots: ["/r"], dedupe: true, err: () => {} });
    expect(merged).toHaveLength(1);
    expect(merged[0]).not.toHaveProperty("foundInScans");
    expect(merged[0]).not.toHaveProperty("foundInPasses");
    ledger.close();
  });
});
