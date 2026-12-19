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

export type RecordKind = "scan" | "case" | "finding" | "verdict" | "history" | "event" | "work_item" | "artifact";
export type RecordRow = Record<string, unknown>;
export interface RecordEntry { kind: RecordKind; id: string; row: RecordRow }
export interface RecordKey { kind: RecordKind; id: string }
/** Which local database a row came from: a replica's main database, or the database of one scan run. */
export type RecordScope = "main" | "run";
/**
 * A row past a cursor. `deleted` marks a tombstone (the row carries only its id). `scope` says whether the row came from a
 * main database or a run database; rows the record made itself (uploads) count as main, as they do on one server.
 */
export interface PulledEntry extends RecordEntry { seq: string; deleted?: boolean; scope?: RecordScope }
/** Entries past a cursor, oldest first. `cursor` is the sequence of the last entry, or the input cursor when none. */
export interface PulledRecord { entries: PulledEntry[]; cursor: string }

/** The SQLite table each kind is stored in, locally and in the read copy. */
export const RECORD_TABLES: Readonly<Record<RecordKind, string>> = {
  scan: "scans", case: "cases", finding: "findings", verdict: "verdicts", history: "finding_history",
  event: "pipeline_events", work_item: "work_items", artifact: "artifacts",
};
/** Order to apply kinds in, so a row's parent exists first. */
export const RECORD_KIND_ORDER: readonly RecordKind[] = ["scan", "case", "finding", "verdict", "history", "event", "work_item", "artifact"];
/**
 * Kinds whose ids are derived (from a target or a fingerprint), so several local databases can hold the same row. The
 * record keeps the version published last; when it is deleted, a database that still holds the row publishes it again.
 */
export const DERIVED_KINDS: ReadonlySet<RecordKind> = new Set(["case", "work_item", "artifact"]);
/** Kinds whose rows never change once written, locally and in the record. */
export const APPEND_ONLY_KINDS: ReadonlySet<RecordKind> = new Set(["history", "event"]);
/** Row columns a transaction may select by, besides `id`. Stored as `field=value` references next to each row. */
export const RECORD_REF_FIELDS = ["scanId", "findingId", "fingerprint", "findingFingerprint", "caseId", "repo", "target", "mode"] as const;
export type RecordField = "id" | (typeof RECORD_REF_FIELDS)[number];
/**
 * Key of a row's list of columns that an edit through the record changed. A later publish of the row keeps those
 * columns, as it keeps a finding's triage: the owning replica's database still holds the old values.
 */
export const OWNED_KEY = "_owned";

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

/** Where a publish comes from and what it removed. */
export interface PublishOptions {
  /** The local database the rows come from: `main:<id>` or `run:<id>`. A row deleted by someone else is never published again from it. */
  origin?: string;
  /** Rows this database deleted. Applied only to rows this origin published last. */
  deletes?: readonly RecordKey[];
}

/** What a transaction reads: live rows of one kind whose `field` equals one of `values`. */
export interface RecordTransaction {
  select(kind: RecordKind, field: RecordField, values: readonly string[]): Promise<RecordRow[]>;
}
/** What a transaction writes. Upserts replace rows (a deleted one comes back); deletes leave a tombstone. */
export interface RecordEdit<T> { upserts: readonly RecordEntry[]; deletes: readonly RecordKey[]; result: T }

