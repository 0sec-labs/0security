// RecordRepository: the SQLite side of the shared findings record (HA phase 4). Nothing here runs in single-node mode.
//
// A local database that a replica publishes gets an outbox: a table and triggers that list each inserted, changed or
// deleted row of the shared kinds (scans, cases, findings, verdicts, history, scan events, work items, artifacts) in the
// same transaction as the change, and an origin id that names this database (a reset makes a new file and a new id).
// The read copy of the record is an ordinary database whose rows only the pull may write; triggers refuse every other write.
import { randomUUID } from "node:crypto";
import { RECORD_KIND_ORDER, RECORD_TABLES, type PulledEntry, type RecordEntry, type RecordKey, type RecordKind, type RecordRow } from "../findings-record.js";
import { Repository } from "./base.js";

const OUTBOX = "zero_ha_outbox";
const ORIGIN = "zero_ha_outbox_origin";
const COPY_STATE = "zero_ha_record_copy";
const SOURCES = "zero_ha_published_sources";
const KIND_OF_TABLE = new Map(Object.entries(RECORD_TABLES).map(([kind, table]) => [table, kind as RecordKind] as const));
/** Message of the error a write to the read copy raises. */
export const RECORD_COPY_READ_ONLY = "Shared findings are read-only here: this change is not shared with the other replicas yet.";

