/**
 * The on-disk queue behind the licensed SIEM push (enterprise/src/siem). Free, generic storage: a table of copied audit
 * events keyed by their audit id and a small key/value table for cursors and per-sink state. It knows nothing of sinks,
 * licenses or collectors; the enterprise code decides what goes in and when it leaves. Kept in the server database, so
 * queued events survive a restart and a collector outage, and a second process (`config siem-backfill`) can leave a
 * request that the running server picks up.
 */
import { ensureDatabaseDirectory } from "./db-directory.js";
import { resolveOsecDbPath } from "./database.js";
import { createShimmedDatabase, type ShimmedDatabase } from "./wasm-shim.js";

export const SIEM_QUEUE_TABLES = ["siem_queue", "siem_meta"] as const;

export interface SiemQueueRow { id: number; payload: string }

export interface SiemQueueStore {
  /** Adds rows; a row whose id is already queued is kept as it is (enqueueing is idempotent). */
  insert(rows: readonly SiemQueueRow[]): void;
  /** Rows with an id above `afterId`, oldest first. */
  read(afterId: number, limit: number): SiemQueueRow[];
  /** Number of rows with an id above `afterId`. */
  count(afterId?: number): number;
  /** Smallest and largest queued id, or null when empty. */
  bounds(): { first: number; last: number } | null;
  /** Removes rows with an id up to `id`. Returns how many went. */
  deleteThrough(id: number): number;
  /** Removes the oldest rows so that at most `keep` remain. Returns how many went. */
  trimTo(keep: number): number;
  /** Removes every row. */
  clear(): void;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  deleteMeta(key: string): void;
  /** Meta keys that start with `prefix`. */
  metaKeys(prefix: string): string[];
  /** Runs `fn` in one write transaction. */
  transaction<T>(fn: () => T): T;
}

const handles = new Map<string, { db: ShimmedDatabase; depth: number }>();

function open(path: string): { db: ShimmedDatabase; depth: number } {
  const known = handles.get(path);
  if (known) return known;
  if (path !== ":memory:") ensureDatabaseDirectory(path);
  const db = createShimmedDatabase(path);
  db.pragma("busy_timeout = 5000");
  db.exec(`CREATE TABLE IF NOT EXISTS siem_queue (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS siem_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const entry = { db, depth: 0 };
  handles.set(path, entry);
  return entry;
}

/** Opens (creating when needed) the queue tables in the database at `dbPath` (default: the 0 database). */
export function openSiemQueue(dbPath?: string): SiemQueueStore {
  const path = dbPath === ":memory:" ? ":memory:" : resolveOsecDbPath(dbPath);
  const entry = open(path);
  const { db } = entry;
  // One write transaction per connection: a call made inside store.transaction joins it instead of nesting.
  const inTransaction = <T>(fn: () => T): T => {
    if (entry.depth > 0) return fn();
    entry.depth++;
    try { return db.transaction(fn).immediate(); } finally { entry.depth--; }
  };
  const store: SiemQueueStore = {
    insert(rows) {
      if (!rows.length) return;
      const stmt = db.prepare("INSERT OR IGNORE INTO siem_queue (id, payload) VALUES (?, ?)");
      inTransaction(() => { for (const row of rows) stmt.run(row.id, row.payload); });
    },
    read(afterId, limit) {
      return (db.prepare("SELECT id, payload FROM siem_queue WHERE id > ? ORDER BY id ASC LIMIT ?").all(afterId, Math.max(1, Math.floor(limit))) as Array<Record<string, unknown>>)
        .map(row => ({ id: Number(row.id), payload: String(row.payload) }));
    },
    count(afterId = 0) {
      return Number((db.prepare("SELECT COUNT(*) AS n FROM siem_queue WHERE id > ?").get(afterId) as { n?: number } | undefined)?.n ?? 0);
    },
    bounds() {
      const row = db.prepare("SELECT MIN(id) AS first, MAX(id) AS last FROM siem_queue").get() as { first?: number | null; last?: number | null } | undefined;
      return row?.first === null || row?.first === undefined ? null : { first: Number(row.first), last: Number(row.last) };
    },
    deleteThrough(id) {
      return Number(db.prepare("DELETE FROM siem_queue WHERE id <= ?").run(id).changes ?? 0);
    },
    trimTo(keep) {
      const total = store.count();
      if (total <= keep) return 0;
      const cut = db.prepare("SELECT id FROM siem_queue ORDER BY id ASC LIMIT 1 OFFSET ?").get(total - keep - 1) as { id?: number } | undefined;
      return cut?.id === undefined ? 0 : store.deleteThrough(Number(cut.id));
    },
    clear() { db.exec("DELETE FROM siem_queue"); },
    getMeta(key) {
      const row = db.prepare("SELECT value FROM siem_meta WHERE key = ?").get(key) as { value?: string } | undefined;
      return row?.value ?? null;
    },
    setMeta(key, value) { db.prepare("INSERT INTO siem_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value); },
    deleteMeta(key) { db.prepare("DELETE FROM siem_meta WHERE key = ?").run(key); },
    metaKeys(prefix) {
      return (db.prepare("SELECT key FROM siem_meta WHERE substr(key, 1, ?) = ? ORDER BY key").all(prefix.length, prefix) as Array<{ key: string }>).map(row => String(row.key));
    },
    transaction(fn) { return inTransaction(fn); },
  };
  return store;
}

/** Releases cached connections (database reset, tests). */
export function closeSiemQueue(dbPath?: string): void {
  const paths = dbPath === undefined ? [...handles.keys()] : [dbPath === ":memory:" ? ":memory:" : resolveOsecDbPath(dbPath)];
  for (const path of paths) { try { handles.get(path)?.db.close(); } catch { /* already closed */ } handles.delete(path); }
}
