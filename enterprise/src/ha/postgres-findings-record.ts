// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// The shared findings record on PostgreSQL (HA phase 4). Replicas publish the scans, findings, verdicts and triage
// history their local databases record, and pull the rows other replicas changed. Every write takes one advisory
// transaction lock and stamps each row it changes with the next sequence value, so commit order matches sequence
// order and a reader past sequence N has seen every row at or below N. Rows are stored as JSON text: JSONB would
// refuse the NUL characters that captured responses can hold.
import type { Pool, PoolClient } from "pg";

/** The one advisory-lock key for writes to the record. */
export const FINDINGS_RECORD_LOCK_KEY = 7_204_061_301;

type Row = Record<string, unknown>;
export type HaRecordKind = "scan" | "finding" | "verdict" | "history";
export interface HaRecordEntry { kind: HaRecordKind; id: string; row: Row }
export interface HaPulledEntry extends HaRecordEntry { seq: string }
export interface HaFamilyChange { before: Row; after: Row; rows: number }
type HistoryInput = { actor: string; action: string; reason?: string | null; expiresAt?: string | null; prevState?: string | null; newState?: string | null; repo?: string | null; source?: string | null; ts?: string };
type History = (change: { before: Row; after: Row; labels: { repo: string | null; source: string | null } | null }) => HistoryInput | null;

/** The rules the open engine defines for the record (`FINDINGS_RECORD_KIT`). Passed in so both stores apply the same ones. */
export interface HaFindingsRecordKit {
  mergePublishedFinding(local: Row, existing: Row | undefined, familyLatest: Row | undefined): Row;
  triagePatch(latest: Row, input: { triageStatus: string; triageNote?: string; details?: { expiresAt?: string; approver?: string } }, nowIso: string): Row;
  workflowPatch(input: { workflowStatus: string; workflowAssignee?: string | null }, nowIso: string): Row;
  latestRecordRow<T extends Row>(rows: readonly T[]): T | undefined;
  familyLabels(rows: readonly Row[]): { repo: string | null; source: string | null } | null;
  historyRow(fingerprint: string, input: HistoryInput, nowIso: string): Row;
  canonicalRecordJson(row: Row): string;
}

