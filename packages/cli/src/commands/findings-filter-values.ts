/**
 * The values `findings` and `findings list` take for --severity, --status, --triage and --scope.
 *
 * People and agents type these in many ways ("High", "open", "informational"). Case is ignored, a few common words are
 * read as what they plainly mean, and anything else is a usage error (exit 2) that lists the values and, for a value
 * that belongs to another flag, names that flag.
 */
import { UsageError } from "./output.js";

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export const STATUSES = ["discovered", "verified", "confirmed", "scored", "reported", "fixed", "fixed-pending-merge", "false-positive"] as const;
export const TRIAGES = ["new", "accepted", "suppressed"] as const;
export const SCOPES = ["in", "out", "all"] as const;

/** `--status open`: every finding that is not fixed, waiting on a fix merge, or a false positive. */
export const OPEN_STATUS = "open";
const CLOSED_STATUSES: ReadonlySet<string> = new Set(["fixed", "fixed-pending-merge", "false-positive"]);

const SEVERITY_WORDS: Record<string, string> = { crit: "critical", moderate: "medium", med: "medium", informational: "info", information: "info", none: "info" };
const STATUS_WORDS: Record<string, string> = { unresolved: OPEN_STATUS, active: OPEN_STATUS, resolved: "fixed", closed: "fixed", "false_positive": "false-positive", falsepositive: "false-positive", fp: "false-positive", "fixed_pending_merge": "fixed-pending-merge" };
const TRIAGE_WORDS: Record<string, string> = { untriaged: "new", accept: "accepted", suppress: "suppressed", ignored: "suppressed" };

function canonical(name: string, value: string | undefined, allowed: readonly string[], words: Record<string, string>, elsewhere: Record<string, string> = {}): string | undefined {
  if (value === undefined) return undefined;
  const lower = value.trim().toLowerCase();
  if (allowed.includes(lower)) return lower;
  const mapped = words[lower];
  if (mapped !== undefined) return mapped;
  const hint = elsewhere[lower] ? ` "${lower}" is a ${elsewhere[lower]} value: use --${elsewhere[lower]} ${lower}.` : "";
  throw new UsageError(`Unknown ${name} "${value}". Use one of: ${allowed.join(", ")}.${hint}`);
}

export interface FindingFilterValues { severity?: string | undefined; status?: string | undefined; triage?: string | undefined; scope?: string | undefined }

/** The four filter values in their stored spelling; throws a UsageError for a value none of them means. */
export function normalizeFindingFilters<T extends FindingFilterValues>(opts: T): T {
  const severity = canonical("severity", opts.severity, SEVERITIES, SEVERITY_WORDS);
  const status = canonical("status", opts.status, [...STATUSES, OPEN_STATUS], STATUS_WORDS, { new: "triage", accepted: "triage", suppressed: "triage" });
  const triage = canonical("triage", opts.triage, TRIAGES, TRIAGE_WORDS, { open: "status", fixed: "status", "false-positive": "status" });
  const scope = canonical("scope", opts.scope, SCOPES, {});
  return { ...opts, ...(severity !== undefined ? { severity } : {}), ...(status !== undefined ? { status } : {}), ...(triage !== undefined ? { triage } : {}), ...(scope !== undefined ? { scope } : {}) };
}

/** True when a finding's stored status matches the --status filter (`open` matches every status that is not closed). */
export function statusMatches(filter: string | undefined, status: string | undefined): boolean {
  if (!filter) return true;
  if (filter === OPEN_STATUS) return !CLOSED_STATUSES.has(status ?? "");
  return status === filter;
}
