// The audit log behind one small async interface. SQLite (audit-log.ts) is the default and the only backend in
// the open product. A shared database for several replicas is an enterprise feature (`ha`) that implements this
// same interface with one writer at a time; see docs/design/ha-server.md. The hash chain format stays in
// audit-chain.ts, so every backend writes rows that the one verifier accepts.
import {
  AUDIT_MAX_ROWS, auditCheckpointHashAt, auditHashAtId, closeAuditLog, latestAuditId, listAudit, oldestAuditId, planAuditPrune, pruneAuditLog,
  queryAuditChainEvents, queryAuditChainRows, queryAuditEvents, recordAudit, redactAuditDetail, scrubAuditText, verifyAuditLog,
  type AuditEvent, type AuditInput, type AuditPage, type AuditPruneResult, type AuditQuery, type AuditRangeQuery, type AuditTarget,
} from "./audit-log.js";
import { AUDIT_GENESIS_HASH, auditCheckpointHash, auditRowHash, checkAuditChain, type AuditChainReport, type AuditChainRow } from "./audit-chain.js";

export type AuditChainEvent = AuditEvent & { prevHash: string | null; hash: string | null };
export interface AuditChainRange { since?: string; until?: string; limit?: number }

/**
 * Same behaviour as the functions in audit-log.ts, one method each. `append`, `list`, `latestId`, `oldestId`,
 * `hashAtId` and `checkpointHashAt` never throw: auditing must not break the action it records, and a reader
 * that cannot reach the log sees it as empty. The rest throw when the log cannot be read, so an export or a
 * verification never reports success on a log it did not read.
 */
export interface AuditLogStore {
  /** Add one event to the chain. Redacts and truncates like `recordAudit`. A failed write is swallowed. */
  append(input: AuditInput): Promise<void>;
  /** Newest first. `before` is an exclusive id cursor. */
  list(query?: AuditQuery): Promise<AuditPage>;
  /** Oldest first, with `afterId` and `limit` as in `queryAuditEvents`. */
  queryEvents(query?: AuditRangeQuery): Promise<AuditEvent[]>;
  /** The newest event id, or 0 when the log is empty or unreadable. */
  latestId(): Promise<number>;
  /** The oldest event id still in the log, or 0 when it is empty or unreadable. */
  oldestId(): Promise<number>;
  /** Check the hash chain. Read-only. */
  verify(): Promise<AuditChainReport>;
  /** Rows with their hashes, oldest first, for an export with proof. */
  queryChainRows(query?: AuditChainRange): Promise<AuditChainRow[]>;
  /** Events after `afterId`, oldest first, with their chain hashes. For the SIEM push. */
  queryChainEvents(query: { afterId: number; limit: number }): Promise<AuditChainEvent[]>;
  /** The oldest run of rows older than `before` (ISO time). The newest row is always kept. */
  planPrune(before: string): Promise<AuditChainRow[]>;
  /** Remove that run and record a rotation checkpoint. `archive` runs first; when it throws nothing is removed. */
  prune(before: string, archive: (rows: AuditChainRow[]) => void | Promise<void>): Promise<AuditPruneResult>;
  /** The chain hash of row `id`, or of the rotated-out row a checkpoint covers; null when neither is known. */
  hashAtId(id: number): Promise<string | null>;
  /** The hash of the last row a rotation removed, by row id; null when no checkpoint covers it. */
  checkpointHashAt(throughId: number): Promise<string | null>;
  close(): Promise<void>;
}

/**
 * The chain and redaction helpers a backend outside this package needs. The enterprise package has no dependency
 * on the engine, so the CLI hands these in (like AuditChainSource in enterprise/src/audit/chain.ts) and every
 * backend hashes, redacts and verifies with the one implementation.
 */
export interface AuditChainKit {
  genesisHash: string;
  maxRows: number;
  rowHash: typeof auditRowHash;
  checkpointHash: typeof auditCheckpointHash;
  check: typeof checkAuditChain;
  redactDetail: typeof redactAuditDetail;
  scrubText: typeof scrubAuditText;
}

export const AUDIT_CHAIN_KIT: AuditChainKit = {
  genesisHash: AUDIT_GENESIS_HASH,
  maxRows: AUDIT_MAX_ROWS,
  rowHash: auditRowHash,
  checkpointHash: auditCheckpointHash,
  check: checkAuditChain,
  redactDetail: redactAuditDetail,
  scrubText: scrubAuditText,
};

/** The SQLite backend: a thin async wrapper over audit-log.ts. The schema and chain logic stay there. */
export class SqliteAuditLogStore implements AuditLogStore {
  readonly #target: AuditTarget;
  constructor(target: AuditTarget = {}) { this.#target = target; }

  async append(input: AuditInput): Promise<void> { recordAudit(input, this.#target); }
  async list(query: AuditQuery = {}): Promise<AuditPage> { return listAudit(query, this.#target); }
  async queryEvents(query: AuditRangeQuery = {}): Promise<AuditEvent[]> { return queryAuditEvents(query, this.#target); }
  async latestId(): Promise<number> { return latestAuditId(this.#target); }
  async oldestId(): Promise<number> { return oldestAuditId(this.#target); }
  async verify(): Promise<AuditChainReport> { return verifyAuditLog(this.#target); }
  async queryChainRows(query: AuditChainRange = {}): Promise<AuditChainRow[]> { return queryAuditChainRows(query, this.#target); }
  async queryChainEvents(query: { afterId: number; limit: number }): Promise<AuditChainEvent[]> { return queryAuditChainEvents(query, this.#target); }
  async planPrune(before: string): Promise<AuditChainRow[]> { return planAuditPrune(before, this.#target); }
  async hashAtId(id: number): Promise<string | null> { return auditHashAtId(id, this.#target); }
  async checkpointHashAt(throughId: number): Promise<string | null> { return auditCheckpointHashAt(throughId, this.#target); }
  async close(): Promise<void> { closeAuditLog(this.#target.dbPath); }

  async prune(before: string, archive: (rows: AuditChainRow[]) => void | Promise<void>): Promise<AuditPruneResult> {
    // SQLite removes rows inside one synchronous transaction, so an async archive runs first on the planned rows.
    // The transaction then checks that it removes no more than was archived (an append can make more rows old enough).
    const planned = planAuditPrune(before, this.#target);
    if (!planned.length) return { pruned: 0, throughId: null, throughHash: null };
    await archive(planned);
    const archived = new Set(planned.map(row => row.id));
    return pruneAuditLog(before, rows => {
      if (rows.some(row => !archived.has(row.id))) throw new Error("The audit log changed during the prune. Nothing was removed; run it again.");
    }, this.#target);
  }
}
