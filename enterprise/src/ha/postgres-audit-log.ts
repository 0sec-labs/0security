// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Audit log in the shared database. Append takes a transaction advisory lock, assigns the next id itself
// (no sequence, so a rollback cannot leave a gap), and links the hash chain. The CLI passes the free chain
// helpers through AuditChainKit so this file does not import the open engine. The CLI opens this store from
// ha-bridge and passes it to configureAudit when ZERO_HA_DATABASE_URL is set (see docs/design/ha-server.md Phase 3).
import type { Pool, PoolClient } from "pg";

/** Fixed advisory-lock key for the audit append. Arbitrary but fixed, distinct from migrations and leaders. */
export const AUDIT_LOCK_KEY = 7_204_061_201;

export type HaAuditOutcome = "ok" | "denied" | "error";
export interface HaAuditEvent { id: number; ts: string; actor: string; action: string; subject: string; outcome: HaAuditOutcome; detail: Record<string, unknown> }
export interface HaAuditInput { actor: string; action: string; subject?: string; outcome?: HaAuditOutcome; detail?: Record<string, unknown>; ts?: string }
export interface HaAuditPage { events: HaAuditEvent[]; nextBefore: number | null }
export interface HaAuditQuery { limit?: number; before?: number; q?: string }
export interface HaAuditRangeQuery { since?: string; until?: string; types?: readonly string[]; afterId?: number; limit?: number }
export interface HaAuditChainRow {
  id: number; ts: string; actor: string; action: string; subject: string; outcome: string; detailJson: string;
  prevHash: string | null; hash: string | null;
}
export interface HaAuditCheckpoint {
  id: number; throughId: number; throughHash: string; dropped: number; ts: string; prevCheckpointHash: string; hash: string;
}
export interface HaAuditPruneResult { pruned: number; throughId: number | null; throughHash: string | null }
export interface HaAuditChainReport {
  ok: boolean;
  rows: number;
  unchainedRows: number;
  checkpoints: number;
  rotatedRows: number;
  firstId: number | null;
  lastId: number | null;
  headHash: string | null;
  firstBreak: { id: number | null; reason: string } | null;
}

/**
 * Free chain and redaction helpers from the open engine, handed in by the CLI (same pattern as AuditChainSource).
 * Names match AuditChainKit in packages/engine/src/storage/audit-log-store.ts.
 */
export interface HaAuditChainKit {
  genesisHash: string;
  maxRows: number;
  rowHash(prevHash: string, row: Pick<HaAuditChainRow, "id" | "ts" | "actor" | "action" | "subject" | "outcome" | "detailJson">): string;
  checkpointHash(c: Pick<HaAuditCheckpoint, "prevCheckpointHash" | "throughId" | "throughHash" | "dropped" | "ts">): string;
  check(input: { rows: HaAuditChainRow[]; checkpoints: HaAuditCheckpoint[]; highestIdEver: number | null }): HaAuditChainReport;
  redactDetail(detail: Record<string, unknown> | undefined): Record<string, unknown>;
  scrubText(value: string): string;
}

const rowToEvent = (row: Record<string, unknown>): HaAuditEvent => {
  let detail: Record<string, unknown> = {};
  try { detail = JSON.parse(String(row.detail_json)) as Record<string, unknown>; } catch { /* keep empty */ }
  return { id: Number(row.id), ts: String(row.ts), actor: String(row.actor), action: String(row.action), subject: String(row.subject), outcome: row.outcome as HaAuditOutcome, detail };
};
const rowToChain = (row: Record<string, unknown>): HaAuditChainRow => ({
  id: Number(row.id), ts: String(row.ts), actor: String(row.actor), action: String(row.action), subject: String(row.subject), outcome: String(row.outcome), detailJson: String(row.detail_json),
  prevHash: row.prev_hash === null || row.prev_hash === undefined ? null : String(row.prev_hash),
  hash: row.hash === null || row.hash === undefined ? null : String(row.hash),
});
const rowToCheckpoint = (row: Record<string, unknown>): HaAuditCheckpoint => ({
  id: Number(row.id), throughId: Number(row.through_id), throughHash: String(row.through_hash), dropped: Number(row.dropped),
  ts: String(row.ts), prevCheckpointHash: String(row.prev_checkpoint_hash), hash: String(row.hash),
});

