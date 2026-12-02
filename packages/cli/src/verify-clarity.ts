/**
 * Whether a `findings verify` small-model reply is clear enough to keep, or unclear and needs the full model.
 * The escalate path consumes this type; it is the only definition of "unclear".
 */
import type { ParsedVerdict } from "@0/engine/shared";

export type UnclearReason =
  | "missing-verdict"
  | "uncertain-verdict"
  | "confidence-not-high"
  | "claim-does-not-match";

export type VerifyClarity =
  | { clarity: "clear"; parsed: ParsedVerdict }
  | { clarity: "unclear"; reason: UnclearReason; parsed?: ParsedVerdict };

/**
 * A clear small-model reply is a usable verdict that is not `uncertain`, with high confidence,
 * and without an explicit claim mismatch. Everything else is unclear for a named reason.
 */
export function classifyVerifyClarity(parsed: ParsedVerdict | undefined): VerifyClarity {
  if (!parsed) return { clarity: "unclear", reason: "missing-verdict" };
  if (parsed.verdict === "uncertain") return { clarity: "unclear", reason: "uncertain-verdict", parsed };
  if (parsed.confidence !== "high") return { clarity: "unclear", reason: "confidence-not-high", parsed };
  if (parsed.claimMatchesCode === false) return { clarity: "unclear", reason: "claim-does-not-match", parsed };
  return { clarity: "clear", parsed };
}
