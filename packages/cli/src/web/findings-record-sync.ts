// Keeps one replica in step with the shared findings record (HA phase 4, docs/design/ha-server.md "Findings database").
//
// Publish: every local database this replica writes (its main database and one per scan run) gets an outbox. Rows
// it lists go to the record in one transaction; the first time a database is seen, everything it holds goes too.
// Pull: rows past this replica's cursor are applied to a local read copy, with the cursor, in one SQLite transaction.
// The Findings view, triage and the findings API read the copy. Only the pull may write to it.
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { FindingsRecordStore, osecDB as OsecDb } from "@0/engine/storage";

export interface FindingsRecordSyncOptions {
  store: FindingsRecordStore;
  /** The local read copy of the record. A file of its own, never one a writer uses. */
  copyPath: string;
  /** Local databases this replica writes, read at each publish. */
  localPaths: () => string[];
  /** Open a local database for publishing. Defaults to a fresh handle closed after use. */
  openLocal?: (path: string) => Promise<{ db: OsecDb; release: () => void }>;
  intervalMs?: number;
  onError?: (error: unknown) => void;
}

interface Published { identity: string; version: string; complete: boolean }

const PAGE = 1000;

function fileState(path: string): { identity: string; version: string } | undefined {
  try { const stat = statSync(path); return { identity: `${stat.dev}:${stat.ino}`, version: `${stat.mtimeMs}:${stat.size}` }; } catch { return undefined; }
}

export class FindingsRecordSync {
  readonly store: FindingsRecordStore;
  readonly copyPath: string;
  readonly #options: FindingsRecordSyncOptions;
  readonly #published = new Map<string, Published>();
  #copy: OsecDb | undefined;
  #tail: Promise<void> = Promise.resolve();
  #queued: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #failing = false;

  constructor(options: FindingsRecordSyncOptions) {
    this.#options = options;
    this.store = options.store;
    this.copyPath = options.copyPath;
  }

  async #openCopy(): Promise<OsecDb> {
    if (this.#copy) return this.#copy;
    const { osecDB } = await import("@0/engine/storage");
    mkdirSync(dirname(this.copyPath), { recursive: true, mode: 0o700 });
    const copy = new osecDB(this.copyPath);
    try { copy.installRecordCopyGuard(); } catch (error) { copy.close(); throw error; }
    this.#copy = copy;
    return copy;
  }

  async #openLocal(path: string): Promise<{ db: OsecDb; release: () => void }> {
    if (this.#options.openLocal) return this.#options.openLocal(path);
    const { osecDB } = await import("@0/engine/storage");
    const db = new osecDB(path);
    return { db, release: () => db.close() };
  }

  /** Send what local databases changed since the last publish. */
  async publish(): Promise<number> {
    let written = 0;
    for (const path of this.#options.localPaths()) {
      if (path === this.copyPath) continue;
      const state = fileState(path);
      if (!state) { this.#published.delete(path); continue; }
      let known = this.#published.get(path);
      // A database that was replaced (reset, restored) is a new one: publish all of it again.
      if (known && known.identity !== state.identity) known = undefined;
      if (known?.complete && known.version === state.version) continue;
      const { db, release } = await this.#openLocal(path);
      try {
        if (!known?.complete) {
          // The outbox comes first, so a write during the full read is listed and sent next time.
          db.installRecordOutbox();
          for (let after = 0; ;) {
            const page = db.readRecordPage(after);
            written += await this.store.publish(page.entries);
            after = page.lastRowid;
            if (page.done) break;
          }
        }
        for (;;) {
          const outbox = db.readRecordOutbox(PAGE * 5);
          if (outbox.maxSeq === 0) break;
          written += await this.store.publish(outbox.entries);
          db.clearRecordOutbox(outbox.maxSeq);
        }
      } finally {
        release();
      }
      // The version from before this publish: a write that lands during it changes the file again and is picked up next time.
      this.#published.set(path, { identity: state.identity, version: state.version, complete: true });
    }
    return written;
  }

  /** Apply what the record changed since this replica's cursor. */
  async pull(): Promise<number> {
    const copy = await this.#openCopy();
    let cursor = copy.recordCopyCursor();
    let applied = 0;
    for (;;) {
      const page = await this.store.pull(cursor, PAGE);
      if (page.entries.length === 0) break;
      applied += copy.applyRecordEntries(page.entries, page.cursor);
      cursor = page.cursor;
      if (page.entries.length < PAGE) break;
    }
    return applied;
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
    try { this.#copy?.close(); } catch { /* already closed */ }
    this.#copy = undefined;
  }
}
