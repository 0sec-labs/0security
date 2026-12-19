import {
  createShimmedDatabase,
  createDrizzleFromShim,
  type ShimmedDatabase,
} from "./wasm-shim.js";
import { ensureDatabaseDirectory } from "./db-directory.js";
import { existsSync } from "node:fs";
import * as schema from "./schema.js";
import type {
  ArtifactRecord,
  Finding,
  AttackResult,
  CaseRecord,
  TargetInfo,
  ScanConfig,
  AgentVerdict,
  PipelineEvent,
  FindingTriageStatus,
  WorkItemRecord,
  WorkerRecord,
  ImpactAssessment,
} from "../shared/index.js";
import { randomUUID } from "node:crypto";
import type { FindingStatusDB } from "./schema.js";
import type { RankedFindingOptions } from "./finding-priority.js";
import {
  resolveOsecDbPath,
  backupCorruptDatabase,
  withDatabaseMaintenance,
  type ResetDatabaseDeps,
  assertDatabaseEngineCompatibility,
  ensureDatabaseHealthy,
  explainDatabaseOpenError,
} from "./database-lifecycle.js";
import { applyConcurrencyPragmas, assertAgentChildMayWrite, checkDatabaseIntegrity, type DatabaseIntegrity } from "./database-concurrency-policy.js";
import { SCHEMA_TABLES_SQL, SCHEMA_INDEXES_SQL, migrateLegacySchema } from "./schema-migrations.js";
import type {
  OsecDbOpenOptions,
  PersistentCredentialQuery,
  PersistentCredentialRow,
  PersistentCredentialUpsert,
  TrustGraphEdgeInput,
  TrustGraphEdgeRow,
} from "./types.js";
import type { FindingReproduction } from "../shared/reproduction.js";
import type { ExecutedPoc } from "../shared/executed-poc.js";
import type { RootCause } from "../shared/types.js";
import type { FindingLiveVerification } from "./live-verification.js";
import type { FindingModelVerification, PersistedFindingReviewFields, WorkflowStatus } from "./finding-helpers.js";
import type { TriageDetails } from "./repositories/finding-repository.js";
import { createRepositories, type Repositories } from "./repositories/index.js";
import type { PulledEntry, RecordEntry, RecordKey, RecordKind } from "./findings-record.js";
import type { ScanRepository } from "./repositories/scan-repository.js";
import type { FindingHistoryInput, FindingHistoryRow, FindingsRemovalResult, IngestedFindingRef, IngestFindingsInput, IngestFindingsResult, OrgFindingRow } from "./repositories/findings-server-repository.js";

export type { FindingHistoryAction, FindingHistoryInput, FindingHistoryRow, FindingsRemovalResult, IngestedFindingRef, IngestFindingsInput, IngestFindingsResult, OrgFindingRow } from "./repositories/findings-server-repository.js";

export { resolveOsecDbPath, resetOsecDatabase } from "./database-lifecycle.js";
export type {
  PersistentCredentialRow,
  PersistentCredentialUpsert,
  PersistentCredentialQuery,
  TrustGraphEdgeRow,
  TrustGraphEdgeInput,
  OsecDbOpenOptions,
} from "./types.js";
export {
  parseFindingVerificationResult,
  parseFindingReviewAnnotation,
  parseFindingSourceVerification,
  restoreFindingReviewFields,
  type FindingReviewAnnotation,
  type PersistedFindingReviewFields,
} from "./finding-helpers.js";

/**
 * Back up a damaged database with all its sidecars and create a fresh one.
 * Refuses, before moving anything, when any live process has the database open
 * or another repair is running. Backup failures abort without deleting data.
 */
export function repairOsecDatabase(
  dbPath?: string,
  deps: ResetDatabaseDeps = {},
): { path: string; backupPath?: string } {
  const path = resolveOsecDbPath(dbPath);
  const backupPath = withDatabaseMaintenance(path, "repair", deps, () => backupCorruptDatabase(path, deps)) ?? undefined;

  // Opened after the claim is released: opening registers a session like any other writer.
  const db = new osecDB(path);
  db.close();

  return { path, backupPath };
}

