/**
 * Findings that a model rejected, kept visible. Nothing is deleted: a scan thread that marks its own finding
 * false-positive stores the status (and, when it gave one, the reason in the triage note), and `findings verify --apply`
 * suppresses a false-positive verdict and stores the verdict with its reasoning. This reads both back as one notion so
 * a wrongly rejected real finding can be listed (`findings list --rejected`) and recovered. It reads stored fields only.
 * A person's own dismissal (`findings suppress`) is not a model rejection and is not matched here.
 */
import { rowVerification } from "./finding-verification.js";

type RejectionRow = { status?: string | null; triageNote?: string | null; modelVerification?: unknown };

export interface Rejection { by: "scan" | "verify"; reasoning?: string; confidence?: "high" | "medium" | "low"; claimMatchesCode?: boolean }

/** Why and by what the finding was rejected, or undefined when no model rejected it. */
export function findingRejection(row: RejectionRow): Rejection | undefined {
  const verdict = rowVerification(row);
  if (verdict?.verdict === "false-positive" && verdict.applied === true) {
    return { by: "verify", reasoning: verdict.reasoning, ...(verdict.confidence ? { confidence: verdict.confidence } : {}), ...(verdict.claimMatchesCode !== undefined ? { claimMatchesCode: verdict.claimMatchesCode } : {}) };
  }
  if (row.status === "false-positive") {
    const reasoning = row.triageNote ?? (verdict?.verdict === "false-positive" ? verdict.reasoning : undefined);
    return { by: "scan", ...(reasoning ? { reasoning } : {}), ...(verdict?.verdict === "false-positive" && verdict.confidence ? { confidence: verdict.confidence } : {}) };
  }
  return undefined;
}

/** One line for list and show output, empty when the finding was not rejected. */
export function rejectionPhrase(row: RejectionRow): string | undefined {
  const rejection = findingRejection(row);
  if (!rejection) return undefined;
  const judged = `${rejection.confidence ? `, ${rejection.confidence} confidence` : ""}${rejection.claimMatchesCode === false ? ", the finding's claim does not match the code" : ""}`;
  return `rejected by ${rejection.by === "verify" ? "verification" : "the scan"}${judged}${rejection.reasoning ? `: ${rejection.reasoning}` : ""}`;
}
