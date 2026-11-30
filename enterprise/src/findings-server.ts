// Licensed under MIT OR Apache-2.0 (see LICENSING.md). Open stub: the enterprise edition replaces this file with the real implementation.
import { editionRequired } from "./edition.js";

export const INGEST_LIMITS = {
  /** Largest request body, in bytes. Same limit as `findings import`. */
  maxBytes: 20 * 1024 * 1024,
  /** Most findings one upload may carry. */
  maxFindings: 5000,
} as const;
/** The key scope that allows sending findings to the server. */
export const WRITE_FINDINGS_SCOPE = "write:findings";
/** Shortest suppression reason the server accepts. */
export const MIN_SUPPRESSION_REASON = 8;
export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export const STATUSES = ["new", "accepted", "suppressed"] as const;

export class IngestError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "IngestError";
    this.statusCode = statusCode;
  }
}
export interface IngestLabels {
  repo: string;
  source: string;
  ref?: string;
  commit?: string;
}
export type IngestFormat = "sarif" | "findings-json";
export interface ParsedIngestBody {
  format: IngestFormat;
  document: Record<string, unknown>;
  /** Number of results or findings the document carries. */
  count: number;
}
export type HistoryAction = "open" | "reopen" | "accept" | "suppress" | "fixed" | "seen";
export interface OrgRow {
  fingerprint: string;
  title: string;
  severity: string;
  triageStatus: string;
  triageNote: string | null;
  triageExpiresAt: string | null;
  repo: string;
  lastSeen: number;
}
export interface OrgSummary {
  total: number;
  open: number;
  bySeverity: Record<string, number>;
  byStatus: Record<string, number>;
  byRepo: Array<{ repo: string; total: number; open: number; bySeverity: Record<string, number> }>;
  /** Suppressed findings with their reason, newest first. */
  suppressions: Array<{ fingerprint: string; title: string; repo: string; severity: string; reason: string | null; expiresAt: string | null }>;
}

export function parseIngestLabels(_params: { get(name: string): string | null }, _defaultSource: string): IngestLabels {
  return editionRequired("The shared findings server");
}
export function parseIngestBody(_text: string): ParsedIngestBody {
  return editionRequired("The shared findings server");
}
export function ingestFingerprint(_repo: string, _key: string): string {
  return editionRequired("The shared findings server");
}
export function ingestDigest(_repo: string, _source: string, _body: string): string {
  return editionRequired("The shared findings server");
}
export function suppressionReasonError(_triageStatus: string, _note: unknown): string | null {
  return editionRequired("The shared findings server");
}
export function triageHistoryAction(_newState: string): HistoryAction {
  return editionRequired("The shared findings server");
}
export function summarizeOrg(_rows: readonly OrgRow[]): OrgSummary {
  return editionRequired("The shared findings server");
}
