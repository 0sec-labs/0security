/**
 * Findings of a `scan --join` worker on another machine, carried to the coordinator and stored there.
 *
 * The worker's batch thread writes its findings to the worker's own database, which the coordinator never sees. So the
 * worker sends each finding as a record (title, severity, category, file and line, description, evidence) with the
 * batch result, within the coordinator's caps of 500 findings and 1 MB. The coordinator checks every record, then
 * stores them in its findings database under a thread of its own for the lease, so the scan report, `findings list`
 * and `findings export --scan` read them like the findings of a local batch. A flaw already stored by another thread of
 * the same scan (same fingerprint) is not stored twice.
 *
 * Only descriptive fields cross: an imported finding is `discovered` and `new`, with no verification result, replay
 * recipe or fix, as a CI report import is.
 */
import { createHash } from "node:crypto";
import type { AttackCategory, Finding, Severity } from "@0/engine/shared";
import { isAttackCategory } from "@0/engine/shared";
import { buildFindingFingerprint, osecDB, type LedgerScan } from "@0/engine/storage";

/** The coordinator's caps (MAX_RESULT_FINDINGS and MAX_RESULT_FINDINGS_BYTES in the ledger coordinator). */
export const MAX_REMOTE_FINDINGS = 500;
export const MAX_REMOTE_FINDINGS_BYTES = 1_000_000;

const LIMITS = { id: 200, templateId: 200, title: 300, description: 8_000, evidence: 20_000, path: 4_096 } as const;
const SEVERITY_SET: ReadonlySet<string> = new Set<Severity>(["critical", "high", "medium", "low", "info"]);

/** One finding as a worker sends it. */
export type RemoteFinding = {
  id: string;
  templateId: string;
  title: string;
  description: string;
  severity: Severity;
  category: AttackCategory;
  /** Path inside the scanned folder, with the 1-based line range the finding cites. */
  file?: string;
  line?: number;
  endLine?: number;
  evidence: { request: string; response: string; analysis?: string };
  confidence?: number;
};

export class RemoteFindingError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** A path from a worker must stay inside the scanned folder. */
const safePath = (value: string): boolean => value.length > 0 && value.length <= LIMITS.path
  && !value.startsWith("/") && !/^[A-Za-z]:/.test(value) && !value.split(/[\\/]/).includes("..") && !/[\u0000-\u001f]/.test(value);

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
const positiveLine = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * The worker side: the batch thread's findings as records for the coordinator. Long text is shortened, a false positive
 * is left out, a location outside the folder is dropped, and the list stops at the coordinator's count and size caps.
 */
export function encodeRemoteFindings(findings: readonly Finding[] | undefined, log?: (text: string) => void): RemoteFinding[] {
  const out: RemoteFinding[] = [];
  let bytes = 2;
  let dropped = 0;
  for (const finding of findings ?? []) {
    if (finding.status === "false-positive") continue;
    const location = finding.reviewAnnotation;
    const placed = location && safePath(location.path) && positiveLine(location.startLine);
    const record: RemoteFinding = {
      id: clip(finding.id, LIMITS.id),
      templateId: clip(finding.templateId || "source-review", LIMITS.templateId),
      title: clip(finding.title, LIMITS.title),
      description: clip(finding.description ?? "", LIMITS.description),
      severity: finding.severity,
      category: finding.category,
      ...(placed ? { file: location.path, line: location.startLine, ...(positiveLine(location.endLine) && location.endLine >= location.startLine ? { endLine: location.endLine } : {}) } : {}),
      evidence: {
        request: clip(finding.evidence?.request ?? "", LIMITS.evidence),
        response: clip(finding.evidence?.response ?? "", LIMITS.evidence),
        ...(finding.evidence?.analysis ? { analysis: clip(finding.evidence.analysis, LIMITS.evidence) } : {}),
      },
      ...(typeof finding.confidence === "number" && finding.confidence >= 0 && finding.confidence <= 1 ? { confidence: finding.confidence } : {}),
    };
    const size = Buffer.byteLength(JSON.stringify(record)) + 1;
    if (out.length >= MAX_REMOTE_FINDINGS || bytes + size > MAX_REMOTE_FINDINGS_BYTES) { dropped++; continue; }
    bytes += size;
    out.push(record);
  }
  if (dropped) log?.(`${dropped} finding${dropped === 1 ? "" : "s"} did not fit the coordinator's limit of ${MAX_REMOTE_FINDINGS} findings and ${MAX_REMOTE_FINDINGS_BYTES} bytes per batch and ${dropped === 1 ? "was" : "were"} not sent; they stay in this machine's database`);
  return out;
}