export class osecDB {
  /** Resolved storage identity for scoped stores sharing this database. */
  readonly databasePath: string;
  private sqlite!: ShimmedDatabase;
  private db!: ReturnType<typeof createDrizzleFromShim<typeof schema>>;

  private repos!: Repositories;

  constructor(dbPath?: string, options: OsecDbOpenOptions = {}) {
    const path = resolveOsecDbPath(dbPath);
    this.databasePath = path;
    if (options.readOnly) {
      if (path !== ":memory:" && !existsSync(path)) {
        throw new Error(`Database does not exist: ${path}`);
      }
      this.initializeReadOnlyDatabase(path);
      return;
    }
    ensureDatabaseDirectory(path);
    if (path !== ":memory:") assertAgentChildMayWrite(path);
    this.openDatabase(path);
  }


  private openDatabase(path: string): void {
    // WAL-mode files are converted (or explained) by createShimmedDatabase; see wal-conversion.ts.
    try {
      this.initializeDatabase(path);
    } catch (error) {
      try { this.sqlite?.close(); } catch { /* Preserve the original error. */ }
      // Ordinary open must never remove locks, rewrite storage, or recreate a
      // corrupt database. Explicit operator repair/reset remain separate APIs.
      throw explainDatabaseOpenError(path, error);
    }
  }

  private initializeDatabase(path: string): void {
    this.sqlite = createShimmedDatabase(path);
    this.sqlite.pragma("foreign_keys = ON");
    // Several 0 processes (scan, chat, automation runs, the CLI the agent runs) share one database:
    // wait for another writer and keep the rollback journal both builds can open. See database-concurrency-policy.ts.
    applyConcurrencyPragmas(this.sqlite);
    ensureDatabaseHealthy(this.sqlite);
    this.db = createDrizzleFromShim(this.sqlite, { schema });
    this.repos = createRepositories(this.sqlite, this.db, this);

    // Keep schema upgrades atomic and avoid a durable commit per table/index.
    this.sqlite.transaction(() => {
      this.sqlite.exec(SCHEMA_TABLES_SQL);
      migrateLegacySchema(this.sqlite);
      this.sqlite.exec(SCHEMA_INDEXES_SQL);
    })();
  }

  private initializeReadOnlyDatabase(path: string): void {
    assertDatabaseEngineCompatibility(path);
    this.sqlite = createShimmedDatabase(path, { readOnly: true });
    this.sqlite.pragma("foreign_keys = ON");
    applyConcurrencyPragmas(this.sqlite, { readOnly: true });
    this.db = createDrizzleFromShim(this.sqlite, { schema });
    this.repos = createRepositories(this.sqlite, this.db, this);
  }

  /** Cheap PRAGMA quick_check; never throws. Scans record the result in their report at the end of a run. */
  checkIntegrity(): DatabaseIntegrity {
    return checkDatabaseIntegrity(this.sqlite);
  }

  ensureCaseWorkPlan(scanId: string): string | null {
    return this.repos.caseGraph.ensureCaseWorkPlan(scanId);
  }

  transitionCaseWorkItem(
    scanId: string,
    kind: WorkItemRecord["kind"],
    status: WorkItemRecord["status"],
    opts?: { summary?: string | null; owner?: string | null },
  ): void {
    return this.repos.caseGraph.transitionCaseWorkItem(scanId, kind, status, opts);
  }

  createScan(config: ScanConfig, id: string = randomUUID()): string {
    return this.repos.scans.createScan(config, id);
  }

  /** Persist an external report snapshot without granting its execution claims local authority. */
  importCiReport(input: Parameters<ScanRepository["importCiReport"]>[0]): { scanId: string; alreadyImported: boolean } {
    return this.repos.scans.importCiReport(input);
  }

  deleteScan(scanId: string): boolean {
    return this.repos.scans.deleteScan(scanId);
  }

  completeScan(scanId: string, summary: Record<string, unknown>): void {
    return this.repos.scans.completeScan(scanId, summary);
  }

  reopenScan(scanId: string): void {
    return this.repos.scans.reopenScan(scanId);
  }

  failScan(scanId: string, error: string): void {
    return this.repos.scans.failScan(scanId, error);
  }

  getScan(scanId: string) {
    return this.repos.scans.getScan(scanId);
  }

