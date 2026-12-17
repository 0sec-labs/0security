/**
 * Proof records live with the run history: `.redteam/proofs/<id>.json` beside `.redteam/runs/`. One file per finding, replaced
 * atomically (temp file, then rename), every string redacted the way runs are before it is written. Local files only.
 */
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { defaultRedact, nodeHistoryFs, redactDeep, type HistoryFs } from "../history/store.js";
import { PROOF_ID, ProofError, parseProof, proofState, type ProofRecord, type ProofState } from "./record.js";

export const MAX_PROOF_BYTES = 4 * 1024 * 1024;
export const MAX_PROOFS_LISTED = 2000;

/** `.redteam/proofs` beside the runs folder. */
export const proofsDirOf = (runsDir: string): string => join(dirname(runsDir), "proofs");

export interface ProofSummary {
  id: string; state: ProofState; runId: string; resultKey: string; testId: string; target: string; title: string; severity: string;
  updatedAt: string; steps: number; codeFindings: string[];
}

export const summarizeProof = (record: ProofRecord): ProofSummary => ({
  id: record.id, state: proofState(record).state, runId: record.origin.runId, resultKey: record.attack.resultKey, testId: record.attack.testId,
  target: record.attack.target, title: record.attack.title, severity: record.attack.severity, updatedAt: record.updatedAt, steps: record.steps.length,
  codeFindings: record.links.codeFindings.map(link => link.fingerprint),
});

export function saveProof(dir: string, record: ProofRecord, options: { fs?: HistoryFs; redact?: (text: string) => string } = {}): string {
  const fs = options.fs ?? nodeHistoryFs;
  if (!PROOF_ID.test(record.id)) throw new ProofError(`not a proof id: ${JSON.stringify(record.id.slice(0, 40))}`);
  proofState(record);
  const clean = redactDeep(record, options.redact ?? defaultRedact);
  const text = `${JSON.stringify(clean, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_PROOF_BYTES) throw new ProofError(`proof ${record.id} would be larger than ${MAX_PROOF_BYTES} bytes`);
  const path = join(dir, `${record.id}.json`);
  const temp = join(dir, `.${record.id}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    if (!fs.exists(dir)) { fs.mkdirp(dirname(dir), 0o700); fs.mkdirp(dir, 0o700); }
    fs.writeFile(temp, text, 0o600);
    fs.rename(temp, path);
  } catch (error) {
    try { fs.remove(temp); } catch { /* nothing to clean */ }
    throw new ProofError(`cannot store proof ${record.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return path;
}

/** Reads one proof by id. Undefined when there is none; throws ProofError when the file is bad. */
export function readProof(dir: string, id: string, fs: HistoryFs = nodeHistoryFs): ProofRecord | undefined {
  if (!PROOF_ID.test(id)) throw new ProofError(`not a proof id: ${JSON.stringify(id.slice(0, 40))}`);
  const path = join(dir, `${id}.json`);
  if (!fs.exists(path)) return undefined;
  try { return parseProof(fs.readText(path, MAX_PROOF_BYTES), id); }
  catch (error) { throw new ProofError(`proof ${id}: ${error instanceof Error ? error.message : String(error)}`); }
}

/** Every readable proof, newest change first; files that do not validate are named in `skipped`. */
export function listProofs(dir: string, fs: HistoryFs = nodeHistoryFs, filter: { runId?: string; fingerprint?: string } = {}): { proofs: ProofSummary[]; skipped: string[] } {
  let names: string[];
  try { names = fs.readdir(dir); } catch { return { proofs: [], skipped: [] }; }
  const proofs: ProofSummary[] = []; const skipped: string[] = [];
  for (const name of names.filter(n => n.endsWith(".json") && PROOF_ID.test(n.slice(0, -5))).sort().slice(0, MAX_PROOFS_LISTED)) {
    const id = name.slice(0, -5);
    try {
      const record = parseProof(fs.readText(join(dir, name), MAX_PROOF_BYTES), id);
      if (filter.runId && record.origin.runId !== filter.runId) continue;
      if (filter.fingerprint && !record.links.codeFindings.some(link => link.fingerprint === filter.fingerprint)) continue;
      proofs.push(summarizeProof(record));
    } catch { skipped.push(id); }
  }
  proofs.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return { proofs, skipped };
}