function text(item: Record<string, unknown>, key: string, max: number, index: number, required = true): string | undefined {
  const value = item[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || (required && key !== "description" && !value.trim()) || value.length > max) {
    throw new RemoteFindingError(`finding ${index + 1}: ${key} must be ${required && key !== "description" ? "non-empty " : ""}text of at most ${max} characters.`);
  }
  return value;
}

/** The coordinator side: read a worker's findings. Any record that is not a well-formed finding refuses the whole list. */
export function parseRemoteFindings(raw: unknown): RemoteFinding[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new RemoteFindingError("findings must be a list.");
  if (raw.length > MAX_REMOTE_FINDINGS) throw new RemoteFindingError(`findings is limited to ${MAX_REMOTE_FINDINGS} entries.`);
  return raw.map((item, index): RemoteFinding => {
    if (!isRecord(item)) throw new RemoteFindingError(`finding ${index + 1} is not an object.`);
    const severity = item.severity;
    if (typeof severity !== "string" || !SEVERITY_SET.has(severity)) throw new RemoteFindingError(`finding ${index + 1}: severity must be one of critical, high, medium, low or info.`);
    if (!isAttackCategory(item.category)) throw new RemoteFindingError(`finding ${index + 1}: category is not a known category.`);
    const file = item.file;
    if (file !== undefined && (typeof file !== "string" || !safePath(file))) throw new RemoteFindingError(`finding ${index + 1}: file must be a path inside the scanned folder.`);
    if (file !== undefined && !positiveLine(item.line)) throw new RemoteFindingError(`finding ${index + 1}: a file needs a line number from 1.`);
    if (file === undefined && (item.line !== undefined || item.endLine !== undefined)) throw new RemoteFindingError(`finding ${index + 1}: a line needs a file.`);
    if (item.endLine !== undefined && (!positiveLine(item.endLine) || item.endLine < (item.line as number))) throw new RemoteFindingError(`finding ${index + 1}: endLine must not be before line.`);
    const evidence = item.evidence;
    if (!isRecord(evidence)) throw new RemoteFindingError(`finding ${index + 1}: evidence is required.`);
    const request = evidence.request ?? "";
    const response = evidence.response ?? "";
    const analysis = evidence.analysis;
    if (typeof request !== "string" || typeof response !== "string" || (analysis !== undefined && typeof analysis !== "string")
      || request.length > LIMITS.evidence || response.length > LIMITS.evidence || (typeof analysis === "string" && analysis.length > LIMITS.evidence)) {
      throw new RemoteFindingError(`finding ${index + 1}: evidence must be text of at most ${LIMITS.evidence} characters per part.`);
    }
    const confidence = item.confidence;
    if (confidence !== undefined && (typeof confidence !== "number" || !(confidence >= 0 && confidence <= 1))) throw new RemoteFindingError(`finding ${index + 1}: confidence must be from 0 to 1.`);
    return {
      id: text(item, "id", LIMITS.id, index)!,
      templateId: text(item, "templateId", LIMITS.templateId, index)!,
      title: text(item, "title", LIMITS.title, index)!,
      description: text(item, "description", LIMITS.description, index)!,
      severity: severity as Severity,
      category: item.category,
      ...(file !== undefined ? { file, line: item.line as number, ...(item.endLine !== undefined ? { endLine: item.endLine as number } : {}) } : {}),
      evidence: { request, response, ...(typeof analysis === "string" ? { analysis } : {}) },
      ...(confidence !== undefined ? { confidence } : {}),
    };
  });
}