const KINDS: readonly HaRecordKind[] = ["scan", "finding", "verdict", "history"];
const PULL_LIMIT = 5000;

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
  async #upsert(client: PoolClient, rows: HaRecordEntry[]): Promise<void> {
    if (rows.length === 0) return;
    await client.query(
      `INSERT INTO zero_ha_findings_record (kind, id, fingerprint, row, seq)
       SELECT u.kind, u.id, u.fingerprint, u.row, nextval('zero_ha_findings_record_seq')
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS u(kind, id, fingerprint, row, n)
        ORDER BY u.n
       ON CONFLICT (kind, id) DO UPDATE SET row = EXCLUDED.row, fingerprint = EXCLUDED.fingerprint, seq = EXCLUDED.seq, updated_at = now()`,
      [rows.map(item => item.kind), rows.map(item => item.id), rows.map(item => item.kind === "finding" ? fingerprintOf(item.row) : null), rows.map(item => JSON.stringify(item.row))],
    );
  }

  async #family(client: PoolClient, fingerprints: string[]): Promise<Map<string, Row[]>> {
    const families = new Map<string, Row[]>();
    if (fingerprints.length === 0) return families;
    const found = await client.query("SELECT fingerprint, row FROM zero_ha_findings_record WHERE kind = 'finding' AND fingerprint = ANY($1::text[])", [fingerprints]);
    for (const item of found.rows) families.set(item.fingerprint, [...(families.get(item.fingerprint) ?? []), JSON.parse(item.row) as Row]);
    return families;
  }

  /** Upsert rows in one transaction. A published finding keeps the decision the record holds for it. Returns rows changed. */
  async publish(entries: readonly HaRecordEntry[]): Promise<number> {
    entries.forEach(assertEntry);
    if (entries.length === 0) return 0;
    return this.#write(async client => {
      const existing = new Map<string, Row>();
      const found = await client.query(
        "SELECT r.kind, r.id, r.row FROM zero_ha_findings_record r JOIN unnest($1::text[], $2::text[]) AS u(kind, id) ON r.kind = u.kind AND r.id = u.id",
        [entries.map(entry => entry.kind), entries.map(entry => entry.id)],
      );
      for (const item of found.rows) existing.set(`${item.kind}\u0000${item.id}`, JSON.parse(item.row) as Row);
      const newFamilies = [...new Set(entries.filter(entry => entry.kind === "finding" && !existing.has(`finding\u0000${entry.id}`)).flatMap(entry => fingerprintOf(entry.row) ?? []))];
      const families = await this.#family(client, newFamilies);
      const writes = new Map<string, HaRecordEntry>();
      for (const kind of KINDS) {
        for (const entry of entries) {
          if (entry.kind !== kind) continue;
          const key = `${kind}\u0000${entry.id}`;
          const current = existing.get(key);
          if (kind === "history" && current) continue;
          const fingerprint = fingerprintOf(entry.row);
          const row = kind === "finding"
            ? this.#kit.mergePublishedFinding(entry.row, current, current || !fingerprint ? undefined : this.#kit.latestRecordRow(families.get(fingerprint) ?? []))
            : { ...entry.row };
          if (current && this.#kit.canonicalRecordJson(current) === this.#kit.canonicalRecordJson(row)) continue;
          existing.set(key, row);
          if (kind === "finding" && fingerprint && !current) families.set(fingerprint, [...(families.get(fingerprint) ?? []), row]);
          writes.set(key, { kind, id: entry.id, row });
        }
      }
      await this.#upsert(client, [...writes.values()]);
      return writes.size;
    });
  }

  /** Rows changed after `cursor` ("0" for all), oldest first. */
  async pull(cursor: string, limit = 1000): Promise<{ entries: HaPulledEntry[]; cursor: string }> {
    if (!/^\d{1,19}$/.test(cursor)) throw new Error("Invalid record cursor.");
    const bounded = Math.max(1, Math.min(limit, PULL_LIMIT));
    const found = await this.#pool.query(
      // Order by the number, not by its text form ("10" sorts before "9").
      "SELECT r.kind, r.id, r.row, r.seq::text AS seq_text FROM zero_ha_findings_record r WHERE r.seq > $1::bigint ORDER BY r.seq LIMIT $2",
      [cursor, bounded],
    );
    const entries = found.rows.map(item => ({ kind: item.kind as HaRecordKind, id: String(item.id), row: JSON.parse(item.row) as Row, seq: String(item.seq_text) }));
    return { entries, cursor: entries.at(-1)?.seq ?? cursor };
  }

  async #change(fingerprint: string, patchFor: (latest: Row, nowIso: string) => Row, history: History | undefined): Promise<HaFamilyChange | null> {
    return this.#write(async client => {
      const rows = (await this.#family(client, [fingerprint])).get(fingerprint) ?? [];
      const before = this.#kit.latestRecordRow(rows);
      if (!before) return null;
      const nowIso = new Date().toISOString();
      const patch = patchFor(before, nowIso);
      const writes: HaRecordEntry[] = [];
      for (const row of rows) {
        const next = { ...row, ...patch };
        if (this.#kit.canonicalRecordJson(next) !== this.#kit.canonicalRecordJson(row)) writes.push({ kind: "finding", id: String(row.id), row: next });
      }
      const after = { ...before, ...patch };
      const entry = history?.({ before, after, labels: this.#kit.familyLabels(rows) });
      if (entry) {
        const item = this.#kit.historyRow(fingerprint, entry, nowIso);
        writes.push({ kind: "history", id: String(item.id), row: item });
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