/** The shared findings record. Implemented in memory here and on PostgreSQL in the enterprise package. */
export interface FindingsRecordStore {
  /** Upsert rows and apply deletes in one transaction. Returns how many rows changed. */
  publish(entries: readonly RecordEntry[], options?: PublishOptions): Promise<number>;
  /** Rows changed after `cursor` ("0" for all), oldest first, at most `limit`. Tombstones included. */
  pull(cursor: string, limit?: number): Promise<PulledRecord>;
  /**
   * Read and write the record as one writer, under the same lock as every other write. For changes that must see the
   * record as it is (uploads, deletes, edits of a finding another replica found). Edited columns of an existing row
   * become the record's: a later publish of that row keeps them.
   */
  transact<T>(fn: (tx: RecordTransaction) => Promise<RecordEdit<T>> | RecordEdit<T>): Promise<T>;
  /** Delete every row a local database published, when that database was reset or removed. Returns rows deleted. */
  retireOrigin(origin: string): Promise<number>;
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

/** Columns an edit through the record changed on this row earlier. */
export function ownedColumns(row: RecordRow | undefined): string[] {
  const owned = row?.[OWNED_KEY];
  return Array.isArray(owned) ? owned.filter((item): item is string => typeof item === "string" && item !== "id") : [];
}

/**
 * The row to store for a published row the record may already have. Owned columns (triage of a finding, and whatever an
 * edit through the record changed) keep the record's values; a new finding of a known family takes its decision.
 */
export function mergePublishedRow(kind: RecordKind, local: RecordRow, existing: RecordRow | undefined, familyLatest: RecordRow | undefined, now: number = Date.now()): RecordRow {
  const { [OWNED_KEY]: _ignored, ...incoming } = local;
  const row = kind === "finding" ? mergePublishedFinding(incoming, existing, familyLatest, now) : { ...incoming };
  const owned = ownedColumns(existing);
  if (existing && owned.length > 0) {
    for (const column of owned) row[column] = existing[column] ?? null;
    row[OWNED_KEY] = owned;
  }
  return row;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The row to store for an edit through the record. Columns the edit does not name keep the record's values (a newer
 * replica's columns survive); every column it changes joins the row's owned columns.
 */
export function editedRow(next: RecordRow, existing: RecordRow | undefined): RecordRow {
  const { [OWNED_KEY]: _ignored, ...incoming } = next;
  if (!existing) return incoming;
  const owned = new Set(ownedColumns(existing));
  for (const [column, value] of Object.entries(incoming)) if (column !== "id" && !same(value, existing[column])) owned.add(column);
  const { [OWNED_KEY]: _previous, ...base } = existing;
  return owned.size > 0 ? { ...base, ...incoming, [OWNED_KEY]: [...owned].sort() } : { ...base, ...incoming };
}

/** The `field=value` references a row is selected by. */
export function recordRefs(row: RecordRow): string[] {
  const refs: string[] = [];
  for (const field of RECORD_REF_FIELDS) {
    const value = row[field];
    // PostgreSQL text holds no NUL, and an index entry has a size limit: such values are not selectable.
    if (typeof value === "string" && value && value.length <= 1000 && !value.includes("\u0000")) refs.push(`${field}=${value}`);
  }
  return refs;
}

/** Whether a row from this origin came from a main database or a run database. Rows the record made count as main. */
export function recordScope(origin: string | null | undefined): RecordScope {
  return typeof origin === "string" && origin.startsWith("run:") ? "run" : "main";
}

const ORIGIN = /^(main|run):[A-Za-z0-9-]{1,80}$/;
export function assertRecordOrigin(origin: string): void {
  if (!ORIGIN.test(origin)) throw new Error("Invalid record origin.");
}

/** The pure rules a store needs, passed to the PostgreSQL store so both stores apply the same ones. */
export const FINDINGS_RECORD_KIT = { mergePublishedFinding, mergePublishedRow, editedRow, recordRefs, recordScope, triagePatch, workflowPatch, latestRecordRow, familyLabels, historyRow, canonicalRecordJson } as const;
export type FindingsRecordKit = typeof FINDINGS_RECORD_KIT;

/** Validate an entry before it is stored: a known kind, an id and a row whose id matches. */
export function assertRecordEntry(entry: RecordEntry): void {
  if (!(entry.kind in RECORD_TABLES)) throw new Error(`Unknown record kind: ${String(entry.kind)}`);
  if (typeof entry.id !== "string" || !entry.id || entry.id.length > 512) throw new Error("A record entry needs an id.");
  if (!entry.row || typeof entry.row !== "object" || entry.row.id !== entry.id) throw new Error("A record row must carry its own id.");
}

interface MemoryItem { kind: RecordKind; id: string; row: RecordRow; seq: number; origin: string | null; deleted: boolean; blocks: string | null }

/**
 * The record in process memory: the reference for the contract suite and a stand-in for tests that need no
 * PostgreSQL. Not used by the product.
 */
export class MemoryFindingsRecordStore implements FindingsRecordStore {
  readonly #rows = new Map<string, MemoryItem>();
  #seq = 0;
  #queue: Promise<unknown> = Promise.resolve();

  /** One writer at a time, like the advisory lock on PostgreSQL. */
  #serial<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = this.#queue.then(fn);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #live(kind: RecordKind, id: string): MemoryItem | undefined {
    const item = this.#rows.get(`${kind}\u0000${id}`);
    return item && !item.deleted ? item : undefined;
  }

  #family(fingerprint: string): RecordRow[] {
    return [...this.#rows.values()].filter(item => !item.deleted && item.kind === "finding" && item.row.fingerprint === fingerprint).map(item => item.row);
  }

  #put(kind: RecordKind, id: string, row: RecordRow, origin: string | null, tombstone?: { blocks: string | null }): boolean {
    const key = `${kind}\u0000${id}`;
    const current = this.#rows.get(key);
    const deleted = Boolean(tombstone);
    if (current && current.deleted === deleted && current.origin === origin && canonicalRecordJson(current.row) === canonicalRecordJson(row)) return false;
    this.#rows.delete(key);
    this.#rows.set(key, { kind, id, row: deleted ? { id } : row, seq: ++this.#seq, origin, deleted, blocks: tombstone?.blocks ?? null });
    return true;
  }

