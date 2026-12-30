// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// The shared findings record on PostgreSQL (HA phase 4). Replicas publish the scans, cases, findings, verdicts, triage
// history, scan events, work items and artifacts their local databases record, and pull the rows other replicas changed.
// Every write takes one advisory transaction lock and stamps each row it changes with the next sequence value, so commit
// order matches sequence order and a reader past sequence N has seen every row at or below N. Rows are stored as JSON
// text: JSONB would refuse the NUL characters that captured responses can hold. A deleted row stays as a tombstone so
// the local database that held it cannot publish it again.
import type { Pool, PoolClient } from "pg";

/** The one advisory-lock key for writes to the record. It was 7_204_061_301, the Sentinel store's key, so
 * findings-record, Sentinel and webhook-delivery writes queued behind one lock; every key is now distinct. */
export const FINDINGS_RECORD_LOCK_KEY = 7_204_061_401;

type Row = Record<string, unknown>;
export type HaRecordKind = "scan" | "case" | "finding" | "verdict" | "history" | "event" | "work_item" | "artifact";
export interface HaRecordEntry { kind: HaRecordKind; id: string; row: Row }
export interface HaRecordKey { kind: HaRecordKind; id: string }
export interface HaPulledEntry extends HaRecordEntry { seq: string; deleted?: boolean; scope?: "main" | "run" }
export interface HaRecordTransaction { select(kind: HaRecordKind, field: string, values: readonly string[]): Promise<Row[]> }
export interface HaRecordEdit<T> { upserts: readonly HaRecordEntry[]; deletes: readonly HaRecordKey[]; result: T }
export interface HaFamilyChange { before: Row; after: Row; rows: number }
type HistoryInput = { actor: string; action: string; reason?: string | null; expiresAt?: string | null; prevState?: string | null; newState?: string | null; repo?: string | null; source?: string | null; ts?: string };
type History = (change: { before: Row; after: Row; labels: { repo: string | null; source: string | null } | null }) => HistoryInput | null;

/** The rules the open engine defines for the record (`FINDINGS_RECORD_KIT`). Passed in so both stores apply the same ones. */
export interface HaFindingsRecordKit {
  mergePublishedRow(kind: HaRecordKind, local: Row, existing: Row | undefined, familyLatest: Row | undefined): Row;
  editedRow(next: Row, existing: Row | undefined): Row;
  recordRefs(row: Row): string[];
  recordScope(origin: string | null | undefined): "main" | "run";
  triagePatch(latest: Row, input: { triageStatus: string; triageNote?: string; details?: { expiresAt?: string; approver?: string } }, nowIso: string): Row;
  workflowPatch(input: { workflowStatus: string; workflowAssignee?: string | null }, nowIso: string): Row;
  latestRecordRow<T extends Row>(rows: readonly T[]): T | undefined;
  familyLabels(rows: readonly Row[]): { repo: string | null; source: string | null } | null;
  historyRow(fingerprint: string, input: HistoryInput, nowIso: string): Row;
  canonicalRecordJson(row: Row): string;
}

const KINDS: readonly HaRecordKind[] = ["scan", "case", "finding", "verdict", "history", "event", "work_item", "artifact"];
const APPEND_ONLY: ReadonlySet<HaRecordKind> = new Set(["history", "event"]);
const FIELDS = new Set(["id", "scanId", "findingId", "fingerprint", "findingFingerprint", "caseId", "repo", "target", "mode"]);
const ORIGIN = /^(main|run):[A-Za-z0-9-]{1,80}$/;
const PULL_LIMIT = 5000;

/** A row as stored: live or a tombstone, with the local database that published it last. */
interface Stored { row: Row; origin: string | null; deleted: boolean; blocks: string | null }
/** A row to write. */
interface Write extends HaRecordEntry { origin: string | null; deleted: boolean; blocks: string | null }

function assertEntry(entry: HaRecordEntry): void {
  if (!KINDS.includes(entry.kind)) throw new Error(`Unknown record kind: ${String(entry.kind)}`);
  if (typeof entry.id !== "string" || !entry.id || entry.id.length > 512) throw new Error("A record entry needs an id.");
  if (!entry.row || typeof entry.row !== "object" || entry.row.id !== entry.id) throw new Error("A record row must carry its own id.");
}

function fingerprintOf(row: Row): string | null {
  return typeof row.fingerprint === "string" && row.fingerprint ? row.fingerprint : null;
}