  listScans(limit = 20) {
    return this.repos.scans.listScans(limit);
  }

  listScansByTarget(target: string, opts?: { limit?: number }) {
    return this.repos.scans.listScansByTarget(target, opts);
  }

  upsertTarget(info: TargetInfo): string {
    return this.repos.targets.upsertTarget(info);
  }

  getTarget(url: string) {
    return this.repos.targets.getTarget(url);
  }

  saveFinding(scanId: string, finding: Finding): void {
    return this.repos.findings.saveFinding(scanId, finding);
  }

  getFinding(findingId: string) {
    return this.repos.findings.getFinding(findingId);
  }

  /**
   * Read path for the persisted `verification_result`, `reviewAnnotation`,
   * and `sourceVerification` fields. The first two retain their existing
   * source-fix gate semantics; a source-only check is never replay evidence.
   * Each key is omitted when absent, including for pre-migration rows.
   */
  getFindingReviewFields(findingId: string): PersistedFindingReviewFields {
    return this.repos.findings.getFindingReviewFields(findingId);
  }

  getFindingModelVerification(findingId: string): FindingModelVerification | undefined {
    return this.repos.findings.getFindingModelVerification(findingId);
  }

  setFindingBusinessContext(findingId: string, context: import("../shared/business-context.js").FindingBusinessContext | undefined): void {
    return this.repos.findings.setFindingBusinessContext(findingId, context);
  }

  setFindingScope(findingId: string, label: { scope: "in-scope" | "out-of-scope"; reason: string; source: string }): void {
    return this.repos.findings.setFindingScope(findingId, label);
  }

  getFindingReproduction(findingId: string): FindingReproduction | undefined {
    return this.repos.findings.getFindingReproduction(findingId);
  }

  setFindingReproduction(findingId: string, patch: FindingReproduction): void {
    return this.repos.findings.setFindingReproduction(findingId, patch);
  }

  getFindingExecutedPoc(findingId: string): ExecutedPoc | undefined {
    return this.repos.findings.getFindingExecutedPoc(findingId);
  }

  setFindingExecutedPoc(findingId: string, record: ExecutedPoc): void {
    return this.repos.findings.setFindingExecutedPoc(findingId, record);
  }

  getFindingRootCause(findingId: string): RootCause | undefined {
    return this.repos.findings.getFindingRootCause(findingId);
  }

  setFindingRootCause(findingId: string, rootCause: RootCause): void {
    return this.repos.findings.setFindingRootCause(findingId, rootCause);
  }

  listVariantLinks() {
    return this.repos.findings.listVariantLinks();
  }

  listVariantsOf(findingId: string) {
    return this.repos.findings.listVariantsOf(findingId);
  }

  getFindingLiveVerification(findingId: string): FindingLiveVerification | undefined {
    return this.repos.findings.getFindingLiveVerification(findingId);
  }

  setFindingLiveVerification(findingId: string, patch: FindingLiveVerification): void {
    return this.repos.findings.setFindingLiveVerification(findingId, patch);
  }

  setFindingModelVerification(findingId: string, verification: FindingModelVerification): void {
    return this.repos.findings.setFindingModelVerification(findingId, verification);
  }

  getFindings(scanId: string) {
    return this.repos.findings.getFindings(scanId);
  }

  getScanFindings(scanId: string) {
    return this.repos.findings.getScanFindings(scanId);
  }

  getLatestFindingForScan(scanId: string) {
    return this.repos.findings.getLatestFindingForScan(scanId);
  }

  /** Stable bounded keyset projection for read-only external findings APIs. */
  listFindingsApiPage(options: { limit: number; scanId?: string; severity?: string; status?: string; includeSuppressed?: boolean; repo?: string; source?: string; before?: { timestamp: number; id: string } }) {
    return this.repos.findings.listFindingsApiPage(options);
  }

  listFindings(opts?: {
    scanId?: string;
    severity?: string;
    category?: string;
    status?: string;
    triageStatus?: string;
    limit?: number;
  }) {
    return this.repos.findings.listFindings(opts);
  }

  /** Globally rank current family assessments before the body/row limit. Historical review counts remain intact. */
  listFindingFamiliesBySeverity(opts?: RankedFindingOptions) {
    return this.repos.findings.listFindingFamiliesBySeverity(opts);
  }

