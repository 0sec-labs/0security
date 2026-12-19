// Keeps one replica in step with the shared findings record (HA phase 4, docs/design/ha-server.md "Findings database").
//
// Publish: every local database this replica writes (its main database and one per scan run) gets an outbox and an
// origin id. Rows it lists, and rows it deleted, go to the record in one transaction; the first time a database is seen,
// everything it holds goes too. A database that was reset (a new origin at the same path) or removed has its rows
// deleted from the record; the read copy remembers which origin each path had, across restarts.
// Pull: rows past this replica's cursor are applied to two local read copies, each with its cursor in one SQLite
// transaction: one with every row (the Findings view, as one server merges its main and run databases) and one with
// the rows of main databases only (the findings API, the dashboard's cases and queue, scan events), as one server reads
// its main database there. Only the pull may write to them.
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { FindingsRecordStore, RecordKind, osecDB as OsecDb } from "@0/engine/storage";

/** Kinds with derived ids that several local databases can hold (DERIVED_KINDS in the engine). */
const DERIVED: ReadonlySet<RecordKind> = new Set(["case", "work_item", "artifact"]);

export interface FindingsRecordSyncOptions {
  store: FindingsRecordStore;
  /** The local read copy of the record. A file of its own, never one a writer uses. */
  copyPath: string;
  /** The read copy with rows of main databases only. Defaults to `copyPath` with `-main` before `.db`. */
  mainCopyPath?: string;
  /** Local databases this replica writes, read at each publish. */
  localPaths: () => string[];
  /** The replica's main database. Every other local path is a run database. Defaults to the first local path. */
  mainPath?: string;
  /** Open a local database for publishing. Defaults to a fresh handle closed after use. */
  openLocal?: (path: string) => Promise<{ db: OsecDb; release: () => void }>;
  intervalMs?: number;
  onError?: (error: unknown) => void;
}

interface Published { identity: string; version: string; complete: boolean; origin: string }

const PAGE = 1000;

function fileState(path: string): { identity: string; version: string } | undefined {
  try { const stat = statSync(path); return { identity: `${stat.dev}:${stat.ino}`, version: `${stat.mtimeMs}:${stat.size}` }; } catch { return undefined; }
}

export class FindingsRecordSync {
  readonly store: FindingsRecordStore;
  readonly copyPath: string;
  readonly mainCopyPath: string;
  readonly #options: FindingsRecordSyncOptions;
  readonly #published = new Map<string, Published>();
  #copy: OsecDb | undefined;
  #mainCopy: OsecDb | undefined;
  #tail: Promise<void> = Promise.resolve();
  #queued: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #failing = false;

  constructor(options: FindingsRecordSyncOptions) {
    this.#options = options;
    this.store = options.store;
    this.copyPath = options.copyPath;
    this.mainCopyPath = options.mainCopyPath ?? (options.copyPath.endsWith(".db") ? `${options.copyPath.slice(0, -3)}-main.db` : `${options.copyPath}-main`);
  }

