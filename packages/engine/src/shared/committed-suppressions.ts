/**
 * Repo-committed suppressions: accepted risks and false positives that survive a fresh CI runner, where the local
 * findings database is empty. Pure: parsing, validation and matching; the caller decides where the text comes from.
 *
 * Trust: the file is only worth anything if the change under review cannot edit it. The CLI never reads it on its own;
 * in pull request gating it is read from the base branch (`--suppressions-ref`, or a copy checked out from base).
 *
 * Entry fields are all required (reason, approver, created, expires) and unknown fields are refused, so a typo cannot
 * quietly weaken an entry. Expiry is capped at MAX_SUPPRESSION_DAYS after `created`.
 */
import { parse, stringify } from "yaml";
import { KNOWN_LINE_TOLERANCE, matchesKnown } from "./known-findings.js";
import { MAX_TRIAGE_APPROVER_LENGTH, MAX_TRIAGE_REASON_LENGTH } from "./triage-expiry.js";

/** Default file name, relative to the repository root. */
export const SUPPRESSIONS_PATH = ".0security/suppressions.yaml";
/** Longest an entry may last, counted from `created`. Longer needs a new entry, so every acceptance is reviewed again. */
export const MAX_SUPPRESSION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;
const FIELDS = ["path", "line", "category", "reason", "approver", "created", "expires"] as const;

export interface CommittedSuppression { path: string; line: number; category: string; reason: string; approver: string; created: string; expires: string }

const isDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
const dayStart = (date: string): number => Date.parse(`${date}T00:00:00.000Z`);
const oneLine = (text: string): boolean => !/[\u0000-\u001f\u007f]/.test(text);

/** Why one entry is not acceptable, or undefined. */
export function suppressionProblem(entry: unknown): string | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "is not a mapping";
  const record = entry as Record<string, unknown>;
  const unknown = Object.keys(record).find(key => !(FIELDS as readonly string[]).includes(key));
  if (unknown) return `has an unknown field '${unknown.slice(0, 40)}'`;
  for (const field of ["path", "category", "reason", "approver"] as const) {
    const value = record[field];
    if (typeof value !== "string" || !value.trim()) return `needs a non-empty '${field}'`;
    if (!oneLine(value)) return `'${field}' must be one line`;
  }
  if (!Number.isInteger(record.line) || (record.line as number) < 1) return "needs 'line' as a positive whole number";
  if ((record.reason as string).length > MAX_TRIAGE_REASON_LENGTH) return `'reason' is over ${MAX_TRIAGE_REASON_LENGTH} characters`;
  if ((record.approver as string).length > MAX_TRIAGE_APPROVER_LENGTH) return `'approver' is over ${MAX_TRIAGE_APPROVER_LENGTH} characters`;
  const path = record.path as string;
  if (path.startsWith("/") || path.split(/[\\/]/).includes("..")) return "'path' must be relative to the repository root";
  if (!isDate(record.created)) return "needs 'created' as a date like 2026-12-01 (quote it)";
  if (!isDate(record.expires)) return "needs 'expires' as a date like 2027-02-01 (quote it)";
  const days = Math.round((dayStart(record.expires) - dayStart(record.created)) / DAY_MS);
  if (days < 1) return "'expires' must be after 'created'";
  if (days > MAX_SUPPRESSION_DAYS) return `'expires' is ${days} days after 'created'; the longest allowed is ${MAX_SUPPRESSION_DAYS}`;
  return undefined;
}

/** Parse and validate the file. Throws one error naming every bad entry; an invalid file suppresses nothing. */
export function parseSuppressions(text: string): CommittedSuppression[] {
  let doc: unknown;
  try { doc = parse(text, { maxAliasCount: 0 }); } catch (error) { throw new Error(`not valid YAML: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`); }
  if (doc === null || doc === undefined) return [];
  if (typeof doc !== "object" || Array.isArray(doc)) throw new Error("expected a mapping with 'version' and 'suppressions'");
  const root = doc as Record<string, unknown>;
  const extra = Object.keys(root).find(key => key !== "version" && key !== "suppressions");
  if (extra) throw new Error(`unknown top-level field '${extra.slice(0, 40)}'`);
  if (root.version !== 1) throw new Error("'version' must be 1");
  const list = root.suppressions ?? [];
  if (!Array.isArray(list)) throw new Error("'suppressions' must be a list");
  if (list.length > MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES} entries`);
  const problems = list.flatMap((entry, index) => { const problem = suppressionProblem(entry); return problem ? [`entry ${index + 1} ${problem}`] : []; });
  if (problems.length) throw new Error(problems.join("; "));
  return list as CommittedSuppression[];
}

/** The file text for these entries. */
export function stringifySuppressions(entries: readonly CommittedSuppression[]): string {
  return stringify({ version: 1, suppressions: entries }, { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" });
}

/** Active at `now`: from the start of the `created` day until the end of the `expires` day (UTC). A future `created` is not active yet. */
export function suppressionActive(entry: CommittedSuppression, now: number): boolean {
  return now >= dayStart(entry.created) && now < dayStart(entry.expires) + DAY_MS;
}

const normPath = (path: string): string => path.replace(/\\/g, "/").replace(/^\.?\//, "");

export interface SuppressionTarget { category: string; title: string; description?: string; reviewAnnotation?: { path: string; startLine: number; endLine?: number } }

/** The active entry that covers a finding: same file, within the line window, same kind of flaw (the `--known` matching). */
export function findSuppression(finding: SuppressionTarget, entries: readonly CommittedSuppression[], now: number): CommittedSuppression | undefined {
  const where = finding.reviewAnnotation ? normPath(finding.reviewAnnotation.path) : undefined;
  // The whole path must be equal: the `--known` matcher also accepts a path suffix, which would let `a.ts` cover `src/a.ts`.
  return entries.find(entry => suppressionActive(entry, now) && normPath(entry.path) === where && matchesKnown(finding, { tool: "suppressions", ruleId: entry.category, title: entry.category, category: entry.category, path: entry.path, startLine: entry.line }, KNOWN_LINE_TOLERANCE));
}

/** The entries whose expiry has passed: they suppress nothing and are reported. */
export const expiredSuppressions = (entries: readonly CommittedSuppression[], now: number): CommittedSuppression[] => entries.filter(entry => now >= dayStart(entry.expires) + DAY_MS);
