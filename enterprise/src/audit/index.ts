// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// The paid side of the audit log: which license states may export a log with its chain proof (`audit-chain`), which
// may prune old events (`retention`), which may export it as NDJSON, CEF or syslog (`audit-export`) and which may push it
// to a SIEM collector (`siem-push`). The local log and its console view are free. The hash chain itself, the proof file format and the offline verifier
// (`audit-verify`) are free and live in the open engine; nothing here is needed to check a log or an export.
import { ENTERPRISE_FEATURES, ENTERPRISE_URL, featureMode, loadLicense, hasFeature, requireFeature, PRODUCTION_PUBLIC_KEYS, type PublicKeys } from "../license.js";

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

/**
 * Why the plain audit export (NDJSON, CEF, syslog) is refused, or null when allowed. Exporting is a read, so it keeps
 * working after the license expires; only an install without the `audit-export` entitlement is refused.
 */
export function auditExportRefusal(env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): string | null {
  if (featureMode("audit-export", env, now, keys) !== "none") return null;
  return requireFeature("audit-export", env, now, keys) ?? `Audit log export needs an enterprise license. Get a key at ${ENTERPRISE_URL}`;
}

/**
 * Why the SIEM push may not run, or null when it may. The push is a continuing write to another system, so it runs with
 * a valid license or one in its grace period and stops after that. Callers must never fail on a refusal: the server
 * starts, the local audit log keeps working, and the message is shown to the operator.
 */
export function siemPushRefusal(env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): string | null {
  if (hasFeature("siem-push", env, now, keys)) return null;
  if (featureMode("siem-push", env, now, keys) === "read-only") {
    const expires = loadLicense(env, now, keys).expires?.slice(0, 10);
    return `Your 0security enterprise license expired on ${expires} and its grace period has ended. The SIEM push (ZERO_AUDIT_SINK_URL) is stopped until you renew; the local audit log and its verification keep working. Renew at ${ENTERPRISE_URL}`;
  }
  return requireFeature("siem-push", env, now, keys) ?? `The SIEM push needs an enterprise license. Get a key at ${ENTERPRISE_URL}`;
}

/**
 * Why requesting an RFC 3161 timestamp for the audit chain head (`audit-anchor`) is refused, or null when allowed. The
 * request only adds evidence and removes nothing, so like the export it keeps working after expiry; only an install
 * without the entitlement is refused. Checking a receipt (`audit-verify --anchor`) is free and never asks.
 */
export function auditAnchorRefusal(env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): string | null {
  if (featureMode("audit-anchor", env, now, keys) !== "none") return null;
  return requireFeature("audit-anchor", env, now, keys) ?? `Audit timestamp anchoring needs an enterprise license. Checking a receipt stays free. Get a key at ${ENTERPRISE_URL}`;
}