/** The coordinator's own thread id for the findings of one lease: the worker's thread lives in another database. */
export function remoteThreadId(leaseId: string): string {
  return `join-${createHash("sha256").update(leaseId).digest("hex").slice(0, 24)}`;
}

/** A Finding for the findings database: descriptive fields only. */
export function remoteFindingToFinding(record: RemoteFinding, id: string, timestamp: number): Finding {
  return {
    id,
    templateId: record.templateId,
    title: record.title,
    description: record.description,
    severity: record.severity,
    category: record.category,
    status: "discovered",
    evidence: { request: record.evidence.request, response: record.evidence.response, ...(record.evidence.analysis !== undefined ? { analysis: record.evidence.analysis } : {}) },
    ...(record.file !== undefined && record.line !== undefined ? { reviewAnnotation: { path: record.file, startLine: record.line, ...(record.endLine !== undefined ? { endLine: record.endLine } : {}) } } : {}),
    ...(record.confidence !== undefined ? { confidence: record.confidence } : {}),
    timestamp,
  };
}

export type RemoteImport = { threadId: string; imported: number; duplicates: number; alreadyImported: boolean };

/**
 * Store a remote batch's findings in the coordinator's findings database under `threadId`, once. A finding whose
 * fingerprint another thread of the same scan already stored (or an earlier record of this batch) is skipped. The thread
 * record is written even without findings, so the scan report can read every thread the ledger lists.
 */
export function importRemoteFindings(input: {
  dbPath: string | undefined;
  scan: LedgerScan;
  threadId: string;
  batch: number;
  leaseId: string;
  reviewed: boolean;
  workerThreadId?: string;
  findings: readonly RemoteFinding[];
  now?: () => number;
}): RemoteImport {
  const now = input.now ?? Date.now;
  const db = new osecDB(input.dbPath);
  try {
    return db.transaction((): RemoteImport => {
      if (db.getScan(input.threadId)) return { threadId: input.threadId, imported: 0, duplicates: 0, alreadyImported: true };
      const target = input.scan.folder;
      const known = new Set<string>();
      for (const id of input.scan.threadIds) {
        if (id === input.threadId) continue;
        for (const row of db.getFindings(id)) if (row.fingerprint) known.add(row.fingerprint);
      }
      db.createScan({ target, depth: "default", format: "json", runtime: "api" }, input.threadId);
      let imported = 0;
      let duplicates = 0;
      const stamp = now();
      input.findings.forEach((record, index) => {
        const finding = remoteFindingToFinding(record, `${input.threadId}-${index + 1}`, stamp);
        const fingerprint = buildFindingFingerprint(target, finding);
        if (known.has(fingerprint)) { duplicates++; return; }
        known.add(fingerprint);
        db.saveFinding(input.threadId, { ...finding, fingerprint });
        imported++;
      });
      const summary = { source: "scan-join", scanId: input.scan.id, batch: input.batch, leaseId: input.leaseId, ...(input.workerThreadId ? { workerThreadId: input.workerThreadId } : {}), imported, duplicates };
      if (input.reviewed) db.completeScan(input.threadId, summary);
      else db.failScan(input.threadId, "The remote worker did not finish reviewing this batch.");
      return { threadId: input.threadId, imported, duplicates, alreadyImported: false };
    });
  } finally { db.close(); }
}

/** Whether a thread id the worker sent is already a thread of the coordinator's database (a worker on this machine sharing it). */
export function isLocalThread(dbPath: string | undefined, threadId: string): boolean {
  const db = new osecDB(dbPath);
  try { return db.getScan(threadId) !== undefined; } finally { db.close(); }
}