  /** Bounded row-level native --all list; historical rows are independently ranked. */
  listFindingsBySeverity(opts?: RankedFindingOptions) {
    return this.repos.findings.listFindingsBySeverity(opts);
  }

  /** Uncapped paged metadata for exact cross-database latest-family merging; no evidence bodies. */
  iterateLatestFindingMetadata(opts?: Omit<RankedFindingOptions, "limit">) {
    return this.repos.findings.iterateLatestFindingMetadata(opts);
  }

  getFindingFamilyMetadata(key: string, opts?: { scanId?: string }) {
    return this.repos.findings.getFindingFamilyMetadata(key, opts);
  }

  /** Alias for listFindings — backward compat with core agent tools */
  queryFindings(opts?: {
    scanId?: string;
    severity?: string;
    category?: string;
    status?: string;
    triageStatus?: string;
    limit?: number;
  }) {
    return this.repos.findings.queryFindings(opts);
  }

  updateFindingStatus(findingId: string, status: string): void {
    return this.repos.findings.updateFindingStatus(findingId, status);
  }

  /** Operator business context is metadata; never changes verification or execution authority. */
  updateFindingImpactAssessment(findingId: string, assessment: ImpactAssessment | null): boolean {
    return this.repos.findings.updateFindingImpactAssessment(findingId, assessment);
  }

  saveFindingPocExecution(findingId: string, execution: unknown): void {
    return this.repos.findings.saveFindingPocExecution(findingId, execution);
  }

  updateFindingTriageByFingerprint(
    fingerprint: string,
    triageStatus: FindingTriageStatus,
    triageNote?: string,
    details?: TriageDetails,
  ): void {
    return this.repos.findings.updateFindingTriageByFingerprint(fingerprint, triageStatus, triageNote, details);
  }

  updateFindingWorkflowByFingerprint(
    fingerprint: string,
    workflowStatus: WorkflowStatus,
    workflowAssignee?: string | null,
  ): void {
    return this.repos.findings.updateFindingWorkflowByFingerprint(fingerprint, workflowStatus, workflowAssignee);
  }

  setRejectionNote(findingId: string, note: string): void {
    return this.repos.findings.setRejectionNote(findingId, note);
  }

  updateFindingTriage(findingId: string, triageStatus: FindingTriageStatus, triageNote?: string, details?: TriageDetails): void {
    return this.repos.findings.updateFindingTriage(findingId, triageStatus, triageNote, details);
  }

  getLatestFindingByFingerprint(fingerprint: string) {
    return this.repos.findings.getLatestFindingByFingerprint(fingerprint);
  }

  getRelatedFindings(fingerprint: string) {
    return this.repos.findings.getRelatedFindings(fingerprint);
  }

  transitionFindingStatus(findingId: string, newStatus: FindingStatusDB): void {
    return this.repos.findings.transitionFindingStatus(findingId, newStatus);
  }

  scoreFinding(findingId: string, score: number): void {
    return this.repos.findings.scoreFinding(findingId, score);
  }

  saveAttackResult(scanId: string, result: AttackResult): void {
    return this.repos.verification.saveAttackResult(scanId, result);
  }

  getAttackResults(scanId: string) {
    return this.repos.verification.getAttackResults(scanId);
  }

  addVerdict(verdict: AgentVerdict): void {
    return this.repos.verification.addVerdict(verdict);
  }

  getVerdicts(findingId: string) {
    return this.repos.verification.getVerdicts(findingId);
  }

  listVerdicts(findingIds?: string[]) {
    return this.repos.verification.listVerdicts(findingIds);
  }

  /** Compute consensus: all agree TRUE_POSITIVE → verified, all FALSE_POSITIVE → false-positive */
  computeConsensus(findingId: string): "verified" | "false-positive" | "disputed" | "pending" {
    return this.repos.verification.computeConsensus(findingId);
  }

  logEvent(event: Omit<PipelineEvent, "id">, options: { syncGraph?: boolean } = {}): string {
    return this.repos.pipeline.logEvent(event, options);
  }

  getEvents(scanId: string, opts?: { stage?: string; eventType?: string }) {
    return this.repos.pipeline.getEvents(scanId, opts);
  }