  publish(entries: readonly RecordEntry[], options: PublishOptions = {}): Promise<number> {
    entries.forEach(assertRecordEntry);
    if (options.origin !== undefined) assertRecordOrigin(options.origin);
    const origin = options.origin ?? null;
    return this.#serial(() => {
      let changed = 0;
      for (const kind of RECORD_KIND_ORDER) {
        for (const entry of entries) {
          if (entry.kind !== kind) continue;
          const current = this.#rows.get(`${kind}\u0000${entry.id}`);
          // A row someone else deleted stays deleted when the database that held it publishes it again.
          if (current?.deleted && current.blocks !== null && current.blocks === origin) continue;
          const existing = current && !current.deleted ? current.row : undefined;
          if (existing && APPEND_ONLY_KINDS.has(kind)) continue;
          const fingerprint = typeof entry.row.fingerprint === "string" ? entry.row.fingerprint : undefined;
          const row = mergePublishedRow(kind, entry.row, existing, kind === "finding" && !existing && fingerprint ? latestRecordRow(this.#family(fingerprint)) : undefined);
          if (this.#put(kind, entry.id, row, origin)) changed++;
        }
      }
      for (const key of options.deletes ?? []) {
        const current = this.#live(key.kind, key.id);
        // Only the database that published a row last may delete it this way.
        if (current && current.origin === origin && this.#put(key.kind, key.id, {}, current.origin, { blocks: null })) changed++;
      }
      return changed;
    });
  }

  async pull(cursor: string, limit = 1000): Promise<PulledRecord> {
    const after = Number(cursor) || 0;
    const entries = [...this.#rows.values()].filter(item => item.seq > after).sort((a, b) => a.seq - b.seq).slice(0, limit)
      .map(item => ({ kind: item.kind, id: item.id, row: { ...item.row }, seq: String(item.seq), scope: recordScope(item.origin), ...(item.deleted ? { deleted: true } : {}) }));
    return { entries, cursor: entries.at(-1)?.seq ?? String(after) };
  }

  transact<T>(fn: (tx: RecordTransaction) => Promise<RecordEdit<T>> | RecordEdit<T>): Promise<T> {
    return this.#serial(async () => {
      const tx: RecordTransaction = {
        select: async (kind, field, values) => {
          const wanted = new Set(values);
          return [...this.#rows.values()]
            .filter(item => !item.deleted && item.kind === kind && (field === "id" ? wanted.has(item.id) : recordRefs(item.row).some(ref => wanted.has(ref.slice(field.length + 1)) && ref.startsWith(`${field}=`))))
            .map(item => structuredClone(item.row));
        },
      };
      const edit = await fn(tx);
      edit.upserts.forEach(assertRecordEntry);
      for (const kind of RECORD_KIND_ORDER) {
        for (const entry of edit.upserts) {
          if (entry.kind !== kind) continue;
          const current = this.#live(kind, entry.id);
          if (current && APPEND_ONLY_KINDS.has(kind)) continue;
          this.#put(kind, entry.id, editedRow(entry.row, current?.row), current?.origin ?? null);
        }
      }
      for (const key of edit.deletes) {
        const current = this.#live(key.kind, key.id);
        // The database that published the row may not bring it back.
        if (current) this.#put(key.kind, key.id, {}, current.origin, { blocks: current.origin });
      }
      return edit.result;
    });
  }

  async retireOrigin(origin: string): Promise<number> {
    assertRecordOrigin(origin);
    return this.#serial(() => {
      let changed = 0;
      for (const item of [...this.#rows.values()]) {
        if (!item.deleted && item.origin === origin && this.#put(item.kind, item.id, {}, origin, { blocks: origin })) changed++;
      }
      return changed;
    });
  }

  #change(fingerprint: string, patchFor: (latest: RecordRow) => RecordRow, history: FamilyHistory | undefined): Promise<FamilyChange | null> {
    return this.#serial(() => {
      const rows = this.#family(fingerprint);
      const before = latestRecordRow(rows);
      if (!before) return null;
      const patch = patchFor(before);
      let changed = 0;
      for (const row of rows) if (this.#put("finding", text(row.id), { ...row, ...patch }, this.#live("finding", text(row.id))?.origin ?? null)) changed++;
      const after = { ...before, ...patch };
      const entry = history?.({ before, after, labels: familyLabels(rows) });
      if (entry) { const item = historyRow(fingerprint, entry, new Date().toISOString()); this.#put("history", text(item.id), item, null); }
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
