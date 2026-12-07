/**
 * The append-only record of what each unit of a batched scan produced, and the links between a scan and the rescan of it.
 *
 * `unit_results` is a log: one row each time a unit's batch finishes an attempt (retry 1 then 2 of the same run, a resume, a
 * rescan, or a fallback re-run). A row is never updated afterwards (a trigger refuses it), so a later attempt adds a row and
 * never replaces what an earlier one wrote. `failureCause` and `error` record why a non-reviewed attempt failed; `error` is
 * redacted before it is stored. `coverage_rescans` says which earlier scan a rescan continues and with which model and
 * settings it was started.
 *
 * This is its own additive migration: the tables are created with IF NOT EXISTS next to the coverage ledger, so a database
 * written by an older version gains them the first time the ledger is opened and no existing table is altered. Columns added
 * later are applied with ALTER TABLE when the ledger opens.
 */
import type { ShimmedDatabase } from "./wasm-shim.js";

export const UNIT_RESULTS_SQL = `
CREATE TABLE IF NOT EXISTS unit_results (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  scanId TEXT NOT NULL,
  unitId TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  threadId TEXT,
  model TEXT NOT NULL,
  settingsHash TEXT NOT NULL,
  settings TEXT,
  findingIds TEXT NOT NULL,
  costUsd REAL,
  inputTokens INTEGER,
  outputTokens INTEGER,
  batchUnits INTEGER NOT NULL DEFAULT 1,
  startedAt TEXT NOT NULL,
  finishedAt TEXT NOT NULL,
  outcome TEXT NOT NULL,
  failureCause TEXT,
  error TEXT,
  UNIQUE(scanId, unitId, attempt)
);
CREATE INDEX IF NOT EXISTS idx_unit_results_scan ON unit_results(scanId, unitId);
CREATE TRIGGER IF NOT EXISTS unit_results_append_only BEFORE UPDATE ON unit_results
BEGIN SELECT RAISE(ABORT, 'unit_results is append-only'); END;
CREATE TABLE IF NOT EXISTS coverage_rescans (
  scanId TEXT PRIMARY KEY,
  previousScanId TEXT NOT NULL,
  unitIds TEXT,
  model TEXT NOT NULL,
  settingsHash TEXT NOT NULL,
  createdAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coverage_rescans_prev ON coverage_rescans(previousScanId);
`;

export type UnitOutcome = "reviewed" | "not-opened" | "failed" | "budget" | "time limit" | "timeout" | "refused";

export interface NewUnitResult {
  scanId: string;
  unitId: string;
  threadId?: string;
  model: string;
  settingsHash: string;
  settings?: Record<string, unknown>;
  findingIds: readonly string[];
  /** This unit's share of its batch's cost; undefined when the thread reported none. */
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** How many units shared the thread that reviewed this one. */
  batchUnits: number;
  startedAt: string;
  finishedAt: string;
  outcome: UnitOutcome;
  /** Why this attempt did not review the unit; absent when the outcome is reviewed or not-opened. */
  failureCause?: string;
  /** Final error text for the attempt, with secrets removed. */
  error?: string;
}

export interface UnitResult extends Omit<NewUnitResult, "findingIds"> { attempt: number; findingIds: string[] }

export interface RescanLink { scanId: string; previousScanId: string; /** Absent when every unit was queued. */ unitIds?: string[]; model: string; settingsHash: string; createdAt: string }

type Row = Record<string, unknown>;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
const list = (value: unknown): string[] => {
  try { const parsed: unknown = typeof value === "string" ? JSON.parse(value) : []; return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []; } catch { return []; }
};

export function appendUnitResults(db: ShimmedDatabase, rows: readonly NewUnitResult[], inTransaction = false): void {
  if (!rows.length) return;
  const run = <T>(fn: () => T): T => (inTransaction ? fn() : db.transaction(fn)());
  run(() => {
    const next = db.prepare("SELECT COALESCE(MAX(attempt),0)+1 AS n FROM unit_results WHERE scanId = ? AND unitId = ?");
    const insert = db.prepare("INSERT INTO unit_results(scanId,unitId,attempt,threadId,model,settingsHash,settings,findingIds,costUsd,inputTokens,outputTokens,batchUnits,startedAt,finishedAt,outcome,failureCause,error) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const row of rows) {
      const attempt = Number((next.all(row.scanId, row.unitId)[0] as Row | undefined)?.["n"] ?? 1);
      insert.run(row.scanId, row.unitId, attempt, row.threadId ?? null, row.model, row.settingsHash, row.settings ? JSON.stringify(row.settings) : null, JSON.stringify(row.findingIds), row.costUsd ?? null, row.inputTokens ?? null, row.outputTokens ?? null, row.batchUnits, row.startedAt, row.finishedAt, row.outcome, row.failureCause ?? null, row.error ?? null);
    }
  });
}

export function readUnitResults(db: ShimmedDatabase, scanId: string, unitId?: string): UnitResult[] {
  const rows = (unitId === undefined
    ? db.prepare("SELECT * FROM unit_results WHERE scanId = ? ORDER BY seq").all(scanId)
    : db.prepare("SELECT * FROM unit_results WHERE scanId = ? AND unitId = ? ORDER BY seq").all(scanId, unitId)) as Row[];
  return rows.map(row => {
    const threadId = text(row["threadId"]), cost = num(row["costUsd"]), input = num(row["inputTokens"]), output = num(row["outputTokens"]);
    const failureCause = text(row["failureCause"]), error = text(row["error"]);
    let settings: Record<string, unknown> | undefined;
    try { const parsed: unknown = typeof row["settings"] === "string" ? JSON.parse(row["settings"]) : undefined; settings = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined; } catch { settings = undefined; }
    return {
      scanId: String(row["scanId"]), unitId: String(row["unitId"]), attempt: Number(row["attempt"]), ...(threadId ? { threadId } : {}), model: String(row["model"]), settingsHash: String(row["settingsHash"]),
      ...(settings ? { settings } : {}), findingIds: list(row["findingIds"]), ...(cost !== undefined ? { costUsd: cost } : {}), ...(input !== undefined ? { inputTokens: input } : {}), ...(output !== undefined ? { outputTokens: output } : {}),
      batchUnits: Number(row["batchUnits"]), startedAt: String(row["startedAt"]), finishedAt: String(row["finishedAt"]), outcome: String(row["outcome"]) as UnitOutcome,
      ...(failureCause ? { failureCause } : {}), ...(error ? { error } : {}),
    };
  });
}

export function insertRescanLink(db: ShimmedDatabase, link: RescanLink): void {
  db.prepare("INSERT INTO coverage_rescans(scanId,previousScanId,unitIds,model,settingsHash,createdAt) VALUES(?,?,?,?,?,?)").run(link.scanId, link.previousScanId, link.unitIds ? JSON.stringify(link.unitIds) : null, link.model, link.settingsHash, link.createdAt);
}

export function readRescanLink(db: ShimmedDatabase, scanId: string): RescanLink | undefined {
  const row = db.prepare("SELECT * FROM coverage_rescans WHERE scanId = ?").all(scanId)[0] as Row | undefined;
  if (!row) return undefined;
  const unitIds = text(row["unitIds"]);
  return { scanId: String(row["scanId"]), previousScanId: String(row["previousScanId"]), ...(unitIds ? { unitIds: list(unitIds) } : {}), model: String(row["model"]), settingsHash: String(row["settingsHash"]), createdAt: String(row["createdAt"]) };
}