  /** Bounded retained receipts for explicit verification lifecycle recovery. */
  getRecentScanEvents(scanId: string, eventType: string, limit = 100, tools?: string[]) {
    return this.repos.pipeline.getRecentScanEvents(scanId, eventType, limit, tools);
  }

  listRecentEvents(limit = 50) {
    return this.repos.pipeline.listRecentEvents(limit);
  }

  /**
   * Read persisted events strictly after a durable `(timestamp, id)` cursor.
   * The UUID tie-breaker makes same-millisecond multi-process writes stable.
   */
  listEventsAfter(
    cursor: { timestamp: number; id: string } | undefined,
    limit = 250,
  ) {
    return this.repos.pipeline.listEventsAfter(cursor, limit);
  }

  saveSession(session: {
    id: string;
    scanId: string;
    agentRole: string;
    turnCount: number;
    messages: unknown[];
    toolContext: Record<string, unknown>;
    status: string;
  }): void {
    return this.repos.pipeline.saveSession(session);
  }

  getSession(scanId: string, agentRole: string) {
    return this.repos.pipeline.getSession(scanId, agentRole);
  }

  getSessionById(sessionId: string) {
    return this.repos.pipeline.getSessionById(sessionId);
  }

  listSessions(opts?: { scanIds?: string[]; status?: string }) {
    return this.repos.pipeline.listSessions(opts);
  }

  upsertCase(record: Omit<CaseRecord, "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string }): void {
    return this.repos.caseWork.upsertCase(record);
  }

  getCase(caseId: string) {
    return this.repos.caseWork.getCase(caseId);
  }

  listCases(limit = 100) {
    return this.repos.caseWork.listCases(limit);
  }

  upsertWorkItem(record: Omit<WorkItemRecord, "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string }): void {
    return this.repos.caseWork.upsertWorkItem(record);
  }

  listWorkItems(opts?: { caseId?: string; findingFingerprint?: string; status?: string; limit?: number }) {
    return this.repos.caseWork.listWorkItems(opts);
  }

  claimWorkItem(
    workItemId: string,
    workerId: string,
    opts?: {
      expectedStatus?: WorkItemRecord["status"];
      owner?: string | null;
      summary?: string | null;
    },
  ): boolean {
    return this.repos.caseWork.claimWorkItem(workItemId, workerId, opts);
  }

  upsertArtifact(record: Omit<ArtifactRecord, "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string }): void {
    return this.repos.caseWork.upsertArtifact(record);
  }

  listArtifacts(opts?: { caseId?: string; findingFingerprint?: string; workItemId?: string; limit?: number }) {
    return this.repos.caseWork.listArtifacts(opts);
  }

  upsertWorker(record: Omit<WorkerRecord, "startedAt" | "updatedAt" | "heartbeatAt"> & {
    startedAt?: string;
    updatedAt?: string;
    heartbeatAt?: string;
  }): void {
    return this.repos.workers.upsertWorker(record);
  }

  listWorkers(limit = 50) {
    return this.repos.workers.listWorkers(limit);
  }

  stopWorkersByLabel(label: string, exceptId?: string): number {
    return this.repos.workers.stopWorkersByLabel(label, exceptId);
  }

  deleteWorkersByStatus(statuses: string | string[]): number {
    return this.repos.workers.deleteWorkersByStatus(statuses);
  }

  /**
   * Upsert a discovered foothold keyed by (credentialKind, valueHash). First
   * write records the discovery attribution (target/finding/scan/turn);
   * subsequent sightings bump `timesSeen` and refresh `lastScanId`/`lastSeenAt`
   * without overwriting the original discovery columns. Returns the stored row.
   *
   * Plaintext is never accepted here — the caller passes a precomputed
   * `valueHash` and a redacted `valuePreview`.
   */
  upsertPersistentCredential(input: PersistentCredentialUpsert): PersistentCredentialRow {
    return this.repos.trust.upsertPersistentCredential(input);
  }

  // ── Shared findings server (ingest, triage history, org rollup) ──

  ingestFindings(input: IngestFindingsInput): IngestFindingsResult {
    return this.repos.findingsServer.ingestFindings(input);
  }

