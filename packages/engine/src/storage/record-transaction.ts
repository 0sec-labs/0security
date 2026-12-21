// Changes through the shared findings record (HA phase 4). An upload, a delete or an edit of a finding that another
// replica found runs the same repository code as on one server, on a scratch in-memory database that holds the rows
// the change reads. What the change wrote and deleted goes back to the record in the same locked transaction, so two
// replicas never decide on different views of the record.
import { osecDB } from "./database.js";
import type { FindingsRecordStore, RecordEntry, RecordKind, RecordRow, RecordTransaction } from "./findings-record.js";

/** Loads the rows a change reads, inside the record's transaction. */
export type RecordLoad = (tx: RecordTransaction) => Promise<RecordEntry[]>;

/** Run `op` on a scratch database seeded by `load`, and write what it changed to the record, all as one writer. */
export async function runOnRecord<T>(store: FindingsRecordStore, load: RecordLoad, op: (db: osecDB) => T): Promise<T> {
  return store.transact(async tx => {
    const seed = await load(tx);
    const db = new osecDB(":memory:");
    try {
      db.seedRecordRows(seed);
      db.installRecordOutbox();
      const result = op(db);
      const changes = db.readRecordOutbox(Number.MAX_SAFE_INTEGER);
      return { upserts: changes.entries, deletes: changes.deletes, result };
    } finally {
      db.close();
    }
  });
}

const idOf = (row: RecordRow): string => String(row.id);
const strings = (rows: readonly RecordRow[], field: string): string[] => [...new Set(rows.flatMap(row => typeof row[field] === "string" && row[field] ? [row[field] as string] : []))];

class Loaded {
  readonly #entries = new Map<string, RecordEntry>();
  constructor(readonly tx: RecordTransaction) {}
  async select(kind: RecordKind, field: Parameters<RecordTransaction["select"]>[1], values: readonly string[]): Promise<RecordRow[]> {
    if (values.length === 0) return [];
    const rows = await this.tx.select(kind, field, values);
    for (const row of rows) this.#entries.set(`${kind}\u0000${idOf(row)}`, { kind, id: idOf(row), row });
    return rows;
  }
  get entries(): RecordEntry[] { return [...this.#entries.values()]; }
}

/** Finding families and what hangs off them: verdicts, scan events, work items, artifacts, scans and cases. */
async function families(loaded: Loaded, fingerprints: readonly string[]): Promise<RecordRow[]> {
  const findings = await loaded.select("finding", "fingerprint", fingerprints);
  const ids = findings.map(idOf);
  await loaded.select("verdict", "findingId", ids);
  await loaded.select("event", "findingId", ids);
  await loaded.select("work_item", "findingFingerprint", fingerprints);
  await loaded.select("artifact", "findingFingerprint", fingerprints);
  const scans = await loaded.select("scan", "id", strings(findings, "scanId"));
  await loaded.select("case", "target", strings(scans, "target"));
  return findings;
}

/** Upload records (findings-server scans) with every finding and event that refers to them. */
async function uploads(loaded: Loaded, scans: readonly RecordRow[]): Promise<void> {
  const ids = scans.map(idOf);
  const findings = await loaded.select("finding", "scanId", ids);
  await families(loaded, strings(findings, "fingerprint"));
  await loaded.select("event", "scanId", ids);
}

/** What each change through the record reads. */
export const RECORD_LOADS = {
  /** An upload: its upload record (to know it was imported) and the families it names (the "already known" check). */
  ingest: (scanId: string, repo: string, fingerprints: readonly string[]): RecordLoad => async tx => {
    const loaded = new Loaded(tx);
    await loaded.select("scan", "id", [scanId]);
    await loaded.select("case", "target", [repo]);
    await families(loaded, fingerprints);
    return loaded.entries;
  },
  /** Deleting one ingested finding, or an edit that reads the finding's family: the whole family. */
  family: (id: string): RecordLoad => async tx => {
    const loaded = new Loaded(tx);
    const rows = await loaded.select("finding", "id", [id]);
    await families(loaded, strings(rows, "fingerprint"));
    return loaded.entries;
  },
  /** Deleting a repository: its findings and families, and its upload records with what refers to them. */
  deleteRepo: (repo: string): RecordLoad => async tx => {
    const loaded = new Loaded(tx);
    const rows = await loaded.select("finding", "repo", [repo]);
    await families(loaded, strings(rows, "fingerprint"));
    await uploads(loaded, (await loaded.select("scan", "target", [repo])).filter(scan => scan.mode === "findings-server"));
    return loaded.entries;
  },
  /** Retention: every ingested finding (all of them belong to an upload record) and the upload records. */
  prune: (): RecordLoad => async tx => {
    const loaded = new Loaded(tx);
    const scans = await loaded.select("scan", "mode", ["findings-server"]);
    const rows = await loaded.select("finding", "repo", strings(scans, "target"));
    await families(loaded, strings(rows, "fingerprint"));
    await uploads(loaded, scans);
    return loaded.entries;
  },
  /** New or changed findings next to known ones (a variant next to its parent): those findings, their families and scans. */
  findings: (ids: readonly string[]): RecordLoad => async tx => {
    const loaded = new Loaded(tx);
    const rows = await loaded.select("finding", "id", ids);
    await families(loaded, strings(rows, "fingerprint"));
    await loaded.select("scan", "id", strings(rows, "scanId"));
    return loaded.entries;
  },
  /** An edit of one finding's own columns. */
  finding: (id: string): RecordLoad => async tx => {
    const loaded = new Loaded(tx);
    await loaded.select("finding", "id", [id]);
    return loaded.entries;
  },
} as const;
