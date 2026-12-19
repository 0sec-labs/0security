// The shared findings record for server replicas (HA phase 4, see docs/design/ha-server.md "Findings database").
//
// Writers keep writing to their local SQLite databases. With a shared database, a replica publishes the rows
// those databases record (scans, findings, verdicts, triage history) into the record, and pulls the record
// back into a local read copy. Triage and workflow decisions belong to the record: a publish never overwrites
// them. This file holds the interface, the rules both stores share, and an in-memory store for tests.
import { randomUUID } from "node:crypto";
import { effectiveTriageStatus } from "../shared/triage-expiry.js";
import { normalizeWorkflowStatus, type WorkflowStatus } from "./finding-helpers.js";
import type { FindingHistoryInput } from "./repositories/findings-server-repository.js";
import type { FindingTriageStatus } from "../shared/index.js";

export type RecordKind = "scan" | "finding" | "verdict" | "history";
export type RecordRow = Record<string, unknown>;
export interface RecordEntry { kind: RecordKind; id: string; row: RecordRow }
export interface PulledEntry extends RecordEntry { seq: string }
/** Entries past a cursor, oldest first. `cursor` is the sequence of the last entry, or the input cursor when none. */
export interface PulledRecord { entries: PulledEntry[]; cursor: string }

/** The SQLite table each kind is stored in, locally and in the read copy. */
export const RECORD_TABLES: Readonly<Record<RecordKind, string>> = { scan: "scans", finding: "findings", verdict: "verdicts", history: "finding_history" };
/** Order to apply kinds in, so a row's parent exists first. */
export const RECORD_KIND_ORDER: readonly RecordKind[] = ["scan", "finding", "verdict", "history"];

/** Columns of a finding the record owns once the finding is published. */
export const TRIAGE_COLUMNS = ["triageStatus", "triageNote", "triageExpiresAt", "triageApprover", "triagedAt", "workflowStatus", "workflowAssignee", "workflowUpdatedAt"] as const;

/** What a triage or workflow change did to a family: the newest row before and after, and how many rows it changed. */
export interface FamilyChange { before: RecordRow; after: RecordRow; rows: number }
/** Labels of the newest row of a family that came from an ingest, for history rows. */
export interface FamilyLabels { repo: string | null; source: string | null }
/** Builds the history row of a change, inside the same transaction, or null for none. */
export type FamilyHistory = (change: { before: RecordRow; after: RecordRow; labels: FamilyLabels | null }) => Omit<FindingHistoryInput, "fingerprint"> | null;

export interface FamilyTriageInput {
  fingerprint: string;
  triageStatus: FindingTriageStatus;
  triageNote?: string;
  details?: { expiresAt?: string; approver?: string };
  history?: FamilyHistory;
}
export interface FamilyWorkflowInput {
  fingerprint: string;
  workflowStatus: WorkflowStatus;
  workflowAssignee?: string | null;
  history?: FamilyHistory;
}

/** The shared findings record. Implemented in memory here and on PostgreSQL in the enterprise package. */
export interface FindingsRecordStore {
  /** Upsert rows in one transaction. Returns how many rows changed. */
  publish(entries: readonly RecordEntry[]): Promise<number>;
  /** Rows changed after `cursor` ("0" for all), oldest first, at most `limit`. */
  pull(cursor: string, limit?: number): Promise<PulledRecord>;
  /** Apply a triage decision to every row of a family. Null when the record has no row with this fingerprint. */
  triageFamily(input: FamilyTriageInput): Promise<FamilyChange | null>;
  /** Apply a workflow change to every row of a family. Null when the record has no row with this fingerprint. */
  workflowFamily(input: FamilyWorkflowInput): Promise<FamilyChange | null>;
  close(): Promise<void>;
}

function text(value: unknown): string { return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value); }
function num(value: unknown): number { const n = Number(value); return Number.isFinite(n) ? n : 0; }

/** The newest row of a family: highest timestamp, then highest id. Matches `getLatestFindingByFingerprint`. */
export function latestRecordRow<T extends RecordRow>(rows: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const row of rows) {
    if (!best || num(row.timestamp) > num(best.timestamp) || (num(row.timestamp) === num(best.timestamp) && text(row.id) > text(best.id))) best = row;
  }
  return best;
}