export class RecordRepository extends Repository {
  /**
   * An update trigger condition that holds only when a column value changes. Schema upgrades rewrite every row with the
   * values it already has; those must neither fill the outbox nor trip the read copy's guard.
   */
  #changed(table: string): string {
    const columns = (this.sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name);
    return `(${columns.map(name => `NEW."${name}" IS NOT OLD."${name}"`).join(" OR ")})`;
  }

  /** Add the outbox table and triggers. Idempotent; the triggers are made again so they cover columns added since. */
  installRecordOutbox(): void {
    const statements = [
      `CREATE TABLE IF NOT EXISTS ${OUTBOX} (seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, rid TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS ${ORIGIN} (id INTEGER PRIMARY KEY CHECK (id = 1), origin TEXT NOT NULL)`,
    ];
    for (const table of Object.values(RECORD_TABLES)) {
      for (const event of ["insert", "update", "delete"]) statements.push(`DROP TRIGGER IF EXISTS ${OUTBOX}_${table}_${event}`);
      statements.push(`CREATE TRIGGER ${OUTBOX}_${table}_insert AFTER INSERT ON ${table} BEGIN INSERT INTO ${OUTBOX} (tbl, rid) VALUES ('${table}', NEW.id); END`);
      statements.push(`CREATE TRIGGER ${OUTBOX}_${table}_update AFTER UPDATE ON ${table} WHEN ${this.#changed(table)} BEGIN INSERT INTO ${OUTBOX} (tbl, rid) VALUES ('${table}', NEW.id); END`);
      statements.push(`CREATE TRIGGER ${OUTBOX}_${table}_delete AFTER DELETE ON ${table} BEGIN INSERT INTO ${OUTBOX} (tbl, rid) VALUES ('${table}', OLD.id); END`);
    }
    this.transaction(() => {
      for (const sql of statements) this.sqlite.exec(sql);
      this.sqlite.prepare(`INSERT OR IGNORE INTO ${ORIGIN} (id, origin) VALUES (1, ?)`).run(randomUUID());
    });
  }

  /** The id that names this database in the record, made when the outbox was installed. */
  recordOrigin(): string {
    const row = this.sqlite.prepare(`SELECT origin FROM ${ORIGIN} WHERE id = 1`).get() as { origin: string } | undefined;
    if (!row) throw new Error("This database has no record outbox.");
    return row.origin;
  }

  /**
   * Rows listed in the outbox, at most `limit` outbox entries: rows that exist now, and the keys of listed rows that
   * no longer do. `maxSeq` is 0 when it is empty.
   */
  readRecordOutbox(limit = 5000): { maxSeq: number; entries: RecordEntry[]; deletes: RecordKey[] } {
    return this.transaction(() => {
      const listed = this.sqlite.prepare(`SELECT seq, tbl, rid FROM ${OUTBOX} ORDER BY seq LIMIT ?`).all(limit) as Array<{ seq: number; tbl: string; rid: string }>;
      const wanted = new Map<RecordKind, Set<string>>();
      for (const item of listed) {
        const kind = KIND_OF_TABLE.get(item.tbl);
        if (kind) wanted.set(kind, (wanted.get(kind) ?? new Set()).add(item.rid));
      }
      const entries: RecordEntry[] = [];
      const deletes: RecordKey[] = [];
      for (const kind of RECORD_KIND_ORDER) {
        const ids = [...(wanted.get(kind) ?? [])];
        const found = this.#rows(kind, ids);
        entries.push(...found);
        const present = new Set(found.map(entry => entry.id));
        for (const id of ids) if (!present.has(id)) deletes.push({ kind, id });
      }
      return { maxSeq: listed.at(-1)?.seq ?? 0, entries, deletes };
    });
  }

  /** Rows of one kind with these ids, as they are now. */
  readRecordRows(kind: RecordKind, ids: readonly string[]): RecordEntry[] {
    return this.#rows(kind, [...ids]);
  }

  clearRecordOutbox(maxSeq: number): void {
    this.sqlite.prepare(`DELETE FROM ${OUTBOX} WHERE seq <= ?`).run(maxSeq);
  }

  /**
   * One page of everything this database records, for the first publish: scans after `afterRowid`, their findings,
   * the verdicts of those findings and the scans' events. History, cases, work items and artifacts come with the last page.
   */
  readRecordPage(afterRowid: number, limit = 50): { entries: RecordEntry[]; lastRowid: number; done: boolean } {
    return this.transaction(() => {
      const scans = this.sqlite.prepare("SELECT rowid AS zero_rowid, * FROM scans WHERE rowid > ? ORDER BY rowid LIMIT ?").all(afterRowid, limit) as Array<RecordRow & { zero_rowid: number }>;
      const entries: RecordEntry[] = [];
      for (const { zero_rowid: _rowid, ...scan } of scans) entries.push({ kind: "scan", id: String(scan.id), row: scan });
      const scanIds = scans.map(scan => String(scan.id));
      const findings = this.#where("finding", "scanId", scanIds);
      entries.push(...findings);
      entries.push(...this.#where("verdict", "findingId", findings.map(entry => entry.id)));
      entries.push(...this.#where("event", "scanId", scanIds));
      const done = scans.length < limit;
      if (done) {
        for (const kind of ["history", "case", "work_item", "artifact"] as const) {
          entries.push(...(this.sqlite.prepare(`SELECT * FROM ${RECORD_TABLES[kind]} ORDER BY rowid`).all() as RecordRow[]).map(row => ({ kind, id: String(row.id), row })));
        }
        // Findings whose scan row is gone still belong to the record.
        entries.push(...(this.sqlite.prepare("SELECT * FROM findings WHERE scanId NOT IN (SELECT id FROM scans)").all() as RecordRow[]).map(row => ({ kind: "finding" as const, id: String(row.id), row })));
      }
      return { entries, lastRowid: scans.at(-1)?.zero_rowid ?? afterRowid, done };
    });
  }

  #rows(kind: RecordKind, ids: string[]): RecordEntry[] {
    return this.#where(kind, "id", ids);
  }

  #where(kind: RecordKind, column: string, values: string[]): RecordEntry[] {
    const out: RecordEntry[] = [];
    for (let offset = 0; offset < values.length; offset += 300) {
      const chunk = values.slice(offset, offset + 300);
      const rows = this.sqlite.prepare(`SELECT * FROM ${RECORD_TABLES[kind]} WHERE ${column} IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as RecordRow[];
      for (const row of rows) out.push({ kind, id: String(row.id), row });
    }
    return out;
  }

  /**
   * Insert rows as they are, without checking foreign keys: the scratch database a change through the record runs on
   * starts with the rows that change reads.
   */
  seedRecordRows(entries: readonly RecordEntry[]): void {
    const columns = this.#columns();
    this.#withoutForeignKeys(() => this.transaction(() => {
      for (const kind of RECORD_KIND_ORDER) for (const entry of entries) if (entry.kind === kind) this.#upsert(kind, entry.row, columns.get(RECORD_TABLES[kind])!, "DO NOTHING");
    }));
  }

  /** Local databases this replica published, by path, with the origin each had (in the read copy). */
  listPublishedSources(): Map<string, string> {
    this.sqlite.exec(`CREATE TABLE IF NOT EXISTS ${SOURCES} (path TEXT PRIMARY KEY, origin TEXT NOT NULL)`);
    const rows = this.sqlite.prepare(`SELECT path, origin FROM ${SOURCES}`).all() as Array<{ path: string; origin: string }>;
    return new Map(rows.map(row => [row.path, row.origin] as const));
  }

  setPublishedSource(path: string, origin: string | null): void {
    this.sqlite.exec(`CREATE TABLE IF NOT EXISTS ${SOURCES} (path TEXT PRIMARY KEY, origin TEXT NOT NULL)`);
    if (origin === null) this.sqlite.prepare(`DELETE FROM ${SOURCES} WHERE path = ?`).run(path);
    else this.sqlite.prepare(`INSERT INTO ${SOURCES} (path, origin) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET origin = excluded.origin`).run(path, origin);
  }

  #columns(): Map<string, Set<string>> {
    const columns = new Map<string, Set<string>>();
    for (const table of Object.values(RECORD_TABLES)) {
      columns.set(table, new Set((this.sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name)));
    }
    return columns;
  }

  #withoutForeignKeys<T>(fn: () => T): T {
    const foreignKeys = Number((this.sqlite.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys);
    if (foreignKeys) this.sqlite.pragma("foreign_keys = OFF");
    try { return fn(); } finally { if (foreignKeys) this.sqlite.pragma("foreign_keys = ON"); }
  }

  /** Insert one row; columns this build does not know are skipped. False when the row has no id. */
  #upsert(kind: RecordKind, row: RecordRow, known: Set<string>, conflict?: string): boolean {
    const names = Object.keys(row).filter(name => known.has(name));
    if (!names.includes("id")) return false;
    const values = names.map(name => storable(row[name]));
    const quoted = names.map(name => `"${name}"`);
    const update = names.filter(name => name !== "id").map(name => `"${name}" = excluded."${name}"`);
    // History and scan events are append-only, locally and in the record.
    const onConflict = conflict ?? (kind === "history" || kind === "event" || update.length === 0 ? "DO NOTHING" : `DO UPDATE SET ${update.join(", ")}`);
    this.sqlite.prepare(`INSERT INTO ${RECORD_TABLES[kind]} (${quoted.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) ON CONFLICT(id) ${onConflict}`).run(...values);
    return true;
  }

  /** Make this database a read copy of the record: add its cursor table and the triggers that refuse other writers. Idempotent. */
  installRecordCopyGuard(): void {
    const statements = [
      `CREATE TABLE IF NOT EXISTS ${COPY_STATE} (id INTEGER PRIMARY KEY CHECK (id = 1), cursor TEXT NOT NULL DEFAULT '0', applying INTEGER NOT NULL DEFAULT 0)`,
      `INSERT OR IGNORE INTO ${COPY_STATE} (id) VALUES (1)`,
    ];
    const outsidePull = `(SELECT applying FROM ${COPY_STATE} WHERE id = 1) = 0`;
    for (const table of Object.values(RECORD_TABLES)) {
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        const name = `${COPY_STATE}_${table}_${event.toLowerCase()}`;
        const when = event === "UPDATE" ? `${outsidePull} AND ${this.#changed(table)}` : outsidePull;
        statements.push(`DROP TRIGGER IF EXISTS ${name}`);
        statements.push(`CREATE TRIGGER ${name} BEFORE ${event} ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, '${RECORD_COPY_READ_ONLY.replace(/'/g, "''")}'); END`);
      }
    }
    this.transaction(() => { for (const sql of statements) this.sqlite.exec(sql); });
  }

  /** The sequence of the last entry this read copy applied. */
  recordCopyCursor(): string {
    const row = this.sqlite.prepare(`SELECT cursor FROM ${COPY_STATE} WHERE id = 1`).get() as { cursor: string } | undefined;
    return row?.cursor ?? "0";
  }

  /**
   * Apply pulled entries and the new cursor in one transaction. A tombstone removes its row. Columns this build does
   * not know are skipped, so a newer replica can publish rows an older one still reads. Foreign keys are not checked
   * here: the record may hold a finding whose scan another replica removed.
   */
  applyRecordEntries(entries: readonly PulledEntry[], cursor: string): number {
    const columns = this.#columns();
    return this.#withoutForeignKeys(() => this.transaction(() => {
      this.sqlite.prepare(`UPDATE ${COPY_STATE} SET applying = 1 WHERE id = 1`).run();
      let applied = 0;
      for (const kind of RECORD_KIND_ORDER) {
        const table = RECORD_TABLES[kind];
        for (const entry of entries) {
          if (entry.kind !== kind) continue;
          if (entry.deleted) {
            this.sqlite.prepare(`DELETE FROM ${table} WHERE id = ?`).run(entry.id);
            applied++;
          } else if (this.#upsert(kind, entry.row, columns.get(table)!)) {
            applied++;
          }
        }
      }
      this.sqlite.prepare(`UPDATE ${COPY_STATE} SET applying = 0, cursor = ? WHERE id = 1`).run(cursor);
      return applied;
    }));
  }
}

function storable(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}
