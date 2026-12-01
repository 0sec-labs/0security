/**
 * Where committed suppressions come from for `0 scan`. Nothing is read on its own: the file in the folder being scanned
 * can be edited by the change under review, which would let a pull request suppress its own findings. Name a copy from the
 * base branch with `--suppressions <file>`, or a trusted ref with `--suppressions-ref <ref>` (read with `git show`).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { expiredSuppressions, findSuppression, parseSuppressions, SUPPRESSIONS_PATH, type CommittedSuppression, type Finding } from "@0/engine/shared";
import { UsageError } from "./commands/output.js";

export interface SuppressionDeclaration { entries: CommittedSuppression[]; source: string }
export interface SuppressionOptions { suppressions?: string; suppressionsRef?: string }

const MAX_BYTES = 256 * 1024;

export function loadSuppressions(folder: string, options: SuppressionOptions, err: (text: string) => void, now = Date.now()): SuppressionDeclaration | undefined {
  if (options.suppressions !== undefined && options.suppressionsRef !== undefined) throw new UsageError("Use --suppressions <file> or --suppressions-ref <ref>, not both.");
  let text: string;
  let source: string;
  if (options.suppressions !== undefined) {
    const path = resolve(options.suppressions);
    try { if (!statSync(path).isFile() || statSync(path).size > MAX_BYTES) throw new Error("not a file or too large"); text = readFileSync(path, "utf8"); } catch { throw new UsageError(`--suppressions ${options.suppressions} is not a readable file under ${MAX_BYTES / 1024} KB.`); }
    source = options.suppressions;
  } else if (options.suppressionsRef !== undefined) {
    const ref = options.suppressionsRef;
    if (!ref || ref.startsWith("-") || /[\s:\u0000-\u001f]/.test(ref)) throw new UsageError("--suppressions-ref must be a branch, tag or commit, for example origin/main.");
    try { text = execFileSync("git", ["-C", folder, "show", `${ref}:${SUPPRESSIONS_PATH}`], { encoding: "utf8", maxBuffer: MAX_BYTES, stdio: ["ignore", "pipe", "pipe"] }); }
    catch { err(`suppressions: ${SUPPRESSIONS_PATH} was not found at ${ref}; nothing is suppressed`); return undefined; }
    source = `${ref}:${SUPPRESSIONS_PATH}`;
  } else return undefined;
  let entries: CommittedSuppression[];
  try { entries = parseSuppressions(text); } catch (error) { throw new UsageError(`${source}: ${error instanceof Error ? error.message : String(error)}. Nothing was suppressed.`); }
  for (const entry of expiredSuppressions(entries, now)) err(`suppressions: expired ${entry.expires}, no longer suppressing ${entry.path}:${entry.line} (${entry.category}); renew or remove it`);
  return { entries, source };
}

/** The findings with the active entry's reason, approver and expiry where one covers them. Nothing is removed; a decision already stored on a finding wins. */
export function applySuppressions<T extends Finding>(declared: SuppressionDeclaration | undefined, findings: readonly T[], now: number): T[] {
  if (!declared) return [...findings];
  return findings.map(finding => {
    if (finding.triageStatus === "accepted" || finding.triageStatus === "suppressed" || finding.status === "false-positive") return finding;
    const entry = findSuppression(finding, declared.entries, now);
    if (!entry) return finding;
    return { ...finding, triageStatus: "accepted", triageNote: `Committed suppression (${declared.source}): ${entry.reason}`, triageApprover: entry.approver, triageExpiresAt: new Date(Date.parse(`${entry.expires}T00:00:00.000Z`) + 24 * 3600 * 1000 - 1).toISOString() };
  });
}
