// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// The paid side of the audit log: which license states may export a log with its chain proof (`audit-chain`) and
// which may prune old events (`retention`). The hash chain itself, the proof file format and the offline verifier
// (`audit-verify`) are free and live in the open engine; nothing here is needed to check a log or an export.
import { ENTERPRISE_FEATURES, featureMode, hasFeature, requireFeature, PRODUCTION_PUBLIC_KEYS, type PublicKeys } from "../license.js";

type Env = Record<string, string | undefined>;

export const AUDIT_FEATURES = ["audit-chain", "retention"] as const satisfies readonly (typeof ENTERPRISE_FEATURES)[number][];

/**
 * Why an export with proof is refused, or null when allowed. Exporting is a read, so it keeps working after the
 * license expires (read-only mode). Only an unlicensed install is refused.
 */
export function auditProofRefusal(env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): string | null {
  if (featureMode("audit-chain", env, now, keys) !== "none") return null;
  return requireFeature("audit-chain", env, now, keys) ?? "The tamper-evident audit log needs an enterprise license.";
}

/**
 * Why pruning old events is refused, or null when allowed. Pruning removes data, so it needs a valid license or
 * one in its grace period. An expired license stops it; the archive and the verifier keep working.
 */
export function auditPruneRefusal(env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): string | null {
  if (hasFeature("retention", env, now, keys)) return null;
  return requireFeature("retention", env, now, keys) ?? "Retention policies need an enterprise license.";
}
