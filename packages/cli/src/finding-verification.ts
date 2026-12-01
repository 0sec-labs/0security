import type { FindingLiveVerification, FindingModelVerification } from "@0/engine/storage";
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

/** The stored replay recipe and live verdict of a finding row. Only the verdict is read here; a malformed one reads as absent. */
export function rowLive(row: { liveVerification?: unknown }): FindingLiveVerification | undefined {
  let value: unknown = row.liveVerification;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { return undefined; } }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { live, recipe } = value as { live?: Record<string, unknown>; recipe?: unknown };
  const usable = live && typeof live === "object" && LIVE_VERDICTS.has(String(live.verdict)) && typeof live.target === "string" && typeof live.checkedAt === "string";
  return usable || recipe ? { ...(recipe ? { recipe: recipe as FindingLiveVerification["recipe"] } : {}), ...(usable ? { live: live as unknown as FindingLiveVerification["live"] } : {}) } : undefined;
}

/** A short phrase for the live verdict, kept apart from `verificationPhrase`: a live miss is not a false positive. */
export function livePhrase(row: { liveVerification?: unknown }): string | undefined {
  const live = rowLive(row)?.live;
  if (!live) return undefined;
  return `live: ${live.verdict} on ${live.target}, ${live.checkedAt.slice(0, 10)}${live.verdict === "not-reproduced" ? " (not a false positive)" : ""}`;
}
