import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { z } from "zod";
import { EngagementStoreError, ENGAGEMENT_LIMIT, FileEngagementDocumentStore, osecDB, type EngagementDocumentStore } from "@0/engine/storage";
import { homeStateDir, type Finding, type ScanReport } from "@0/engine/shared";
import { retainedScanSnapshot } from "./report-artifacts.js";
import { mainRecordPath } from "./findings-service.js";

class EngagementError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); this.name = "EngagementError"; }
}
const scanIdsSchema = z.array(z.string().trim().min(1).max(160)).max(100).refine(ids => new Set(ids).size === ids.length, "Scan IDs must be unique.");
const fieldsSchema = z.object({ name: z.string().trim().min(1).max(160), description: z.string().trim().max(8000).default(""), scanIds: scanIdsSchema.default([]), notes: z.string().trim().max(16000).optional() }).strict();
const actorSchema = z.object({ userId: z.string().trim().min(1).max(256), displayName: z.string().trim().min(1).max(256) }).strict();
type EngagementActor = z.infer<typeof actorSchema>;
const recordSchema = fieldsSchema.extend({ id: z.string().uuid(), revision: z.number().int().positive().default(1), createdAt: z.string().datetime(), updatedAt: z.string().datetime(), createdBy: actorSchema.optional(), updatedBy: actorSchema.optional() });
const updateSchema = fieldsSchema.partial().extend({ expectedRevision: z.number().int().positive().optional() }).strict();
const rowsSchema = z.array(recordSchema).max(ENGAGEMENT_LIMIT);
export type EngagementRecord = z.infer<typeof recordSchema>;
/** A save that keeps losing the compare-and-swap to other replicas answers 409 instead of overwriting. */
const SAVE_ATTEMPTS = 8;
function parse<S extends z.ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw new EngagementError(result.error.issues.map(issue => issue.message).join(" "));
  return result.data;
}
const fromStore = (cause: unknown): unknown => cause instanceof EngagementStoreError ? new EngagementError(cause.message, cause.statusCode) : cause;

/**
 * Operator-local collections, isolated by canonical workspace. Not a tenancy boundary. The reports are kept in an
 * `EngagementDocumentStore`: a file on one server, the shared database on several replicas. Scans are read from the
 * main database, or with a shared database from the read copy of every replica's main databases.
 */
export class EngagementStore {
  readonly workspace: string;
  readonly #store: EngagementDocumentStore;
  readonly #dbPath?: string;
  constructor(options: { workspace: string; stateDir?: string; dbPath?: string; /** Shared reports; default is the file under `stateDir`. */ store?: (workspace: string) => EngagementDocumentStore }) {
    this.workspace = realpathSync(options.workspace);
    this.#store = options.store ? options.store(this.workspace) : new FileEngagementDocumentStore({ workspace: this.workspace, stateDir: options.stateDir ?? homeStateDir() });
    if (this.#store.workspace !== this.workspace) throw new EngagementError("Engagement storage belongs to another workspace.", 500);
    this.#dbPath = options.dbPath;
  }
  async #read(): Promise<{ rows: EngagementRecord[]; version: number }> {
    let document;
    try { document = await this.#store.load(); } catch (cause) { throw fromStore(cause); }
    const rows = rowsSchema.safeParse(document.engagements);
    if (!rows.success || new Set(rows.data.map(row => row.id)).size !== rows.data.length) throw new EngagementError("Invalid engagement storage.", 500);
    return { rows: rows.data, version: document.version };
  }
  /** The database scans are read from: the main database, or the up-to-date read copy of the shared findings record. */
  async #scanDbPath(): Promise<string | undefined> { return mainRecordPath(this.#dbPath); }
  async #validateScans(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const db = new osecDB(await this.#scanDbPath());
    try { for (const id of ids) if (!db.getScan(id)) throw new EngagementError(`Selected scan was not found: ${id}`, 404); }
    finally { db.close(); }
  }
  /** Read, apply and save as one compare-and-swap; a lost swap re-reads and applies the change again. */
  async #transaction<T>(apply: (rows: EngagementRecord[]) => T): Promise<T> {
    for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
      const { rows, version } = await this.#read();
      const result = apply(rows);
      let saved: boolean;
      try { saved = await this.#store.save(rows, version); } catch (cause) { throw fromStore(cause); }
      if (saved) return result;
    }
    throw new EngagementError("Another report edit is in progress. Retry after it finishes.", 409);
  }
  async list(): Promise<EngagementRecord[]> { return (await this.#read()).rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }
  async get(id: string): Promise<EngagementRecord> {
    const row = (await this.#read()).rows.find(item => item.id === id);
    if (!row) throw new EngagementError("Engagement not found in this workspace.", 404);
    return row;
  }
  async create(input: unknown, actor?: EngagementActor): Promise<EngagementRecord> {
    const fields = parse(fieldsSchema, input);
    const attribution = actor ? parse(actorSchema, actor) : undefined;
    await this.#validateScans(fields.scanIds);
    const id = randomUUID();
    return this.#transaction(rows => {
      if (rows.length >= ENGAGEMENT_LIMIT) throw new EngagementError("Engagement limit reached.", 409);
      const now = new Date().toISOString();
      const row: EngagementRecord = { ...fields, id, revision: 1, createdAt: now, updatedAt: now, ...(attribution ? { createdBy: attribution, updatedBy: attribution } : {}) };
      rows.push(row); return structuredClone(row);
    });
  }
  async update(id: string, input: unknown, actor?: EngagementActor): Promise<EngagementRecord> {
    const { expectedRevision, ...patch } = parse(updateSchema, input);
    const attribution = actor ? parse(actorSchema, actor) : undefined;
    if (patch.scanIds) await this.#validateScans(patch.scanIds);
    return this.#transaction(rows => {
      const index = rows.findIndex(row => row.id === id);
      if (index < 0) throw new EngagementError("Engagement not found in this workspace.", 404);
      if (attribution && expectedRevision === undefined) throw new EngagementError("Review the latest report before saving. Your draft has been kept.", 409);
      if (expectedRevision !== undefined && rows[index]!.revision !== expectedRevision) throw new EngagementError("Report changed. Your draft has been kept. Reload the latest version before saving.", 409);
      const row = parse(recordSchema, { ...rows[index], ...patch, revision: rows[index]!.revision + 1, updatedAt: new Date().toISOString(), ...(attribution ? { updatedBy: attribution } : {}) });
      rows[index] = row; return structuredClone(row);
    });
  }
  async report(id: string): Promise<EngagementReport> {
    const engagement = await this.get(id);
    const dbPath = await this.#scanDbPath();
    const db = new osecDB(dbPath);
    try {
      const sources = engagement.scanIds.map(scanId => {
        const scan = db.getScan(scanId);
        if (!scan) throw new EngagementError(`Selected scan was not found: ${scanId}`, 404);
        return { scan: { id: scan.id, target: scan.target, status: scan.status, startedAt: scan.startedAt, completedAt: scan.completedAt, durationMs: scan.durationMs }, report: retainedScanSnapshot(scanId, dbPath) };
      });
      return assembleEngagementReport(engagement, sources);
    } finally { db.close(); }
  }
}