  appendFindingHistory(input: FindingHistoryInput): string {
    return this.repos.findingsServer.appendFindingHistory(input);
  }

  listFindingHistory(fingerprint: string, limit?: number): FindingHistoryRow[] {
    return this.repos.findingsServer.listFindingHistory(fingerprint, limit);
  }

  repoOfFingerprint(fingerprint: string): { repo: string; source: string | null } | null {
    return this.repos.findingsServer.repoOfFingerprint(fingerprint);
  }

  listRecentFindingsUploads(repo?: string) {
    return this.repos.findingsServer.listRecentFindingsUploads(repo);
  }

  listOrgFindings(options?: { repo?: string; limit?: number }): OrgFindingRow[] {
    return this.repos.findingsServer.listOrgFindings(options);
  }

  ingestedFinding(id: string): IngestedFindingRef | null {
    return this.repos.findingsServer.ingestedFinding(id);
  }

  deleteIngestedFinding(id: string): (FindingsRemovalResult & IngestedFindingRef) | null {
    return this.repos.findingsServer.deleteIngestedFinding(id);
  }

  deleteIngestedRepo(repo: string): FindingsRemovalResult {
    return this.repos.findingsServer.deleteIngestedRepo(repo);
  }

  pruneIngestedFindings(cutoffMs: number): FindingsRemovalResult {
    return this.repos.findingsServer.pruneIngestedFindings(cutoffMs);
  }

  getPersistentCredential(credentialKind: string, valueHash: string): PersistentCredentialRow | undefined {
    return this.repos.trust.getPersistentCredential(credentialKind, valueHash);
  }

  listPersistentCredentials(query: PersistentCredentialQuery = {}): PersistentCredentialRow[] {
    return this.repos.trust.listPersistentCredentials(query);
  }

  /**
   * Upsert a directed trust edge keyed by
   * (srcKind, srcId, dstKind, dstId, relation). Re-observing an edge refreshes
   * `updatedAt` (and `confidence`/`note`/attribution when provided) rather than
   * inserting a duplicate. Returns the stored row.
   */
  upsertTrustGraphEdge(input: TrustGraphEdgeInput): TrustGraphEdgeRow {
    return this.repos.trust.upsertTrustGraphEdge(input);
  }

  listTrustGraphEdges(query: { srcKind?: string; srcId?: string; relation?: string; limit?: number } = {}): TrustGraphEdgeRow[] {
    return this.repos.trust.listTrustGraphEdges(query);
  }

  /** Get summary stats across all findings */
  getStats() {
    return this.repos.findings.getStats();
  }

  // ── Shared findings record (server replicas with a shared database only) ──

  installRecordOutbox(): void { this.repos.record.installRecordOutbox(); }
  readRecordOutbox(limit?: number): { maxSeq: number; entries: RecordEntry[]; deletes: RecordKey[] } { return this.repos.record.readRecordOutbox(limit); }
  recordOrigin(): string { return this.repos.record.recordOrigin(); }
  readRecordRows(kind: RecordKind, ids: readonly string[]): RecordEntry[] { return this.repos.record.readRecordRows(kind, ids); }
  seedRecordRows(entries: readonly RecordEntry[]): void { this.repos.record.seedRecordRows(entries); }
  listPublishedSources(): Map<string, string> { return this.repos.record.listPublishedSources(); }
  setPublishedSource(path: string, origin: string | null): void { this.repos.record.setPublishedSource(path, origin); }
  clearRecordOutbox(maxSeq: number): void { this.repos.record.clearRecordOutbox(maxSeq); }
  readRecordPage(afterRowid: number, limit?: number): { entries: RecordEntry[]; lastRowid: number; done: boolean } { return this.repos.record.readRecordPage(afterRowid, limit); }
  installRecordCopyGuard(): void { this.repos.record.installRecordCopyGuard(); }
  recordCopyCursor(): string { return this.repos.record.recordCopyCursor(); }
  applyRecordEntries(entries: readonly PulledEntry[], cursor: string): number { return this.repos.record.applyRecordEntries(entries, cursor); }

  close(): void {
    this.sqlite.close();
  }

  transaction<T>(fn: () => T): T {
    return this.sqlite.transaction(fn)();
  }
}
