// Licensed under MIT OR Apache-2.0 (see LICENSING.md). Open stub: the enterprise edition replaces this file with the real implementation.
import { editionRequired } from "../edition.js";

export class AuditRequestError extends Error {}

/** The free helpers the paid logic builds on. They carry no license decision. */
export interface AuditChainSource<Row extends { id: number }, Target> {
  queryRows(query: { since?: string; until?: string; limit?: number }, target: Target): Row[];
  formatFile(rows: readonly Row[], createdAt: string): string;
  checkFile(text: string): { ok: boolean; firstBreak: { reason: string } | null };
  planPrune(before: string, target: Target): Row[];
  pruneLog(before: string, archive: (rows: Row[]) => void, target: Target): { pruned: number; throughId: number | null; throughHash: string | null };
}
export interface ProofExportRequest {
  format: string;
  follow: boolean;
  hasTypeFilter: boolean;
  range: { since?: string; until?: string; limit?: number };
  createdAt: string;
}
export interface ProofExport {
  text: string;
  rows: number;
  headHash: string | null;
}
export function buildAuditProofExport<Row extends { id: number }, Target>(_source: AuditChainSource<Row, Target>, _target: Target, _request: ProofExportRequest): ProofExport {
  return editionRequired("Audit export with chain proof");
}
export interface PruneRequest {
  olderThan?: string;
  archive?: string;
  yes?: boolean;
  /** Turns a duration or date into an ISO cutoff; throws a plain Error for a bad value. */
  parseTime(value: string, now: Date): string;
  now(): Date;
}
export type PruneOutcome =
  | { kind: "nothing"; cutoff: string }
  | { kind: "plan"; span: string; archive: string }
  | { kind: "done"; archive: string; pruned: number; throughId: number | null; throughHash: string | null };
export function pruneAuditWithArchive<Row extends { id: number }, Target>(_source: AuditChainSource<Row, Target>, _target: Target, _request: PruneRequest): PruneOutcome {
  return editionRequired("Audit retention");
}