type ReviewStatus = "verified" | "rejected" | "unreviewed";
interface EngagementReportSource {
  scan: { id: string; target: string; status: string; startedAt: string; completedAt: string | null; durationMs: number | null };
  report: ScanReport;
}
interface EngagementFindingGroup {
  key: string; fingerprint?: string; reviewStatus: ReviewStatus;
  occurrences: Array<{ scanId: string; findingId: string; finding: Finding }>;
}
export interface EngagementReport {
  schemaVersion: 1; engagement: EngagementRecord;
  coverage: { scanIds: string[]; kind: "selected-retained-scans" };
  scans: Array<EngagementReportSource["scan"] & { warnings: ScanReport["warnings"]; executionSuccessful?: boolean; exitReason?: ScanReport["exitReason"]; error?: string }>;
  findingGroups: EngagementFindingGroup[];
  summary: { scanCount: number; findingCount: number; uniqueFindingCount: number; verified: number; rejected: number; unreviewed: number };
}
function reviewStatus(finding: Finding): ReviewStatus {
  if (finding.status === "false-positive") return "rejected";
  if (finding.status === "verified" || finding.verification_result?.status === "reproduced") return "verified";
  return "unreviewed";
}
/** Exact selected evidence only. Conflicting family review states remain unreviewed. */
export function assembleEngagementReport(engagement: z.input<typeof recordSchema>, sources: EngagementReportSource[]): EngagementReport {
  const record = parse(recordSchema, engagement);
  const byScan = new Map(sources.map(source => [source.scan.id, source]));
  if (byScan.size !== sources.length || sources.length !== record.scanIds.length || record.scanIds.some(id => !byScan.has(id))) throw new EngagementError("Report sources must match exactly the selected scan IDs.", 404);
  const groups = new Map<string, EngagementFindingGroup>();
  let findingCount = 0;
  const scans = record.scanIds.map(id => {
    const source = byScan.get(id)!;
    for (const finding of source.report.findings) {
      findingCount++;
      const fingerprint = finding.fingerprint?.trim();
      const key = fingerprint ? `fingerprint:${fingerprint}` : `source:${id}:${finding.id}`;
      const status = reviewStatus(finding);
      let group = groups.get(key);
      if (!group) { group = { key, ...(fingerprint ? { fingerprint } : {}), reviewStatus: status, occurrences: [] }; groups.set(key, group); }
      else if (group.reviewStatus !== status) group.reviewStatus = "unreviewed";
      group.occurrences.push({ scanId: id, findingId: finding.id, finding: structuredClone(finding) });
    }
    return { ...source.scan, warnings: structuredClone(source.report.warnings), executionSuccessful: source.report.executionSuccessful, exitReason: source.report.exitReason, ...(source.report.error ? { error: source.report.error } : {}) };
  });
  const findingGroups = [...groups.values()];
  return { schemaVersion: 1, engagement: structuredClone(record), coverage: { scanIds: [...record.scanIds], kind: "selected-retained-scans" }, scans,
    findingGroups, summary: { scanCount: scans.length, findingCount, uniqueFindingCount: findingGroups.length,
      verified: findingGroups.filter(group => group.reviewStatus === "verified").length, rejected: findingGroups.filter(group => group.reviewStatus === "rejected").length, unreviewed: findingGroups.filter(group => group.reviewStatus === "unreviewed").length } };
}
