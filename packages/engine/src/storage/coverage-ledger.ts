import type { ScanReport } from "../shared/scan-report.js";
import { randomBytes } from "node:crypto";
import { ensureDatabaseDirectory } from "./db-directory.js";
import { resolveOsecDbPath } from "./database.js";
import { type ActiveLease, type AttachedReviewReservation } from "./batch-lease.js";
import { COVERAGE_INDEXES_SQL, COVERAGE_LEASES_SQL, SCHEMA_TABLES_SQL } from "./schema-migrations.js";
import { applyConcurrencyPragmas } from "./database-concurrency-policy.js";
import { createShimmedDatabase, type ShimmedDatabase } from "./wasm-shim.js";
import { appendUnitResults, insertRescanLink, readRescanLink, readUnitResults, UNIT_RESULTS_SQL, type NewUnitResult, type RescanLink, type UnitResult } from "./unit-results.js";

/** `claimed` is in-flight under a lease (reports treat it as pending); `failed` is parked after the coordinator retry cap (reports treat it as skipped). */
export type CoverageStatus = "pending" | "claimed" | "reviewed" | "skipped" | "failed";

export function attachedPinnedSourceScanId(sessionId: string): string {
  return `attached-source-${sessionId}`;
}

export interface LedgerScan {
  id: string;
  folder: string;
  label: string;
  gitHead?: string;
  gitBase?: string;
  attachedSelectionKey?: string;
  batchSize: number;
  budgetUsd: number;
  spentUsd: number;
  /** Every thread the scan started, in order (partial batches included). */
  threadIds: string[];
  executionMode?: "pinned-source";
  /** How the last run of the scan ended: completed, budget_exhausted, ceiling_stop, timed_out, failed or interrupted. Absent for a scan recorded before the status existed or still running. */
  status?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LedgerUnit {
  unitId: string;
  kind: string;
  path: string;
  startLine?: number;
  name?: string;
  files?: string[];
  batch: number;
  status: CoverageStatus;
  reason?: string;
  threadId?: string;
  updatedAt: string;
}

export interface NewLedgerUnit { id: string; kind: string; path: string; startLine?: number; name?: string; files?: string[]; batch: number }

interface Tally { total: number; reviewed: number; pending: number; skipped: number }
export interface CoverageSummary {
  scanId: string;
  entryPoints: Tally;
  otherGroups: Tally;
  byKind: Record<string, Tally>;
  /** Why entry points were not reached: reason to count. */
  notReached: Record<string, number>;
  /** True only when no unit is pending. */
  complete: boolean;
}

const emptyTally = (): Tally => ({ total: 0, reviewed: 0, pending: 0, skipped: 0 });

/** The counts of a ledger. `skipped` units are neither reviewed nor pending: they were set aside on purpose. */
export function summarizeCoverage(scanId: string, units: readonly LedgerUnit[]): CoverageSummary {
  const entryPoints = emptyTally();
  const otherGroups = emptyTally();
  const byKind: Record<string, Tally> = {};
  const notReached: Record<string, number> = {};
  for (const unit of units) {
    const tally = (byKind[unit.kind] ??= emptyTally());
    const group = unit.kind === "other" ? otherGroups : entryPoints;
    const status = reportStatus(unit.status);
    for (const target of [tally, group]) { target.total++; target[status]++; }
    if (status === "pending" && unit.kind !== "other") { const why = unit.status === "claimed" ? "claimed by a worker" : unit.reason ?? "not started"; notReached[why] = (notReached[why] ?? 0) + 1; }
  }
  return { scanId, entryPoints, otherGroups, byKind, notReached, complete: entryPoints.pending + otherGroups.pending === 0 };
}

const reasonList = (reasons: Record<string, number>): string => {
  const entries = Object.entries(reasons);
  return entries.length === 1 ? entries[0]![0] : entries.map(([reason, count]) => `${reason}: ${count}`).join(", ");
};

/**
 * What a report says about coverage, in plain words: "reviewed 41 of 57 entry points; 16 not reached (budget)". It never
 * says everything was reviewed while a unit is pending.
 */
export function coverageSentence(summary: CoverageSummary): string {
  const { entryPoints, otherGroups } = summary;
  const parts: string[] = [];
  if (entryPoints.total) {
    parts.push(`reviewed ${entryPoints.reviewed} of ${entryPoints.total} entry point${entryPoints.total === 1 ? "" : "s"}`);
    if (entryPoints.pending) parts.push(`${entryPoints.pending} not reached (${reasonList(summary.notReached)})`);
    if (entryPoints.skipped) parts.push(`${entryPoints.skipped} skipped`);
  }
  if (otherGroups.total) {
    const others = `${otherGroups.reviewed} of ${otherGroups.total} groups of other files reviewed`;
    parts.push(entryPoints.total ? others : `reviewed ${others.replace(" reviewed", "")}`);
    if (otherGroups.pending) parts.push(`${otherGroups.pending} not reached`);
  }
  if (!parts.length) return "no entry points found";
  return parts.join("; ");
}

type Row = Record<string, unknown>;
// A generic ledger write may observe a stale plan. Only the exact lease settlement can change these units.
const WITHOUT_PINNED_CLAIM = `AND NOT EXISTS (
  SELECT 1 FROM coverage_leases AS held
  WHERE held.scanId = coverage_units.scanId AND held.state = 'active' AND held.pinnedRunId IS NOT NULL
    AND coverage_units.reason = 'claimed by ' || held.leaseId
)`;

const optionalString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const optionalNumber = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

/** Reports fold claimed into pending so a leased batch still reads as not yet reviewed. */
function reportStatus(status: CoverageStatus): "pending" | "reviewed" | "skipped" {
  return status === "claimed" ? "pending" : status === "failed" ? "skipped" : status;
}

function parseList(value: unknown): string[] {
  try { const parsed: unknown = typeof value === "string" ? JSON.parse(value) : []; return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []; } catch { return []; }
}

function scanFromRow(row: Row): LedgerScan {
  const head = optionalString(row["gitHead"]);
  const base = optionalString(row["gitBase"]);
  const selectionKey = optionalString(row["attachedSelectionKey"]);
  return { id: String(row["id"]), folder: String(row["folder"]), label: String(row["label"]), ...(head ? { gitHead: head } : {}), ...(base ? { gitBase: base } : {}), ...(selectionKey ? { attachedSelectionKey: selectionKey } : {}), batchSize: Number(row["batchSize"]), budgetUsd: Number(row["budgetUsd"]), spentUsd: Number(row["spentUsd"]), threadIds: parseList(row["threadIds"]), ...(row["executionMode"] === "pinned-source" ? { executionMode: "pinned-source" as const } : {}), ...(optionalString(row["status"]) ? { status: optionalString(row["status"])! } : {}), createdAt: String(row["createdAt"]), updatedAt: String(row["updatedAt"]) };
}

function unitFromRow(row: Row): LedgerUnit {
  const files = optionalString(row["files"]);
  const startLine = optionalNumber(row["startLine"]);
  const name = optionalString(row["name"]);
  const reason = optionalString(row["reason"]);
  const threadId = optionalString(row["threadId"]);
  let parsed: string[] | undefined;
  try { parsed = files ? (JSON.parse(files) as string[]) : undefined; } catch { parsed = undefined; }
  return { unitId: String(row["unitId"]), kind: String(row["kind"]), path: String(row["path"]), ...(startLine !== undefined ? { startLine } : {}), ...(name ? { name } : {}), ...(parsed ? { files: parsed } : {}), batch: Number(row["batch"]), status: String(row["status"]) as CoverageStatus, ...(reason ? { reason } : {}), ...(threadId ? { threadId } : {}), updatedAt: String(row["updatedAt"]) };
}

export interface StandalonePiGroup {
  report: ScanReport;
  jsonFindings?: ScanReport["findings"];
  threadIds: string[];
  passes?: { requested: number; completed: number; failed: number };
  model: string;
  spentUsd: number | null;
  timedOut: boolean;
}

/** The coverage ledger of batched scans, in the findings database next to the scans it describes. */
export class CoverageLedger {
  readonly #db: ShimmedDatabase;
  #txDepth = 0;
  constructor(dbPath?: string) {
    const path = resolveOsecDbPath(dbPath);
    ensureDatabaseDirectory(path);
    this.#db = createShimmedDatabase(path);
    applyConcurrencyPragmas(this.#db);
    this.transaction(() => {
      this.#db.exec(SCHEMA_TABLES_SQL);
      this.#db.exec(COVERAGE_INDEXES_SQL);
      this.#db.exec(COVERAGE_LEASES_SQL);
      this.#db.exec(UNIT_RESULTS_SQL);
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS coverage_pi_groups (id TEXT PRIMARY KEY, reportJson TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS coverage_pi_group_scans (
          scanId TEXT PRIMARY KEY REFERENCES coverage_scans(id),
          groupId TEXT NOT NULL REFERENCES coverage_pi_groups(id)
        );
        CREATE TABLE IF NOT EXISTS coverage_pi_budget_bindings (
          budgetKey TEXT PRIMARY KEY,
          selectionKey TEXT NOT NULL,
          startedAtMs INTEGER,
          deadlineMs INTEGER
        );
        CREATE TABLE IF NOT EXISTS coverage_pi_group_engines (
          groupId TEXT PRIMARY KEY REFERENCES coverage_pi_groups(id),
          folder TEXT NOT NULL,
          engineKey TEXT NOT NULL
        );
      `);

      const bindingColumns = (this.#db.prepare("PRAGMA table_info(coverage_pi_budget_bindings)").all() as Row[]).map(column => String(column["name"]));
      if (!bindingColumns.includes("startedAtMs")) this.#db.exec("ALTER TABLE coverage_pi_budget_bindings ADD COLUMN startedAtMs INTEGER");
      if (!bindingColumns.includes("deadlineMs")) this.#db.exec("ALTER TABLE coverage_pi_budget_bindings ADD COLUMN deadlineMs INTEGER");

      const leaseColumns = (this.#db.prepare("PRAGMA table_info(coverage_leases)").all() as Row[]).map(column => String(column["name"]));
      if (!leaseColumns.includes("attachedReview")) this.#db.exec("ALTER TABLE coverage_leases ADD COLUMN attachedReview TEXT");
      if (!leaseColumns.includes("pinnedRunId")) this.#db.exec("ALTER TABLE coverage_leases ADD COLUMN pinnedRunId TEXT");

      const scanColumns = (this.#db.prepare("PRAGMA table_info(coverage_scans)").all() as Row[]).map(column => String(column["name"]));
      if (!scanColumns.includes("status")) this.#db.exec("ALTER TABLE coverage_scans ADD COLUMN status TEXT");
      if (!scanColumns.includes("threadIds")) this.#db.exec("ALTER TABLE coverage_scans ADD COLUMN threadIds TEXT");
      if (!scanColumns.includes("attachedSelectionKey")) this.#db.exec("ALTER TABLE coverage_scans ADD COLUMN attachedSelectionKey TEXT");
      if (!scanColumns.includes("attachedBatchKey")) this.#db.exec("ALTER TABLE coverage_scans ADD COLUMN attachedBatchKey TEXT");
      if (!scanColumns.includes("gitBase")) this.#db.exec("ALTER TABLE coverage_scans ADD COLUMN gitBase TEXT");
      if (!scanColumns.includes("executionMode")) this.#db.exec("ALTER TABLE coverage_scans ADD COLUMN executionMode TEXT");
      this.#db.exec("CREATE INDEX IF NOT EXISTS coverage_scans_attached_batch ON coverage_scans(attachedBatchKey) WHERE attachedBatchKey IS NOT NULL");

      const unitColumns = (this.#db.prepare("PRAGMA table_info(unit_results)").all() as Row[]).map(column => String(column["name"]));
      if (!unitColumns.includes("failureCause")) this.#db.exec("ALTER TABLE unit_results ADD COLUMN failureCause TEXT");
      if (!unitColumns.includes("error")) this.#db.exec("ALTER TABLE unit_results ADD COLUMN error TEXT");
    });
  }

  saveStandalonePiGroup(id: string, scanIds: readonly string[], group: StandalonePiGroup): void {
    this.transaction(() => {
      this.#db.prepare("INSERT INTO coverage_pi_groups(id, reportJson) VALUES (?, ?)").run(id, JSON.stringify(group));
      const link = this.#db.prepare("INSERT INTO coverage_pi_group_scans(scanId, groupId) VALUES (?, ?)");
      for (const scanId of scanIds) link.run(scanId, id);
    });
  }

  saveAttachedPiGroup(id: string, folder: string, engineKey: string, group: StandalonePiGroup): void {
    this.transaction(() => {
      this.#db.prepare("INSERT INTO coverage_pi_groups(id, reportJson) VALUES (?, ?)").run(id, JSON.stringify(group));
      this.#db.prepare("INSERT INTO coverage_pi_group_engines(groupId, folder, engineKey) VALUES (?, ?, ?)").run(id, folder, engineKey);
    });
  }

  attachedPiGroup(folder: string, engineKey: string, id?: string): { id: string; group: StandalonePiGroup } | undefined {
    const sql = `SELECT g.id, g.reportJson FROM coverage_pi_groups g
      JOIN coverage_pi_group_engines e ON e.groupId = g.id
      WHERE e.folder = ? AND e.engineKey = ?
      ${id === undefined ? "ORDER BY json_extract(g.reportJson, '$.report.startedAt') DESC, e.rowid DESC LIMIT 1" : "AND g.id = ?"}`;
    const row = this.#db.prepare(sql).get(folder, engineKey, ...(id === undefined ? [] : [id])) as { id: string; reportJson: string } | undefined;
    return row && { id: row.id, group: JSON.parse(row.reportJson) as StandalonePiGroup };
  }

  standalonePiGroup(ref: string, folder: string, byScan: boolean): { id: string; group: StandalonePiGroup } | undefined {
    const sql = `SELECT g.id, g.reportJson FROM coverage_pi_groups g
      JOIN coverage_pi_group_scans m ON m.groupId = g.id
      JOIN coverage_scans s ON s.id = m.scanId
      WHERE s.folder = ? AND ${byScan ? "s.id" : "g.id"} = ? LIMIT 1`;
    const row = this.#db.prepare(sql).get(folder, ref) as { id: string; reportJson: string } | undefined;
    return row && { id: row.id, group: JSON.parse(row.reportJson) as StandalonePiGroup };
  }

  createScan(input: { folder: string; label: string; gitHead?: string; gitBase?: string; batchSize: number; budgetUsd: number; executionMode?: "pinned-source"; attachedSessionId?: string; attachedSelectionKey?: string; attachedBatchKey?: string }, units: readonly NewLedgerUnit[], now = new Date()): LedgerScan {
    if (input.attachedSessionId !== undefined
      && (input.executionMode !== "pinned-source" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.attachedSessionId))) {
      throw new Error("Invalid attached pinned source scan.");
    }
    if (input.attachedBatchKey !== undefined
      && (!input.attachedSessionId || !/^[a-f0-9]{64}$/.test(input.attachedBatchKey))) {
      throw new Error("Invalid attached source batch key.");
    }
    const id = input.attachedSessionId === undefined ? `scan-${randomBytes(4).toString("hex")}` : attachedPinnedSourceScanId(input.attachedSessionId);
    const stamp = now.toISOString();
    this.transaction(() => {
      this.#db.prepare("INSERT INTO coverage_scans(id,folder,label,gitHead,batchSize,budgetUsd,spentUsd,createdAt,updatedAt,executionMode,gitBase,attachedSelectionKey,attachedBatchKey) VALUES(?,?,?,?,?,?,0,?,?,?,?,?,?)").run(id, input.folder, input.label, input.gitHead ?? null, input.batchSize, input.budgetUsd, stamp, stamp, input.executionMode ?? null, input.gitBase ?? null, input.attachedSelectionKey ?? null, input.attachedBatchKey ?? null);
      const insert = this.#db.prepare("INSERT OR IGNORE INTO coverage_units(scanId,unitId,kind,path,startLine,name,files,batch,status,updatedAt) VALUES(?,?,?,?,?,?,?,?,'pending',?)");
      for (const unit of units) insert.run(id, unit.id, unit.kind, unit.path, unit.startLine ?? null, unit.name ?? null, unit.files ? JSON.stringify(unit.files) : null, unit.batch, stamp);
    });
    return this.getScan(id)!;
  }

  /** Allow the original command to choose the compatibility path only before any durable attempt exists. */
  disableUnusedPinnedSource(scanId: string): boolean {
    return this.transaction(() => {
      const scan = this.getScan(scanId);
      if (scan?.executionMode !== "pinned-source" || scan.threadIds.length || scan.spentUsd !== 0
        || this.#db.prepare("SELECT 1 FROM coverage_leases WHERE scanId = ? LIMIT 1").all(scanId).length) return false;
      this.#db.prepare("UPDATE coverage_scans SET executionMode = NULL WHERE id = ?").run(scanId);
      return true;
    });
  }

  /** Bind the source, cap and signed deadline in the reservation transaction. */
  bindAttachedMultipassBudget(budgetKey: string, selectionKey: string, nowMs: number, policyTimeoutMs?: number): { deadlineMs?: number } | undefined {
    this.#db.prepare("INSERT OR IGNORE INTO coverage_pi_budget_bindings(budgetKey, selectionKey, startedAtMs) VALUES (?, ?, ?)")
      .run(budgetKey, selectionKey, nowMs);
    const row = this.#db.prepare("SELECT selectionKey, startedAtMs, deadlineMs FROM coverage_pi_budget_bindings WHERE budgetKey = ?").get(budgetKey) as Row;
    if (row["selectionKey"] !== selectionKey) return;
    const existing = this.#db.prepare("SELECT MIN(createdAt) AS startedAt FROM coverage_scans WHERE attachedBatchKey = ?").get(budgetKey) as Row;
    const startedAtMs = typeof row["startedAtMs"] === "number" ? row["startedAtMs"]
      : typeof existing["startedAt"] === "string" ? Date.parse(existing["startedAt"]) : nowMs;
    const deadlineMs = Math.min(typeof row["deadlineMs"] === "number" ? row["deadlineMs"] : Infinity,
      policyTimeoutMs === undefined ? Infinity : startedAtMs + policyTimeoutMs);
    const deadline = Number.isFinite(deadlineMs) ? deadlineMs : undefined;
    this.#db.prepare("UPDATE coverage_pi_budget_bindings SET startedAtMs = ?, deadlineMs = ? WHERE budgetKey = ?")
      .run(startedAtMs, deadline ?? null, budgetKey);
    return { deadlineMs: deadline };
  }

  /** Read inside the same write transaction that creates the next attached review reservation. */
  attachedBatchExposureUsd(batchKey: string): number {
    const row = this.#db.prepare(`
      SELECT COALESCE(SUM(scan.spentUsd), 0) + COALESCE(SUM((
        SELECT SUM(lease.budgetShareUsd)
        FROM coverage_leases lease
        WHERE lease.scanId = scan.id AND lease.state = 'active'
      )), 0) AS exposure
      FROM coverage_scans scan
      WHERE scan.attachedBatchKey = ?
    `).all(batchKey)[0] as Row;
    return Number(row["exposure"]);
  }

  getScan(id: string): LedgerScan | undefined {
    const row = this.#db.prepare("SELECT * FROM coverage_scans WHERE id = ?").all(id)[0] as Row | undefined;
    return row ? scanFromRow(row) : undefined;
  }

  /** The newest scan of this folder, or of any folder when none is named. */
  latestScan(folder?: string): LedgerScan | undefined {
    const row = (folder === undefined
      ? this.#db.prepare("SELECT * FROM coverage_scans ORDER BY createdAt DESC, rowid DESC LIMIT 1").all()
      : this.#db.prepare("SELECT * FROM coverage_scans WHERE folder = ? ORDER BY createdAt DESC, rowid DESC LIMIT 1").all(folder))[0] as Row | undefined;
    return row ? scanFromRow(row) : undefined;
  }

  /** The newest scans first, for a message that lists what can be named. */
  recentScans(limit = 8): LedgerScan[] {
    return (this.#db.prepare("SELECT * FROM coverage_scans ORDER BY createdAt DESC, rowid DESC LIMIT ?").all(limit) as Row[]).map(scanFromRow);
  }

  /** The scan that has this thread among its threads, if any: a thread id names its batched scan. */
  scanOfThread(threadId: string): LedgerScan | undefined {
    for (const scan of this.recentScans(500)) if (scan.threadIds.includes(threadId)) return scan;
    return undefined;
  }

  units(scanId: string, status?: CoverageStatus): LedgerUnit[] {
    const rows = status
      ? this.#db.prepare("SELECT * FROM coverage_units WHERE scanId = ? AND status = ? ORDER BY batch, path, COALESCE(startLine,0), unitId").all(scanId, status)
      : this.#db.prepare("SELECT * FROM coverage_units WHERE scanId = ? ORDER BY batch, path, COALESCE(startLine,0), unitId").all(scanId);
    return (rows as Row[]).map(unitFromRow);
  }

  mark(scanId: string, unitIds: readonly string[], update: { status: CoverageStatus; reason?: string; threadId?: string }, now = new Date()): void {
    const stamp = now.toISOString();
    this.transaction(() => {
      const statement = this.#db.prepare(`UPDATE coverage_units SET status = ?, reason = ?, threadId = COALESCE(?, threadId), updatedAt = ? WHERE scanId = ? AND unitId = ? ${WITHOUT_PINNED_CLAIM}`);
      for (const id of unitIds) statement.run(update.status, update.reason ?? null, update.threadId ?? null, stamp, scanId, id);
      this.#db.prepare("UPDATE coverage_scans SET updatedAt = ? WHERE id = ?").run(stamp, scanId);
    });
  }

  /** Why the still-pending units of a scan have not been reviewed (only those with no reason yet). */
  setPendingReason(scanId: string, reason: string, now = new Date()): void {
    this.#db.prepare("UPDATE coverage_units SET reason = ?, updatedAt = ? WHERE scanId = ? AND status = 'pending' AND reason IS NULL").run(reason, now.toISOString(), scanId);
  }

  /** Remember a thread the scan started, so a later report reads its findings even when a unit moved on to another thread. */
  addThread(scanId: string, threadId: string, now = new Date()): void {
    this.transaction(() => {
      const current = this.getScan(scanId)?.threadIds ?? [];
      if (current.includes(threadId)) return;
      this.#db.prepare("UPDATE coverage_scans SET threadIds = ?, updatedAt = ? WHERE id = ?").run(JSON.stringify([...current, threadId]), now.toISOString(), scanId);
    });
  }

  /** How the last run of the scan ended; `0 scan --coverage` lists it. */
  setStatus(scanId: string, status: string, now = new Date()): void {
    this.#db.prepare("UPDATE coverage_scans SET status = ?, updatedAt = ? WHERE id = ?").run(status, now.toISOString(), scanId);
  }

  addSpend(scanId: string, usd: number, now = new Date()): void {
    this.#db.prepare("UPDATE coverage_scans SET spentUsd = spentUsd + ?, updatedAt = ? WHERE id = ?").run(usd, now.toISOString(), scanId);
  }

  summary(scanId: string): CoverageSummary { return summarizeCoverage(scanId, this.units(scanId)); }

  /** Append what finished units produced. Rows are never updated afterwards. */
  appendUnitResults(rows: readonly NewUnitResult[]): void { appendUnitResults(this.#db, rows, this.#txDepth > 0); }

  unitResults(scanId: string, unitId?: string): UnitResult[] { return readUnitResults(this.#db, scanId, unitId); }

  /** Record that `scanId` rescans `previousScanId` (all units, or the named ones) with this model and settings. */
  linkRescan(link: Omit<RescanLink, "createdAt">, now = new Date()): void { insertRescanLink(this.#db, { ...link, createdAt: now.toISOString() }); }

  rescanLink(scanId: string): RescanLink | undefined { return readRescanLink(this.#db, scanId); }

  /** The newest scan that records `scanId` as the scan it rescans. Absent when nothing rescans it. */
  nextRescan(scanId: string): string | undefined {
    const row = this.#db.prepare("SELECT scanId FROM coverage_rescans WHERE previousScanId = ? ORDER BY createdAt DESC").all(scanId)[0] as { scanId?: unknown } | undefined;
    return typeof row?.scanId === "string" ? row.scanId : undefined;
  }

  /** The scans a rescan builds on, oldest first, ending with the scan itself. A scan that is not a rescan is a chain of one. */
  scanChain(scanId: string): LedgerScan[] {
    const chain: LedgerScan[] = [];
    const seen = new Set<string>();
    for (let id: string | undefined = scanId; id && !seen.has(id); id = this.rescanLink(id)?.previousScanId) {
      seen.add(id);
      const scan = this.getScan(id);
      if (!scan) break;
      chain.unshift(scan);
    }
    return chain;
  }

  /** Active leases of a scan (coordinator only). */
  activeLeases(scanId: string): ActiveLease[] {
    return (this.#db.prepare("SELECT * FROM coverage_leases WHERE scanId = ? AND state = 'active' ORDER BY batch").all(scanId) as Row[]).map(leaseFromRow);
  }

  /** Read a terminal local run by the id the coordinator reserved before inference. */
  pinnedSourceReceipt(runId: string): unknown {
    const row = this.#db.prepare("SELECT summary FROM scans WHERE id = ? AND status = 'completed'").all(runId)[0] as Row | undefined;
    if (typeof row?.["summary"] !== "string") return undefined;
    try {
      const summary = JSON.parse(row["summary"]);
      if (summary?.source === "pi-committed-batch" || summary?.source === "pi-committed-review") return summary.receipt;
    } catch { /* An unreadable receipt leaves its authorization held. */ }
    return undefined;
  }

  activeLease(leaseId: string): ActiveLease | undefined {
    const row = this.#db.prepare("SELECT * FROM coverage_leases WHERE leaseId = ? AND state = 'active'").all(leaseId)[0] as Row | undefined;
    return row ? leaseFromRow(row) : undefined;
  }

  /** Any lease this coordinator issued, whatever its state, until purged. */
  leaseRecord(leaseId: string): { lease: ActiveLease; state: "active" | "expired" | "released" | "completed" } | undefined {
    const row = this.#db.prepare("SELECT * FROM coverage_leases WHERE leaseId = ?").all(leaseId)[0] as Row | undefined;
    return row ? { lease: leaseFromRow(row), state: String(row["state"]) as "active" | "expired" | "released" | "completed" } : undefined;
  }

  activeLeaseForBatch(scanId: string, batch: number): ActiveLease | undefined {
    const row = this.#db.prepare("SELECT * FROM coverage_leases WHERE scanId = ? AND batch = ? AND state = 'active'").all(scanId, batch)[0] as Row | undefined;
    return row ? leaseFromRow(row) : undefined;
  }

  /** Insert or replace an active lease row. Caller owns the transaction with mark(). */
  putActiveLease(lease: ActiveLease): void {
    this.#db.prepare(
      "INSERT INTO coverage_leases(leaseId,scanId,batch,unitIds,budgetShareUsd,expiresAtMs,createdAtMs,state,pinnedRunId,attachedReview) VALUES(?,?,?,?,?,?,?,'active',?,?) ON CONFLICT(leaseId) DO UPDATE SET budgetShareUsd=excluded.budgetShareUsd, expiresAtMs=excluded.expiresAtMs, unitIds=excluded.unitIds",
    ).run(lease.leaseId, lease.scanId, lease.batch, JSON.stringify(lease.unitIds), lease.budgetShareUsd, lease.expiresAtMs, lease.createdAtMs, lease.pinnedRunId ?? null, lease.attachedReview ? JSON.stringify(lease.attachedReview) : null);
  }

  /**
   * Move claimed units of `leaseId` to `update`. Only units still `claimed` by that lease change, so a unit that a resume or
   * another result already settled is never reverted. Returns the ids actually changed.
   */
  settleClaimed(scanId: string, leaseId: string, unitIds: readonly string[], update: { status: CoverageStatus; reason?: string; threadId?: string }, now = new Date()): string[] {
    const stamp = now.toISOString();
    return this.transaction(() => {
      const changed: string[] = [];
      const select = this.#db.prepare("SELECT 1 AS ok FROM coverage_units WHERE scanId = ? AND unitId = ? AND status = 'claimed' AND reason = ?");
      const set = this.#db.prepare("UPDATE coverage_units SET status = ?, reason = ?, threadId = COALESCE(?, threadId), updatedAt = ? WHERE scanId = ? AND unitId = ?");
      for (const id of unitIds) {
        if (!select.all(scanId, id, claimReason(leaseId))[0]) continue;
        set.run(update.status, update.reason ?? null, update.threadId ?? null, stamp, scanId, id);
        changed.push(id);
      }
      this.#db.prepare("UPDATE coverage_scans SET updatedAt = ? WHERE id = ?").run(stamp, scanId);
      return changed;
    });
  }

  /** `--resume` takes a scan back from a coordinator: drop its leases and return claimed units to pending. */
  releaseClaims(scanId: string, now = new Date()): void {
    const stamp = now.toISOString();
    this.transaction(() => {
      const unresolved = this.activeLeases(scanId).filter(lease => lease.pinnedRunId !== undefined);
      if (unresolved.length) {
        const reserved = unresolved.reduce((total, lease) => total + lease.budgetShareUsd, 0);
        throw new Error(`Scan ${scanId} has ${unresolved.length} committed-source batch${unresolved.length === 1 ? "" : "es"} with unresolved usage and $${Number(reserved.toFixed(6))} reserved. Resume is blocked to prevent replay.`);
      }
      this.#db.prepare("UPDATE coverage_leases SET state = 'released', closedAtMs = ? WHERE scanId = ? AND state = 'active'").run(now.getTime(), scanId);
      this.#db.prepare("UPDATE coverage_units SET status = 'pending', reason = 'claim released on resume', updatedAt = ? WHERE scanId = ? AND status = 'claimed'").run(stamp, scanId);
    });
  }

  /** Close a lease without forgetting it (completing also moves an expired or released lease, for a late result): it stays recognisable as issued until purgeClosedLeases drops it. */
  closeLease(leaseId: string, state: "expired" | "completed", atMs: number): void {
    this.#db.prepare("UPDATE coverage_leases SET state = ?, closedAtMs = ? WHERE leaseId = ? AND (state = 'active' OR ? = 'completed')").run(state, atMs, leaseId, state);
  }

  /** Forget closed leases of a scan that closed before `beforeMs`. */
  purgeClosedLeases(scanId: string, beforeMs: number): void {
    this.#db.prepare("DELETE FROM coverage_leases WHERE scanId = ? AND state != 'active' AND closedAtMs < ?").run(scanId, beforeMs);
  }

  /**
   * A late success: mark these units reviewed unless they already are. Units still pending, claimed by another lease or
   * parked as failed are revived (the work was done and paid for); reviewed and skipped units are left alone.
   * Returns the ids changed.
   */
  reviveAsReviewed(scanId: string, unitIds: readonly string[], threadId: string | undefined, now = new Date()): string[] {
    const stamp = now.toISOString();
    return this.transaction(() => {
      const changed: string[] = [];
      const select = this.#db.prepare("SELECT status FROM coverage_units WHERE scanId = ? AND unitId = ?");
      const set = this.#db.prepare(`UPDATE coverage_units SET status = 'reviewed', reason = NULL, threadId = COALESCE(?, threadId), updatedAt = ? WHERE scanId = ? AND unitId = ? ${WITHOUT_PINNED_CLAIM}`);
      for (const id of unitIds) {
        const status = (select.all(scanId, id)[0] as Row | undefined)?.["status"];
        if (status !== "pending" && status !== "claimed" && status !== "failed") continue;
        const updated = set.run(threadId ?? null, stamp, scanId, id);
        if (updated.changes > 0) changed.push(id);
      }
      this.#db.prepare("UPDATE coverage_scans SET updatedAt = ? WHERE id = ?").run(stamp, scanId);
      return changed;
    });
  }

  /** Units of a scan that are not reviewed yet. */
  unreviewedAmong(scanId: string, unitIds: readonly string[]): string[] {
    const wanted = new Set(unitIds);
    return this.units(scanId).filter(unit => wanted.has(unit.unitId) && unit.status !== "reviewed").map(unit => unit.unitId);
  }

  /**
   * Run `fn` inside one BEGIN IMMEDIATE transaction, so the write lock is taken before any read and concurrent
   * coordinators (other processes on the same file) serialize instead of reading stale state. Re-entrant: nested callers join the open
   * transaction so mark/addThread/addSpend compose under the coordinator.
   */
  transaction<T>(fn: () => T): T {
    if (this.#txDepth > 0) return fn();
    this.#txDepth++;
    try { return this.#db.transaction(fn).immediate(); }
    finally { this.#txDepth--; }
  }

  /** Persist findings a worker uploaded with a batch result. */
  appendBatchFindings(input: { scanId: string; batch: number; leaseId: string; late: boolean; findings: unknown }, now = new Date()): string {
    const id = `bf-${randomBytes(4).toString("hex")}`;
    this.#db.prepare(
      "INSERT INTO coverage_batch_findings(id,scanId,batch,leaseId,late,findingsJson,createdAt) VALUES(?,?,?,?,?,?,?)",
    ).run(id, input.scanId, input.batch, input.leaseId, input.late ? 1 : 0, JSON.stringify(input.findings ?? []), now.toISOString());
    return id;
  }

  batchFindings(scanId: string, batch?: number): Array<{ id: string; batch: number; leaseId: string; late: boolean; findings: unknown; createdAt: string }> {
    const rows = (batch === undefined
      ? this.#db.prepare("SELECT * FROM coverage_batch_findings WHERE scanId = ? ORDER BY createdAt, rowid").all(scanId)
      : this.#db.prepare("SELECT * FROM coverage_batch_findings WHERE scanId = ? AND batch = ? ORDER BY createdAt, rowid").all(scanId, batch)) as Row[];
    return rows.map(row => ({
      id: String(row["id"]),
      batch: Number(row["batch"]),
      leaseId: String(row["leaseId"]),
      late: Number(row["late"]) === 1,
      findings: (() => { try { return JSON.parse(String(row["findingsJson"])) as unknown; } catch { return []; } })(),
      createdAt: String(row["createdAt"]),
    }));
  }

  close(): void { this.#db.close(); }
}

/** The `reason` a claimed unit carries: which lease owns the claim. */
export function claimReason(leaseId: string): string { return `claimed by ${leaseId}`; }

function attachedReviewFromRow(raw: unknown): AttachedReviewReservation | undefined {
  if (typeof raw !== "string") return;
  try {
    const item = JSON.parse(raw) as Partial<AttachedReviewReservation>;
    if (typeof item.engineId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(item.engineId)
        && typeof item.sessionId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(item.sessionId)
        && Number.isSafeInteger(item.files) && item.files! > 0 && item.files! <= 40
        && typeof item.pathsDigest === "string" && /^[a-f0-9]{64}$/.test(item.pathsDigest)
        && typeof item.model === "string" && item.model.length > 0 && item.model.length <= 256) return item as AttachedReviewReservation;
  } catch { /* An invalid association never releases the reservation. */ }
}

function leaseFromRow(row: Row): ActiveLease {
  const attachedReview = attachedReviewFromRow(row["attachedReview"]);
  return {
    status: "active",
    leaseId: String(row["leaseId"]),
    scanId: String(row["scanId"]),
    batch: Number(row["batch"]),
    unitIds: parseList(row["unitIds"]),
    budgetShareUsd: Number(row["budgetShareUsd"]),
    expiresAtMs: Number(row["expiresAtMs"]),
    createdAtMs: Number(row["createdAtMs"]),
    ...(attachedReview ? { attachedReview } : {}),
    ...(optionalString(row["pinnedRunId"]) ? { pinnedRunId: optionalString(row["pinnedRunId"])! } : {}),
  };
}