function pick(row: RecordRow): RecordRow {
  const out: RecordRow = {};
  for (const key of TRIAGE_COLUMNS) out[key] = row[key] ?? null;
  return out;
}

/**
 * The row to store for a published finding. A row the record already has keeps its decision. A new row of a
 * known family takes the family's decision unless an acceptance has lapsed, as `saveFinding` does locally.
 * Otherwise the local row is stored as it is.
 */
export function mergePublishedFinding(local: RecordRow, existing: RecordRow | undefined, familyLatest: RecordRow | undefined, now: number = Date.now()): RecordRow {
  if (existing) return { ...local, ...pick(existing) };
  if (familyLatest) {
    const stored = typeof familyLatest.triageStatus === "string" ? familyLatest.triageStatus : "new";
    const lapsed = effectiveTriageStatus(familyLatest as { triageStatus?: string; triageExpiresAt?: string | null }, now) !== stored;
    if (!lapsed) return { ...local, ...pick(familyLatest) };
  }
  return { ...local };
}

/** The columns a triage decision sets on every row of a family. Same rules as `updateFindingTriageByFingerprint`. */
export function triagePatch(latest: RecordRow, input: Pick<FamilyTriageInput, "triageStatus" | "triageNote" | "details">, nowIso: string): RecordRow {
  const status = input.triageStatus;
  const workflowStatus = status === "suppressed" ? "cancelled" : status === "new" && latest.workflowStatus === "cancelled" ? "backlog" : null;
  return {
    triageStatus: status,
    triageNote: input.triageNote ?? null,
    triageExpiresAt: status === "new" ? null : input.details?.expiresAt ?? null,
    triageApprover: status === "new" ? null : input.details?.approver ?? null,
    triagedAt: nowIso,
    ...(workflowStatus ? { workflowStatus, workflowUpdatedAt: nowIso } : {}),
  };
}

/** The columns a workflow change sets on every row of a family. Same rules as `updateFindingWorkflowByFingerprint`. */
export function workflowPatch(input: Pick<FamilyWorkflowInput, "workflowStatus" | "workflowAssignee">, nowIso: string): RecordRow {
  const workflowStatus = normalizeWorkflowStatus(input.workflowStatus);
  const triageStatus = workflowStatus === "done" ? "accepted" : workflowStatus === "cancelled" ? "suppressed" : "new";
  return {
    workflowStatus,
    workflowAssignee: input.workflowAssignee ?? null,
    workflowUpdatedAt: nowIso,
    triageStatus,
    triagedAt: triageStatus === "new" ? null : nowIso,
    triageExpiresAt: null,
    triageApprover: null,
  };
}

/** Labels of the newest ingested row of a family, as `repoOfFingerprint` reads them. */
export function familyLabels(rows: readonly RecordRow[]): FamilyLabels | null {
  const latest = latestRecordRow(rows.filter(row => typeof row.repo === "string" && row.repo));
  return latest ? { repo: text(latest.repo), source: typeof latest.source === "string" ? latest.source : null } : null;
}

/** A history row as stored in `finding_history`. */
export function historyRow(fingerprint: string, input: Omit<FindingHistoryInput, "fingerprint">, nowIso: string): RecordRow {
  return {
    id: randomUUID(), fingerprint, ts: input.ts ?? nowIso, actor: input.actor, action: input.action,
    reason: input.reason ?? null, expiresAt: input.expiresAt ?? null, prevState: input.prevState ?? null,
    newState: input.newState ?? null, repo: input.repo ?? null, source: input.source ?? null,
  };
}

/** JSON with sorted keys and without empty values, so two rows with the same values compare equal. */
export function canonicalRecordJson(row: RecordRow): string {
  return JSON.stringify(Object.keys(row).sort().reduce<RecordRow>((out, key) => { if (row[key] !== null && row[key] !== undefined) out[key] = row[key]; return out; }, {}));
}

/** The pure rules a store needs, passed to the PostgreSQL store so both stores apply the same ones. */
export const FINDINGS_RECORD_KIT = { mergePublishedFinding, triagePatch, workflowPatch, latestRecordRow, familyLabels, historyRow, canonicalRecordJson } as const;
export type FindingsRecordKit = typeof FINDINGS_RECORD_KIT;

