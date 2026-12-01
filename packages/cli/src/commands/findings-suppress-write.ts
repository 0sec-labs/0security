/**
 * `0 findings suppress <id> --write [file]`: append a committed suppression for a finding from the local database.
 * The entry is validated with the same rules the scan applies (reason, approver, expiry of at most 90 days), so a file this
 * command writes is one the scan accepts. Review the change like any other: the scan reads it from the base branch.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseSuppressions, parseTriageExpiry, stringifySuppressions, suppressionProblem, SUPPRESSIONS_PATH, type CommittedSuppression } from "@0/engine/shared";
import { findingPath } from "../business-context.js";
import { UsageError } from "./output.js";

export interface SuppressWriteFlags { write?: string | boolean; reason?: string; note?: string; expires?: string; approver?: string; path?: string; line?: string }
interface Row { category: string; reviewAnnotation?: unknown }

const today = (now: number) => new Date(now).toISOString().slice(0, 10);

/** The entry for a finding row and the flags. Throws a UsageError naming what is missing. */
export function buildSuppression(row: Row, flags: SuppressWriteFlags, now = Date.now()): CommittedSuppression {
  const annotation = typeof row.reviewAnnotation === "string" ? safeJson(row.reviewAnnotation) : row.reviewAnnotation;
  const stored = annotation && typeof annotation === "object" ? (annotation as { startLine?: unknown }).startLine : undefined;
  const path = flags.path ?? findingPath(row.reviewAnnotation);
  const line = flags.line !== undefined ? Number(flags.line) : typeof stored === "number" ? stored : NaN;
  const reason = (flags.reason ?? flags.note ?? "").trim();
  if (!path) throw new UsageError("This finding cites no file. Pass --path <repo-relative file> and --line <n>.");
  if (!reason) throw new UsageError("A committed suppression needs a reason: add --reason <text>.");
  if (!flags.approver?.trim()) throw new UsageError("A committed suppression needs an approver: add --approver <name>.");
  if (flags.expires === undefined) throw new UsageError("A committed suppression needs an expiry: add --expires <date|90d>, at most 90 days out.");
  let expires: string;
  try { expires = parseTriageExpiry(flags.expires, now).slice(0, 10); } catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
  const entry: CommittedSuppression = { path, line, category: row.category, reason, approver: flags.approver.trim(), created: today(now), expires };
  const problem = suppressionProblem(entry);
  if (problem) throw new UsageError(`The entry ${problem}.${problem.includes("path") ? " Pass --path <repo-relative file>." : ""}`);
  return entry;
}

const safeJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

/** Append to the file (created with its folder when missing). The existing file must be valid; comments in it are not kept. Returns the path written. */
export function appendSuppression(file: string | boolean | undefined, entry: CommittedSuppression): string {
  const target = typeof file === "string" && file ? file : SUPPRESSIONS_PATH;
  // A symlink in a cloned repository could point the write outside it, so the file and its folder must be real.
  for (const path of [target, dirname(target)]) { try { if (lstatSync(path).isSymbolicLink()) throw new UsageError(`${path} is a symbolic link; refusing to write through it.`); } catch (error) { if (error instanceof UsageError) throw error; } }
  let entries: CommittedSuppression[] = [];
  if (existsSync(target)) {
    try { entries = parseSuppressions(readFileSync(target, "utf8")); } catch (error) { throw new UsageError(`${target}: ${error instanceof Error ? error.message : String(error)}. Fix it before adding entries.`); }
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, stringifySuppressions([...entries, entry]));
  return target;
}
