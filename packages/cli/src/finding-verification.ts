import type { FindingModelVerification } from "@0/engine/storage";
import { redactEvidence } from "@0/engine/shared/sarif-import";
import { shortFindingId } from "./finding-id.js";

const VERDICTS = new Set(["true-positive", "false-positive", "fixed", "uncertain", "duplicate"]);


/** A short phrase for `findings list` and `findings show`. Advice from a second look, not a status. */
export function verificationPhrase(record: Pick<FindingModelVerification, "verdict" | "duplicateOf" | "confidence" | "claimMatchesCode"> | undefined): string | undefined {
  if (!record) return undefined;
  switch (record.verdict) {
    case "true-positive": return "verified: likely real";
    case "false-positive": return `verified: likely false positive${record.claimMatchesCode === false ? " (but the finding's claim does not match the code)" : record.confidence && record.confidence !== "high" ? ` (${record.confidence} confidence)` : ""}`;
    case "fixed": return "verified: already fixed";
    case "duplicate": return `verified: duplicate${record.duplicateOf ? ` of ${shortFindingId(record.duplicateOf)}` : ""}`;
    default: return "verified: uncertain";
  }
}

/** The confidence and claim-match signal as a suffix for `findings show`; empty for a verdict stored without them. */
export function verificationJudgment(record: Pick<FindingModelVerification, "confidence" | "claimMatchesCode">): string {
  return `${record.confidence ? `, ${record.confidence} confidence` : ""}${record.claimMatchesCode === false ? ", the finding's claim does not match the code" : ""}`;
}

/** The record stored in a finding row's `modelVerification` column, when it holds a usable one. Absent for anything else. */
export function rowVerification(row: { modelVerification?: unknown }): FindingModelVerification | undefined {
  const raw = row.modelVerification;
  let value: unknown = raw;
  if (typeof raw === "string") { try { value = JSON.parse(raw); } catch { return undefined; } }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { confidence, claimMatchesCode, ...record } = value as Record<string, unknown>;
  if (!VERDICTS.has(String(record.verdict)) || typeof record.reasoning !== "string" || typeof record.verifiedAt !== "string") return undefined;
  // The two newer fields are optional; a malformed value reads as absent, like an old record.
  return {
    ...record,
    ...(confidence === "high" || confidence === "medium" || confidence === "low" ? { confidence } : {}),
    ...(typeof claimMatchesCode === "boolean" ? { claimMatchesCode } : {}),
  } as unknown as FindingModelVerification;
}

const LIVE_VERDICTS = new Set(["confirmed", "not-reproduced", "blocked"]);

/**
 * What a finding row may show of its live check: verdict, origin, time and trimmed, redacted evidence. Never the recipe
 * (request path, header names, matcher text) and never the stored reason, which can name a header or variable. Every
 * place that prints or serializes a finding row goes through this instead of the raw `liveVerification` column.
 */
export interface LiveView {
  verdict: string;
  target: string;
  checkedAt: string;
  evidence?: { baselineStatus?: number; attackStatus?: number; controlStatus?: number; matched?: string };
}

const MATCHED_CHARS = 200;

export function rowLive(row: { liveVerification?: unknown }): LiveView | undefined {
  let value: unknown = row.liveVerification;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { return undefined; } }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const live = (value as { live?: Record<string, unknown> }).live;
  if (!live || typeof live !== "object" || !LIVE_VERDICTS.has(String(live.verdict)) || typeof live.target !== "string" || typeof live.checkedAt !== "string") return undefined;
  const raw = live.evidence && typeof live.evidence === "object" && !Array.isArray(live.evidence) ? live.evidence as Record<string, unknown> : {};
  const evidence: NonNullable<LiveView["evidence"]> = {};
  for (const key of ["baselineStatus", "attackStatus", "controlStatus"] as const) if (Number.isInteger(raw[key])) evidence[key] = raw[key] as number;
  if (typeof raw.matched === "string") { const safe = redactEvidence(raw.matched); evidence.matched = safe.length > MATCHED_CHARS ? `${safe.slice(0, MATCHED_CHARS - 1)}…` : safe; }
  return { verdict: String(live.verdict), target: live.target, checkedAt: live.checkedAt, ...(Object.keys(evidence).length ? { evidence } : {}) };
}

/** A short phrase for the live verdict, kept apart from `verificationPhrase`: a live miss is not a false positive. */
export function livePhrase(row: { liveVerification?: unknown }): string | undefined {
  const live = rowLive(row);
  if (!live) return undefined;
  return `live: ${live.verdict} on ${live.target}, ${live.checkedAt.slice(0, 10)}${live.verdict === "not-reproduced" ? " (not a false positive)" : ""}`;
}
