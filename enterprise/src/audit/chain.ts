// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// The paid audit work: building an export with its chain proof (`audit-chain`) and pruning old events into a
// verified archive (`retention`). The chain format, the file format, the database reads and the offline verifier stay
// free in the open engine. The CLI hands those free helpers in through AuditChainSource, so this folder needs no
// dependency on the engine and the engine needs none on this folder. Each entry point checks the license itself,
// from the process license, before it reads, writes or deletes anything. No parameter carries a license decision.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { auditProofRefusal, auditPruneRefusal } from "./index.js";

/** A problem with what the operator asked for (exit code 2 in the CLI), including a license refusal. */
export class AuditRequestError extends Error {}

/**
 * The free helpers the paid logic builds on (storage reads, the file format, the verifier, the row removal). They are
 * open engine code that the CLI passes in. They carry no license decision: that is made inside this file only.
 */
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

export interface ProofExport { text: string; rows: number; headHash: string | null }

/** The text of an audit export with proof: rows with their hashes and a trailer, one unbroken run. */
export function buildAuditProofExport<Row extends { id: number }, Target>(source: AuditChainSource<Row, Target>, target: Target, request: ProofExportRequest): ProofExport {
  const refusal = auditProofRefusal();
  if (refusal) throw new AuditRequestError(refusal);
  if (request.format !== "ndjson") throw new AuditRequestError("--with-proof writes NDJSON only. Leave out --format.");
  if (request.follow || request.hasTypeFilter) throw new AuditRequestError("--with-proof cannot be combined with --follow or --type: the proof needs an unbroken run of events.");
  const { since, until, limit } = request.range;
  const rows = source.queryRows({ ...(since ? { since } : {}), ...(until ? { until } : {}), ...(limit ? { limit } : {}) }, target);
  for (let i = 1; i < rows.length; i++) if (rows[i]!.id !== rows[i - 1]!.id + 1) throw new AuditRequestError("The events in that time range are not one unbroken run, so no proof can be made. Use a wider range.");
  const text = source.formatFile(rows, request.createdAt);
  const trailer = JSON.parse(text.trimEnd().split("\n").at(-1)!) as { rows: number; headHash: string | null };
  return { text, rows: trailer.rows, headHash: trailer.headHash };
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

/** Export-then-prune. Writes the old events to a new archive file, reads it back, and only then removes them. */
export function pruneAuditWithArchive<Row extends { id: number }, Target>(source: AuditChainSource<Row, Target>, target: Target, request: PruneRequest): PruneOutcome {
  const refusal = auditPruneRefusal();
  if (refusal) throw new AuditRequestError(refusal);
  if (!request.olderThan) throw new AuditRequestError("--older-than <time> is required: a duration such as 365d, or a date.");
  if (!request.archive) throw new AuditRequestError("--archive <file> is required: old events are written there before they are removed.");
  const archive = request.archive;
  let cutoff: string;
  try { cutoff = request.parseTime(request.olderThan, request.now()); } catch (error) { throw new AuditRequestError(error instanceof Error ? error.message : "Invalid time."); }
  const plan = source.planPrune(cutoff, target);
  if (!plan.length) return { kind: "nothing", cutoff };
  const span = `${plan.length} event${plan.length === 1 ? "" : "s"} (ids ${plan[0]!.id} to ${plan.at(-1)!.id}) older than ${cutoff}`;
  if (!request.yes) return { kind: "plan", span, archive };
  if (existsSync(archive)) throw new AuditRequestError(`'${archive}' already exists. Choose a new file name: an archive is never overwritten.`);
  const created = request.now().toISOString();
  const result = source.pruneLog(cutoff, rows => {
    const text = source.formatFile(rows, created);
    const fd = openSync(archive, "wx", 0o600);
    try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    // Read it back before anything is removed: a bad archive must not cost the events.
    const check = source.checkFile(readFileSync(archive, "utf8"));
    if (!check.ok) throw new Error(`The archive did not verify (${check.firstBreak?.reason ?? "unknown"}). Nothing was removed.`);
  }, target);
  return { kind: "done", archive, ...result };
}
