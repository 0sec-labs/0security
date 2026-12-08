/** Minimal finding shape the tail formatter reads. */
export interface FindingTailInput {
  id?: string;
  severity?: string;
  title?: string;
  message?: string;
  category?: string;
}

/* eslint-disable no-control-regex */
const RE_TAIL_UNSAFE =
  /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2069\uFEFF]/g;
/* eslint-enable no-control-regex */

const TAIL_MAX_LEN = 200;

/**
 * Format one finding as a single, control-character-stripped line suitable for
 * a live `tail -f findings.md`-style view. Pure and side-effect free: the loop
 * calls this when a finding is saved and forwards the line through `onEvent` —
 * it never writes to a file or stdout itself, and never blocks. Returns `""`
 * when nothing printable remains.
 */
export function formatFindingTailLine(finding: FindingTailInput): string {
  const sev = (finding.severity ?? "info").toString().toUpperCase();
  const label =
    finding.title?.toString().trim() ||
    finding.message?.toString().trim() ||
    finding.category?.toString().trim() ||
    "(untitled finding)";
  const line = `[${sev}] ${label}`
    .replace(RE_TAIL_UNSAFE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!line) return "";
  return line.length > TAIL_MAX_LEN ? line.slice(0, TAIL_MAX_LEN - 1) + "…" : line;
}