export class PostgresFindingsRecordStore {
  readonly #pool: Pool;
  readonly #kit: HaFindingsRecordKit;
  constructor(pool: Pool, kit: HaFindingsRecordKit) {
    this.#pool = pool;
    this.#kit = kit;
  }

  async #write<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      try {
        await client.query("SELECT pg_advisory_xact_lock($1)", [FINDINGS_RECORD_LOCK_KEY]);
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    } finally {
      client.release();
    }
  }

  /** Write rows with fresh sequence values. One row per key; the caller removes repeats. */
  async #upsert(client: PoolClient, rows: Write[]): Promise<void> {
    if (rows.length === 0) return;
    await client.query(
      `INSERT INTO zero_ha_findings_record (kind, id, fingerprint, row, seq, origin, deleted, blocks, refs)
       SELECT u.kind, u.id, u.fingerprint, u.row, nextval('zero_ha_findings_record_seq'), u.origin, u.deleted, u.blocks,
              COALESCE((SELECT array_agg(r) FROM json_array_elements_text(u.refs::json) AS r), '{}')
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::boolean[], $7::text[], $8::text[])
              WITH ORDINALITY AS u(kind, id, fingerprint, row, origin, deleted, blocks, refs, n)
        ORDER BY u.n
       ON CONFLICT (kind, id) DO UPDATE SET row = EXCLUDED.row, fingerprint = EXCLUDED.fingerprint, seq = EXCLUDED.seq, origin = EXCLUDED.origin,
         deleted = EXCLUDED.deleted, blocks = EXCLUDED.blocks, refs = EXCLUDED.refs, updated_at = now()`,
      [
        rows.map(item => item.kind), rows.map(item => item.id),
        rows.map(item => item.kind === "finding" && !item.deleted ? fingerprintOf(item.row) : null),
        rows.map(item => JSON.stringify(item.deleted ? { id: item.id } : item.row)),
        rows.map(item => item.origin), rows.map(item => item.deleted), rows.map(item => item.blocks),
        rows.map(item => JSON.stringify(item.deleted ? [] : this.#kit.recordRefs(item.row))),
      ],
    );
  }

  /** Stored rows (live or tombstones) for these keys. */
  async #stored(client: PoolClient, keys: readonly HaRecordKey[]): Promise<Map<string, Stored>> {
    const stored = new Map<string, Stored>();
    if (keys.length === 0) return stored;
    const found = await client.query(
      "SELECT r.kind, r.id, r.row, r.origin, r.deleted, r.blocks FROM zero_ha_findings_record r JOIN unnest($1::text[], $2::text[]) AS u(kind, id) ON r.kind = u.kind AND r.id = u.id",
      [keys.map(key => key.kind), keys.map(key => key.id)],
    );
    for (const item of found.rows) stored.set(`${item.kind}\u0000${item.id}`, { row: JSON.parse(item.row) as Row, origin: item.origin ?? null, deleted: Boolean(item.deleted), blocks: item.blocks ?? null });
    return stored;
  }

  async #family(client: PoolClient, fingerprints: string[]): Promise<Map<string, Row[]>> {
    const families = new Map<string, Row[]>();
    if (fingerprints.length === 0) return families;
    const found = await client.query("SELECT fingerprint, row FROM zero_ha_findings_record WHERE kind = 'finding' AND NOT deleted AND fingerprint = ANY($1::text[])", [fingerprints]);
    for (const item of found.rows) families.set(item.fingerprint, [...(families.get(item.fingerprint) ?? []), JSON.parse(item.row) as Row]);
    return families;
  }

  #same(current: Stored | undefined, next: { row: Row; origin: string | null; deleted: boolean }): boolean {
    return Boolean(current && current.deleted === next.deleted && current.origin === next.origin
      && (next.deleted || this.#kit.canonicalRecordJson(current.row) === this.#kit.canonicalRecordJson(next.row)));
  }

  /**
   * Upsert rows and apply deletes in one transaction. A published row keeps the columns the record owns. A row someone
   * else deleted is not published again from the database that held it; a delete applies only to rows this origin
   * published last. Returns rows changed.
   */
  async publish(entries: readonly HaRecordEntry[], options: { origin?: string; deletes?: readonly HaRecordKey[] } = {}): Promise<number> {
    entries.forEach(assertEntry);
    if (options.origin !== undefined && !ORIGIN.test(options.origin)) throw new Error("Invalid record origin.");
    const deletes = options.deletes ?? [];
    deletes.forEach(key => assertEntry({ ...key, row: { id: key.id } }));
    if (entries.length === 0 && deletes.length === 0) return 0;
    const origin = options.origin ?? null;
    return this.#write(async client => {
      const stored = await this.#stored(client, [...entries, ...deletes]);
      const live = (key: string) => { const item = stored.get(key); return item && !item.deleted ? item : undefined; };
      const newFamilies = [...new Set(entries.filter(entry => entry.kind === "finding" && !live(`finding\u0000${entry.id}`)).flatMap(entry => fingerprintOf(entry.row) ?? []))];
      const families = await this.#family(client, newFamilies);
      const writes = new Map<string, Write>();
      for (const kind of KINDS) {
        for (const entry of entries) {
          if (entry.kind !== kind) continue;
          const key = `${kind}\u0000${entry.id}`;
          const current = stored.get(key);
          if (current?.deleted && current.blocks !== null && current.blocks === origin) continue;
          const existing = current && !current.deleted ? current.row : undefined;
          if (existing && APPEND_ONLY.has(kind)) continue;
          const fingerprint = fingerprintOf(entry.row);
          const row = this.#kit.mergePublishedRow(kind, entry.row, existing, kind === "finding" && !existing && fingerprint ? this.#kit.latestRecordRow(families.get(fingerprint) ?? []) : undefined);
          const next = { row, origin, deleted: false };
          if (this.#same(current, next)) continue;
          stored.set(key, { ...next, blocks: null });
          if (kind === "finding" && fingerprint && !existing) families.set(fingerprint, [...(families.get(fingerprint) ?? []), row]);
          writes.set(key, { kind, id: entry.id, ...next, blocks: null });
        }
      }
      for (const item of deletes) {
        const key = `${item.kind}\u0000${item.id}`;
        const current = live(key);
        if (!current || current.origin !== origin || writes.has(key)) continue;
        writes.set(key, { kind: item.kind, id: item.id, row: { id: item.id }, origin, deleted: true, blocks: null });
      }
      await this.#upsert(client, [...writes.values()]);
      return writes.size;
    });
  }

  /** Read and write the record as one writer. Edited columns of an existing row become the record's. */
  async transact<T>(fn: (tx: HaRecordTransaction) => Promise<HaRecordEdit<T>> | HaRecordEdit<T>): Promise<T> {
    return this.#write(async client => {
      const tx: HaRecordTransaction = {
        select: async (kind, field, values) => {
          if (!KINDS.includes(kind) || !FIELDS.has(field)) throw new Error("Invalid record selection.");
          if (values.length === 0) return [];
          const found = field === "id"
            ? await client.query("SELECT row FROM zero_ha_findings_record WHERE kind = $1 AND NOT deleted AND id = ANY($2::text[])", [kind, values])
            : await client.query("SELECT row FROM zero_ha_findings_record WHERE kind = $1 AND NOT deleted AND refs && $2::text[]", [kind, values.map(value => `${field}=${value}`)]);
          return found.rows.map(item => JSON.parse(item.row) as Row);
        },
      };
      const edit = await fn(tx);
      edit.upserts.forEach(assertEntry);
      edit.deletes.forEach(key => assertEntry({ ...key, row: { id: key.id } }));
      const stored = await this.#stored(client, [...edit.upserts, ...edit.deletes]);
      const writes = new Map<string, Write>();
      for (const kind of KINDS) {
        for (const entry of edit.upserts) {
          if (entry.kind !== kind) continue;
          const key = `${kind}\u0000${entry.id}`;
          const current = stored.get(key);
          const existing = current && !current.deleted ? current : undefined;
          if (existing && APPEND_ONLY.has(kind)) continue;
          const next = { row: this.#kit.editedRow(entry.row, existing?.row), origin: existing?.origin ?? null, deleted: false };
          if (this.#same(current, next)) continue;
          writes.set(key, { kind, id: entry.id, ...next, blocks: null });
        }
      }
      for (const item of edit.deletes) {
        const key = `${item.kind}\u0000${item.id}`;
        const current = stored.get(key);
        if (!current || current.deleted) continue;
        // The database that published the row may not bring it back.
        writes.set(key, { kind: item.kind, id: item.id, row: { id: item.id }, origin: current.origin, deleted: true, blocks: current.origin });
      }
      await this.#upsert(client, [...writes.values()]);
      return edit.result;
    });
  }

  /** Delete every live row one local database published last (it was reset or removed). Returns rows deleted. */
  async retireOrigin(origin: string): Promise<number> {
    if (!ORIGIN.test(origin)) throw new Error("Invalid record origin.");
    return this.#write(async client => {
      const updated = await client.query(
        `UPDATE zero_ha_findings_record r SET deleted = TRUE, blocks = $1, row = json_build_object('id', r.id)::text, refs = '{}', fingerprint = NULL,
                seq = s.seq, updated_at = now()
           FROM (SELECT kind, id, nextval('zero_ha_findings_record_seq') AS seq
                   FROM (SELECT kind, id FROM zero_ha_findings_record WHERE origin = $1 AND NOT deleted ORDER BY kind, id) o) s
          WHERE r.kind = s.kind AND r.id = s.id`,
        [origin],
      );
      return updated.rowCount ?? 0;
    });
  }

  /** Rows changed after `cursor` ("0" for all), oldest first. */
  async pull(cursor: string, limit = 1000): Promise<{ entries: HaPulledEntry[]; cursor: string }> {
    if (!/^\d{1,19}$/.test(cursor)) throw new Error("Invalid record cursor.");
    const bounded = Math.max(1, Math.min(limit, PULL_LIMIT));
    const found = await this.#pool.query(
      // Order by the number, not by its text form ("10" sorts before "9").
      "SELECT r.kind, r.id, r.row, r.origin, r.deleted, r.seq::text AS seq_text FROM zero_ha_findings_record r WHERE r.seq > $1::bigint ORDER BY r.seq LIMIT $2",
      [cursor, bounded],
    );
    const entries = found.rows.map(item => ({
      kind: item.kind as HaRecordKind, id: String(item.id), row: JSON.parse(item.row) as Row, seq: String(item.seq_text),
      scope: this.#kit.recordScope(item.origin), ...(item.deleted ? { deleted: true } : {}),
    }));
    return { entries, cursor: entries.at(-1)?.seq ?? cursor };
  }

  async #change(fingerprint: string, patchFor: (latest: Row, nowIso: string) => Row, history: History | undefined): Promise<HaFamilyChange | null> {
    return this.#write(async client => {
      const rows = (await this.#family(client, [fingerprint])).get(fingerprint) ?? [];
      const before = this.#kit.latestRecordRow(rows);
      if (!before) return null;
      const nowIso = new Date().toISOString();
      const patch = patchFor(before, nowIso);
      const stored = await this.#stored(client, rows.map(row => ({ kind: "finding" as const, id: String(row.id) })));
      const writes: Write[] = [];
      for (const row of rows) {
        const next = { ...row, ...patch };
        const origin = stored.get(`finding\u0000${String(row.id)}`)?.origin ?? null;
        if (this.#kit.canonicalRecordJson(next) !== this.#kit.canonicalRecordJson(row)) writes.push({ kind: "finding", id: String(row.id), row: next, origin, deleted: false, blocks: null });
      }
      const after = { ...before, ...patch };
      const entry = history?.({ before, after, labels: this.#kit.familyLabels(rows) });
      if (entry) {
        const item = this.#kit.historyRow(fingerprint, entry, nowIso);
        writes.push({ kind: "history", id: String(item.id), row: item, origin: null, deleted: false, blocks: null });
      }
      await this.#upsert(client, writes);
      return { before, after, rows: writes.filter(item => item.kind === "finding").length };
    });
  }

  triageFamily(input: { fingerprint: string; triageStatus: string; triageNote?: string; details?: { expiresAt?: string; approver?: string }; history?: History }): Promise<HaFamilyChange | null> {
    return this.#change(input.fingerprint, (latest, nowIso) => this.#kit.triagePatch(latest, input, nowIso), input.history);
  }

  workflowFamily(input: { fingerprint: string; workflowStatus: string; workflowAssignee?: string | null; history?: History }): Promise<HaFamilyChange | null> {
    return this.#change(input.fingerprint, (_latest, nowIso) => this.#kit.workflowPatch(input, nowIso), input.history);
  }

  async close(): Promise<void> { /* the pool belongs to the handle that opened it */ }
}