/** Validate an entry before it is stored: a known kind, an id and a row whose id matches. */
export function assertRecordEntry(entry: RecordEntry): void {
  if (!(entry.kind in RECORD_TABLES)) throw new Error(`Unknown record kind: ${String(entry.kind)}`);
  if (typeof entry.id !== "string" || !entry.id || entry.id.length > 512) throw new Error("A record entry needs an id.");
  if (!entry.row || typeof entry.row !== "object" || entry.row.id !== entry.id) throw new Error("A record row must carry its own id.");
}

/**
 * The record in process memory: the reference for the contract suite and a stand-in for tests that need no
 * PostgreSQL. Not used by the product.
 */
export class MemoryFindingsRecordStore implements FindingsRecordStore {
  readonly #rows = new Map<string, { kind: RecordKind; id: string; row: RecordRow; seq: number }>();
  #seq = 0;
  #queue: Promise<unknown> = Promise.resolve();

  /** One writer at a time, like the advisory lock on PostgreSQL. */
  #serial<T>(fn: () => T): Promise<T> {
    const next = this.#queue.then(fn);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #family(fingerprint: string): RecordRow[] {
    return [...this.#rows.values()].filter(item => item.kind === "finding" && item.row.fingerprint === fingerprint).map(item => item.row);
  }

  #put(kind: RecordKind, id: string, row: RecordRow): boolean {
    const key = `${kind}\u0000${id}`;
    const current = this.#rows.get(key);
    if (current && canonicalRecordJson(current.row) === canonicalRecordJson(row)) return false;
    this.#rows.delete(key);
    this.#rows.set(key, { kind, id, row, seq: ++this.#seq });
    return true;
  }

  publish(entries: readonly RecordEntry[]): Promise<number> {
    entries.forEach(assertRecordEntry);
    return this.#serial(() => {
      let changed = 0;
      for (const kind of RECORD_KIND_ORDER) {
        for (const entry of entries) {
          if (entry.kind !== kind) continue;
          const existing = this.#rows.get(`${kind}\u0000${entry.id}`)?.row;
          if (kind === "history" && existing) continue;
          const fingerprint = typeof entry.row.fingerprint === "string" ? entry.row.fingerprint : undefined;
          const row = kind === "finding"
            ? mergePublishedFinding(entry.row, existing, existing || !fingerprint ? undefined : latestRecordRow(this.#family(fingerprint)))
            : { ...entry.row };
          if (this.#put(kind, entry.id, row)) changed++;
        }
      }
      return changed;
    });
  }

  async pull(cursor: string, limit = 1000): Promise<PulledRecord> {
    const after = Number(cursor) || 0;
    const entries = [...this.#rows.values()].filter(item => item.seq > after).sort((a, b) => a.seq - b.seq).slice(0, limit)
      .map(item => ({ kind: item.kind, id: item.id, row: { ...item.row }, seq: String(item.seq) }));
    return { entries, cursor: entries.at(-1)?.seq ?? String(after) };
  }

  #change(fingerprint: string, patchFor: (latest: RecordRow) => RecordRow, history: FamilyHistory | undefined): Promise<FamilyChange | null> {
    return this.#serial(() => {
      const rows = this.#family(fingerprint);
      const before = latestRecordRow(rows);
      if (!before) return null;
      const patch = patchFor(before);
      let changed = 0;
      for (const row of rows) if (this.#put("finding", text(row.id), { ...row, ...patch })) changed++;
      const after = { ...before, ...patch };
      const entry = history?.({ before, after, labels: familyLabels(rows) });
      if (entry) { const item = historyRow(fingerprint, entry, new Date().toISOString()); this.#put("history", text(item.id), item); }
      return { before, after, rows: changed };
    });
  }

  triageFamily(input: FamilyTriageInput): Promise<FamilyChange | null> {
    return this.#change(input.fingerprint, latest => triagePatch(latest, input, new Date().toISOString()), input.history);
  }

  workflowFamily(input: FamilyWorkflowInput): Promise<FamilyChange | null> {
    return this.#change(input.fingerprint, () => workflowPatch(input, new Date().toISOString()), input.history);
  }

  async close(): Promise<void> { /* nothing to release */ }
}