  async #openGuarded(path: string): Promise<OsecDb> {
    const { osecDB } = await import("@0/engine/storage");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const copy = new osecDB(path);
    try { copy.installRecordCopyGuard(); } catch (error) { copy.close(); throw error; }
    return copy;
  }

  async #openCopy(): Promise<OsecDb> {
    this.#copy ??= await this.#openGuarded(this.copyPath);
    return this.#copy;
  }

  async #openMainCopy(): Promise<OsecDb> {
    this.#mainCopy ??= await this.#openGuarded(this.mainCopyPath);
    return this.#mainCopy;
  }

  async #openLocal(path: string): Promise<{ db: OsecDb; release: () => void }> {
    if (this.#options.openLocal) return this.#options.openLocal(path);
    const { osecDB } = await import("@0/engine/storage");
    const db = new osecDB(path);
    return { db, release: () => db.close() };
  }

  /** Send what local databases changed since the last publish, and delete the rows of databases that were reset or removed. */
  async publish(): Promise<number> {
    let written = 0;
    const copy = await this.#openCopy();
    const sources = copy.listPublishedSources();
    const paths = this.#options.localPaths().filter(path => path !== this.copyPath && path !== this.mainCopyPath);
    const mainPath = this.#options.mainPath ?? paths[0];
    for (const path of paths) {
      const state = fileState(path);
      if (!state) continue;
      let known = this.#published.get(path);
      // A database that was replaced (reset, restored) is a new one: publish all of it again.
      if (known && known.identity !== state.identity) known = undefined;
      if (known?.complete && known.version === state.version) continue;
      const { db, release } = await this.#openLocal(path);
      try {
        // The outbox comes first, so a write during the full read is listed and sent next time.
        if (!known?.complete) db.installRecordOutbox();
        const origin = `${path === mainPath ? "main" : "run"}:${db.recordOrigin()}`;
        const previous = sources.get(path);
        if (previous && previous !== origin) written += await this.store.retireOrigin(previous);
        if (previous !== origin) { copy.setPublishedSource(path, origin); sources.set(path, origin); }
        if (!known?.complete) {
          for (let after = 0; ;) {
            const page = db.readRecordPage(after);
            written += await this.store.publish(page.entries, { origin });
            after = page.lastRowid;
            if (page.done) break;
          }
        }
        for (;;) {
          const outbox = db.readRecordOutbox(PAGE * 5);
          if (outbox.maxSeq === 0) break;
          written += await this.store.publish(outbox.entries, { origin, deletes: outbox.deletes });
          db.clearRecordOutbox(outbox.maxSeq);
        }
        // The version from before this publish: a write that lands during it changes the file again and is picked up next time.
        this.#published.set(path, { identity: state.identity, version: state.version, complete: true, origin });
      } finally {
        release();
      }
    }
    // A database this replica published that is gone (a removed scan run): its rows leave the record.
    for (const [path, origin] of sources) {
      if (fileState(path)) continue;
      written += await this.store.retireOrigin(origin);
      copy.setPublishedSource(path, null);
      this.#published.delete(path);
    }
    return written;
  }

  /**
   * Apply what the record changed since this replica's cursors. Rows of run databases reach only the full copy; the main
   * copy keeps the version a main database published (a case or work item can be in both). A deleted case, work item or
   * artifact that a database here still holds is published again, so another database's delete does not hide it.
   */
  async pull(): Promise<number> {
    const copy = await this.#openCopy();
    const main = await this.#openMainCopy();
    let cursor = copy.recordCopyCursor();
    let mainCursor = main.recordCopyCursor();
    let applied = 0;
    const removed = new Map<RecordKind, Set<string>>();
    for (;;) {
      const from = BigInt(cursor) < BigInt(mainCursor) ? cursor : mainCursor;
      const page = await this.store.pull(from, PAGE);
      if (page.entries.length === 0) break;
      const past = (after: string) => page.entries.filter(entry => BigInt(entry.seq) > BigInt(after));
      applied += copy.applyRecordEntries(past(cursor), page.cursor);
      main.applyRecordEntries(past(mainCursor).filter(entry => entry.deleted || entry.scope !== "run"), page.cursor);
      for (const entry of page.entries) if (entry.deleted && DERIVED.has(entry.kind)) removed.set(entry.kind, (removed.get(entry.kind) ?? new Set()).add(entry.id));
      cursor = page.cursor;
      mainCursor = page.cursor;
      if (page.entries.length < PAGE) break;
    }
    if (removed.size > 0) await this.#republish(removed);
    return applied;
  }

  async #republish(removed: Map<RecordKind, Set<string>>): Promise<void> {
    for (const [path, known] of this.#published) {
      if (!fileState(path)) continue;
      const { db, release } = await this.#openLocal(path);
      try {
        const rows = [...removed].flatMap(([kind, ids]) => db.readRecordRows(kind, [...ids]));
        if (rows.length > 0) await this.store.publish(rows, { origin: known.origin });
      } finally {
        release();
      }
    }
  }

  /** Publish, then pull. A call always gets a run that starts after it was made, so a read sees writes made before it. */
  sync(): Promise<void> {
    if (this.#queued) return this.#queued;
    const run = this.#tail.then(async () => {
      this.#queued = undefined;
      await this.publish();
      await this.pull();
    });
    this.#queued = run;
    this.#tail = run.catch(() => undefined);
    return run;
  }

  /** Sync in the background so other replicas see this one's findings without a request here. */
  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      this.sync().then(() => { this.#failing = false; }, error => {
        // Reported once per outage, not on every tick.
        if (!this.#failing) this.#options.onError?.(error);
        this.#failing = true;
      });
    }, this.#options.intervalMs ?? 2_000);
    this.#timer.unref();
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#tail;
    for (const copy of [this.#copy, this.#mainCopy]) { try { copy?.close(); } catch { /* already closed */ } }
    this.#copy = undefined;
    this.#mainCopy = undefined;
  }
}