export class PostgresAuditLogStore {
  readonly #pool: Pool;
  readonly #kit: HaAuditChainKit;
  readonly #maxRows: number;
  constructor(pool: Pool, kit: HaAuditChainKit, options: { maxRows?: number } = {}) {
    this.#pool = pool;
    this.#kit = kit;
    this.#maxRows = Math.max(1, options.maxRows ?? kit.maxRows);
  }

  async append(input: HaAuditInput): Promise<void> {
    try {
      const outcome: HaAuditOutcome = input.outcome === "denied" || input.outcome === "error" ? input.outcome : "ok";
      const row = {
        ts: input.ts ?? new Date().toISOString(),
        actor: this.#kit.scrubText(String(input.actor ?? "system")),
        action: this.#kit.scrubText(String(input.action ?? "unknown")),
        subject: this.#kit.scrubText(String(input.subject ?? "")),
        outcome,
        detailJson: JSON.stringify(this.#kit.redactDetail(input.detail)),
      };
      const client = await this.#pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [AUDIT_LOCK_KEY]);
        const last = await client.query("SELECT id, hash FROM zero_ha_audit_events ORDER BY id DESC LIMIT 1");
        const checkpoint = await client.query("SELECT through_hash FROM zero_ha_audit_checkpoints ORDER BY id DESC LIMIT 1");
        const lastRow = last.rows[0] as { id?: number; hash?: string | null } | undefined;
        const id = Number(lastRow?.id ?? 0) + 1;
        const prevHash = lastRow ? (lastRow.hash ?? this.#kit.genesisHash) : (checkpoint.rows[0]?.through_hash ?? this.#kit.genesisHash);
        const hash = this.#kit.rowHash(prevHash, { id, ...row });
        await client.query(
          "INSERT INTO zero_ha_audit_events (id, ts, actor, action, subject, outcome, detail_json, prev_hash, hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
          [id, row.ts, row.actor, row.action, row.subject, row.outcome, row.detailJson, prevHash, hash],
        );
        if (id > this.#maxRows && id % Math.min(100, this.#maxRows) === 0) await this.#rotate(client, id - this.#maxRows);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally { client.release(); }
    } catch { /* never surface */ }
  }

  async #rotate(client: PoolClient, throughId: number): Promise<void> {
    if (throughId < 1) return;
    const last = await client.query("SELECT id, hash FROM zero_ha_audit_events WHERE id <= $1 ORDER BY id DESC LIMIT 1", [throughId]);
    const row = last.rows[0] as { id?: number; hash?: string | null } | undefined;
    if (!row?.id) return;
    const count = await client.query("SELECT COUNT(*) AS n FROM zero_ha_audit_events WHERE id <= $1", [row.id]);
    const previous = await client.query("SELECT hash FROM zero_ha_audit_checkpoints ORDER BY id DESC LIMIT 1");
    const prevCp = await client.query("SELECT COALESCE(MAX(id), 0) AS id FROM zero_ha_audit_checkpoints");
    const cp = {
      id: Number(prevCp.rows[0].id) + 1,
      throughId: row.id,
      throughHash: row.hash ?? this.#kit.genesisHash,
      dropped: Number(count.rows[0].n),
      ts: new Date().toISOString(),
      prevCheckpointHash: previous.rows[0]?.hash ?? this.#kit.genesisHash,
    };
    await client.query(
      "INSERT INTO zero_ha_audit_checkpoints (id, through_id, through_hash, dropped, ts, prev_checkpoint_hash, hash) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [cp.id, cp.throughId, cp.throughHash, cp.dropped, cp.ts, cp.prevCheckpointHash, this.#kit.checkpointHash(cp)],
    );
    await client.query("DELETE FROM zero_ha_audit_events WHERE id <= $1", [row.id]);
  }

  async list(query: HaAuditQuery = {}): Promise<HaAuditPage> {
    try {
      const limit = Math.min(500, Math.max(1, Math.trunc(query.limit ?? 100) || 100));
      const where: string[] = []; const args: unknown[] = [];
      if (typeof query.before === "number" && Number.isFinite(query.before)) { where.push(`id < $${args.length + 1}`); args.push(query.before); }
      const q = query.q?.trim().slice(0, 100);
      if (q) {
        const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
        where.push(`(action LIKE $${args.length + 1} ESCAPE '\\' OR subject LIKE $${args.length + 2} ESCAPE '\\' OR actor LIKE $${args.length + 3} ESCAPE '\\')`);
        args.push(like, like, like);
      }
      args.push(limit + 1);
      const sql = `SELECT id, ts, actor, action, subject, outcome, detail_json FROM zero_ha_audit_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT $${args.length}`;
      const rows = (await this.#pool.query(sql, args)).rows;
      const page = rows.slice(0, limit).map(rowToEvent);
      return { events: page, nextBefore: rows.length > limit ? page.at(-1)!.id : null };
    } catch { return { events: [], nextBefore: null }; }
  }

  async queryEvents(query: HaAuditRangeQuery = {}): Promise<HaAuditEvent[]> {
    const where: string[] = []; const args: unknown[] = [];
    if (typeof query.afterId === "number" && Number.isFinite(query.afterId)) { where.push(`id > $${args.length + 1}`); args.push(query.afterId); }
    if (query.since) { where.push(`ts >= $${args.length + 1}`); args.push(query.since); }
    if (query.until) { where.push(`ts < $${args.length + 1}`); args.push(query.until); }
    const types = (query.types ?? []).map(type => type.trim()).filter(Boolean);
    if (types.length) {
      where.push(`(${types.map((_, i) => `(action = $${args.length + i * 2 + 1} OR action LIKE $${args.length + i * 2 + 2} ESCAPE '\\')`).join(" OR ")})`);
      for (const type of types) args.push(type, `${type.replace(/[\\%_]/g, "\\$&")}.%`);
    }
    const limit = query.limit !== undefined && Number.isSafeInteger(query.limit) && query.limit > 0 ? query.limit : undefined;
    const newest = limit !== undefined && query.afterId === undefined;
    const sql = `SELECT id, ts, actor, action, subject, outcome, detail_json FROM zero_ha_audit_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id ${newest ? "DESC" : "ASC"}${limit !== undefined ? ` LIMIT $${args.length + 1}` : ""}`;
    if (limit !== undefined) args.push(limit);
    const events = (await this.#pool.query(sql, args)).rows.map(rowToEvent);
    return newest ? events.reverse() : events;
  }

  async latestId(): Promise<number> {
    try { return Number((await this.#pool.query("SELECT COALESCE(MAX(id), 0) AS id FROM zero_ha_audit_events")).rows[0].id) || 0; }
    catch { return 0; }
  }
  async oldestId(): Promise<number> {
    try { return Number((await this.#pool.query("SELECT COALESCE(MIN(id), 0) AS id FROM zero_ha_audit_events")).rows[0].id) || 0; }
    catch { return 0; }
  }

  async verify(): Promise<HaAuditChainReport> {
    const rows = (await this.#pool.query("SELECT id, ts, actor, action, subject, outcome, detail_json, prev_hash, hash FROM zero_ha_audit_events ORDER BY id ASC")).rows.map(rowToChain);
    const checkpoints = (await this.#pool.query("SELECT id, through_id, through_hash, dropped, ts, prev_checkpoint_hash, hash FROM zero_ha_audit_checkpoints ORDER BY id ASC")).rows.map(rowToCheckpoint);
    const highest = await this.latestId();
    return this.#kit.check({ rows, checkpoints, highestIdEver: highest || null });
  }

  async queryChainRows(query: { since?: string; until?: string; limit?: number } = {}): Promise<HaAuditChainRow[]> {
    const where: string[] = []; const args: unknown[] = [];
    if (query.since) { where.push(`ts >= $${args.length + 1}`); args.push(query.since); }
    if (query.until) { where.push(`ts < $${args.length + 1}`); args.push(query.until); }
    const limit = query.limit !== undefined && Number.isSafeInteger(query.limit) && query.limit > 0 ? query.limit : undefined;
    const sql = `SELECT id, ts, actor, action, subject, outcome, detail_json, prev_hash, hash FROM zero_ha_audit_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id ${limit !== undefined ? "DESC" : "ASC"}${limit !== undefined ? ` LIMIT $${args.length + 1}` : ""}`;
    if (limit !== undefined) args.push(limit);
    const rows = (await this.#pool.query(sql, args)).rows.map(rowToChain);
    return limit !== undefined ? rows.reverse() : rows;
  }

  async queryChainEvents(query: { afterId: number; limit: number }): Promise<Array<HaAuditEvent & { prevHash: string | null; hash: string | null }>> {
    const limit = Number.isSafeInteger(query.limit) && query.limit > 0 ? query.limit : 100;
    const rows = (await this.#pool.query(
      "SELECT id, ts, actor, action, subject, outcome, detail_json, prev_hash, hash FROM zero_ha_audit_events WHERE id > $1 ORDER BY id ASC LIMIT $2",
      [Math.max(0, Math.floor(query.afterId)), limit],
    )).rows;
    return rows.map(row => ({ ...rowToEvent(row), prevHash: row.prev_hash === null || row.prev_hash === undefined ? null : String(row.prev_hash), hash: row.hash === null || row.hash === undefined ? null : String(row.hash) }));
  }

  async planPrune(before: string): Promise<HaAuditChainRow[]> {
    const newest = await this.latestId();
    const rows = (await this.#pool.query(
      "SELECT id, ts, actor, action, subject, outcome, detail_json, prev_hash, hash FROM zero_ha_audit_events WHERE id < $1 ORDER BY id ASC",
      [newest],
    )).rows.map(rowToChain);
    const end = rows.findIndex(row => !(row.ts < before));
    return end === -1 ? rows : rows.slice(0, end);
  }

  async prune(before: string, archive: (rows: HaAuditChainRow[]) => void | Promise<void>): Promise<HaAuditPruneResult> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [AUDIT_LOCK_KEY]);
      const newest = Number((await client.query("SELECT COALESCE(MAX(id), 0) AS id FROM zero_ha_audit_events")).rows[0].id) || 0;
      const all = (await client.query(
        "SELECT id, ts, actor, action, subject, outcome, detail_json, prev_hash, hash FROM zero_ha_audit_events WHERE id < $1 ORDER BY id ASC",
        [newest],
      )).rows.map(rowToChain);
      const end = all.findIndex(row => !(row.ts < before));
      const rows = end === -1 ? all : all.slice(0, end);
      if (!rows.length) { await client.query("COMMIT"); return { pruned: 0, throughId: null, throughHash: null }; }
      await archive(rows);
      await this.#rotate(client, rows.at(-1)!.id);
      await client.query("COMMIT");
      const last = rows.at(-1)!;
      return { pruned: rows.length, throughId: last.id, throughHash: last.hash };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async hashAtId(id: number): Promise<string | null> {
    try {
      const row = await this.#pool.query("SELECT hash FROM zero_ha_audit_events WHERE id = $1", [id]);
      if (row.rows[0]?.hash) return String(row.rows[0].hash);
      return this.checkpointHashAt(id);
    } catch { return null; }
  }
  async checkpointHashAt(throughId: number): Promise<string | null> {
    try {
      const row = await this.#pool.query("SELECT through_hash FROM zero_ha_audit_checkpoints WHERE through_id = $1", [throughId]);
      return row.rows[0]?.through_hash ?? null;
    } catch { return null; }
  }
  async close(): Promise<void> { /* the pool belongs to the session store handle */ }
}
