// The only file in packages/cli that imports the key-gated enterprise package (see scripts/check-enterprise-boundary.mjs).
import { readFileSync } from "node:fs";
import { bitbucketNativeRefusal as licenseBitbucketNativeRefusal, AuditRequestError, auditExportRefusal as enterpriseAuditExportRefusal, auditAnchorRefusal as enterpriseAuditAnchorRefusal, siemPushRefusal as enterpriseSiemPushRefusal, buildAuditProofExport, pruneAuditWithArchive, EvidenceKeyError, SamlError, SamlServiceProvider, formatLicenseStatus, featureMode as licenseFeatureMode, hasFeature as licenseHasFeature, licenseStatus, loadLicense, seatDenial, teamSeats, parseIdpMetadata, requireFeature, signEvidenceStatement, buildComplianceReport, renderComplianceHtml, renderComplianceMarkdown, FrameworkPackError, readFrameworkPackFile, type FrameworkPack, type ComplianceFrameworkInput, type ComplianceReport, type ComplianceResultInput, type ComplianceRunInput, type AuditChainSource, type DsseEnvelope, type EnterpriseFeature, type ProofExport, type ProofExportRequest, type PruneOutcome, type PruneRequest, type FeatureMode, type LicenseStatus, type TeamSeats, type SamlIdentity } from "@0/enterprise";

import { SIEM_CONFIG_ENV, SiemConfigError, createSiemPush, loadSiemConfig, requestSiemBackfill, type SiemEvent, type SiemHandover, type SiemHealth, type SiemPush, type SiemQueue, type SiemSource } from "@0/enterprise";

export { SIEM_CONFIG_ENV, SiemConfigError };
export type { SiemEvent, SiemHandover, SiemHealth, SiemPush, SiemQueue, SiemSource };

/**
 * The durable SIEM push (siem-push), from the file named by ZERO_SIEM_CONFIG. Null when the variable is unset, or when
 * the license does not allow the push (the reason goes to onStatus; the server keeps starting). The license is asked
 * before the file is read, so an unlicensed server never stops on a bad file. On a licensed install a refused config
 * throws SiemConfigError, so a feed the operator believes is on is never silently off. The enterprise code checks the
 * license again itself, now and before every poll.
 */
export function startSiemPush(options: { queue: () => SiemQueue; source: SiemSource; host: string; version?: string; onStatus: (line: string) => void; env?: NodeJS.ProcessEnv; handover?: SiemHandover }): SiemPush | null {
  const env = options.env ?? process.env;
  if (!env[SIEM_CONFIG_ENV]?.trim()) return null;
  const refusal = enterpriseSiemPushRefusal(process.env, new Date());
  if (refusal) { options.onStatus(`0: ${SIEM_CONFIG_ENV} is set but the SIEM push is not running. ${refusal}`); return null; }
  const config = loadSiemConfig(env);
  if (!config) return null;
  return createSiemPush({ config, queue: options.queue(), source: options.source, context: { host: options.host, ...(options.version ? { version: options.version } : {}) }, onStatus: options.onStatus, ...(options.handover ? { handover: options.handover } : {}) });
}

/** Stores a backfill request for the running SIEM push. Null when stored, else the message to show (license or input). */
export function siemBackfill(queue: SiemQueue, fromId: number, sink?: string): string | null {
  return requestSiemBackfill(queue, fromId, sink, process.env, new Date());
}

/** The sink names in the SIEM config file, to check a --sink value. Throws SiemConfigError for a refused config. */
export function siemSinkNames(env: NodeJS.ProcessEnv = process.env): string[] | null {
  return loadSiemConfig(env)?.sinks.map(sink => sink.name) ?? null;
}

export { SamlError, SamlServiceProvider, parseIdpMetadata };
export type { SamlIdentity };
// Licenses are checked against the public keys compiled into @0/enterprise and no others. Nothing in the
// environment, a file or a repository can add a signing key. Tests inject throwaway keys by mocking
// "@0/enterprise" (see src/web/__fixtures__/test-license.ts), never through this file.
const MEMO_MS = 2_000;
const memo = new Map<string, { at: number; value: boolean }>();

/**
 * True when the license in the process environment allows paid writes for the feature. Request handlers
 * call this often, so the answer is kept for two seconds per feature and license.
 */
export function hasFeature(name: EnterpriseFeature): boolean {
  const now = Date.now();
  const key = JSON.stringify([name, process.env.ZERO_LICENSE, process.env.ZERO_LICENSE_FILE]);
  const known = memo.get(key);
  if (known && now - known.at < MEMO_MS) return known.value;
  const value = licenseHasFeature(name, process.env, new Date(now));
  if (memo.size > 64) memo.clear();
  memo.set(key, { at: now, value });
  return value;
}

export { requireFeature };

/** `full`, `read-only` (licensed but past the grace period) or `none`. Not memoised: callers use it for security decisions. */
export function featureMode(name: EnterpriseFeature): FeatureMode {
  return licenseFeatureMode(name, process.env, new Date());
}

/** License status read from the process environment. Contains no secret. */
export function readLicenseStatus(): LicenseStatus {
  return licenseStatus();
}

/** Seats of the team workspace under the license in the process environment. Free: 5. Not memoised; it runs when an account is added. */
export function teamSeatLimit(): TeamSeats {
  return teamSeats();
}

/** Why one more account cannot be added when `used` hold a seat, or null. Names the cap and the enterprise page. */
export function teamSeatDenial(used: number): string | null {
  return seatDenial(used, teamSeats());
}

export function licenseStatusLines(status: LicenseStatus = readLicenseStatus()): string[] {
  return formatLicenseStatus(status);
}

/** Signed evidence bundles (paid). Null when allowed, else the message to show. */
export function evidenceSigningRefusal(): string | null {
  if (!hasFeature("evidence-signing")) return requireFeature("evidence-signing") ?? "Signed evidence bundles need an enterprise license.";
  return null;
}

/** Signs an evidence statement with the customer's Ed25519 private key (PEM). Call only after evidenceSigningRefusal() returned null. */
export function signEvidence(statementJson: string, privateKeyPem: string): DsseEnvelope {
  return signEvidenceStatement(statementJson, privateKeyPem);
}

export { EvidenceKeyError };
export type { DsseEnvelope };

/**
 * The per-framework compliance evidence report for a red-team run (paid, under the evidence-signing entitlement: it is a signed
 * evidence bundle). Null when allowed, else the message to show.
 */
export function complianceReportRefusal(): string | null {
  if (!hasFeature("evidence-signing")) return requireFeature("evidence-signing") ?? "The red-team compliance evidence report needs an enterprise license with the evidence-signing entitlement.";
  return null;
}

/** Builds and renders the report. Call only after complianceReportRefusal() returned null. */
export function complianceReport(framework: ComplianceFrameworkInput, results: readonly ComplianceResultInput[], run: ComplianceRunInput, generatedAt: string): { report: ComplianceReport; markdown: string; html: string } {
  const report = buildComplianceReport(framework, results, run, generatedAt);
  return { report, markdown: renderComplianceMarkdown(report), html: renderComplianceHtml(report) };
}
export type { ComplianceFrameworkInput, ComplianceReport, ComplianceResultInput, ComplianceRunInput };

/** Signed framework packs (paid, framework-packs entitlement). Null when allowed, else the message to show. */
export function frameworkPacksRefusal(): string | null {
  if (!hasFeature("framework-packs")) return requireFeature("framework-packs") ?? "Signed framework packs need an enterprise license with the framework-packs entitlement.";
  return null;
}

/**
 * Reads and verifies one pack file against the compiled-in license keys, refusing ids in `reservedIds`. Call only after
 * frameworkPacksRefusal() returned null. Throws FrameworkPackError with a reason that names the file.
 */
export function readFrameworkPack(path: string, reservedIds: readonly string[]): FrameworkPack {
  return readFrameworkPackFile(path, { reservedIds });
}

export { FrameworkPackError };
export type { FrameworkPack };

/** Central policy distribution (policy-distribution entitlement, honoured by the CLI). Null when allowed, else the message to show. */
export function policyDistributionRefusal(): string | null {
  if (hasFeature("policy-distribution")) return null;
  return requireFeature("policy-distribution") ?? "Central policy distribution needs an enterprise license with the policy-distribution entitlement.";
}

/**
 * The native Bitbucket integration (bitbucket-native entitlement, honoured by the CLI): the pull request review trigger and
 * fix pull requests on Bitbucket. Null when allowed, else the message to show. Not memoised: it is evaluated before every write of a
 * running review, so a key that lapses or arrives is seen at once. The free Bitbucket Pipelines template, 0 scan and Code Insights upload never call it.
 */
export function bitbucketNativeRefusal(): string | null {
  if (featureMode("bitbucket-native") === "full") return null;
  return licenseBitbucketNativeRefusal(process.env, new Date());
}

/** True when the license in the process environment unlocks SAML sign-in. */
export function samlLicensed(): boolean {
  return hasFeature("saml");
}

/** Why SAML sign-in is unavailable, in words for the operator, or null when it is licensed. */
export function samlLicenseDenial(): string | null {
  return requireFeature("saml");
}
// Role-based access control. These are pure functions of their input; the license is checked at the call site with hasFeature("rbac").
export { scimFixtures, ScimError, applyPatch, errorFrom, matchesFilter, paginate, parseFilter, resourceTypes, schemaDocuments, serviceProviderConfig, SCHEMA_GROUP, SCHEMA_USER } from "@0/enterprise";
export { BUILT_IN_ROLES, PERMISSIONS, ROUTE_RULES, decideRoute, nearestBuiltInRole, parseScope, parseTeams, repoOfTarget, resolveRoles, roleFromGroups, routePermission, scopePatterns, targetFilter, teamAllows, teamsOf } from "@0/enterprise";
export type { Permission, RoleDefinition, RoleScope, RouteDecision, TeamDefinition } from "@0/enterprise";

/**
 * The raw license token for the hosted attack generation service, or undefined. Only a token that verifies
 * (valid or in grace, and for the brain audience when it names one) is returned. The caller must send it to
 * the configured brain host only and must never print it.
 */
export function brainLicenseToken(env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): string | undefined {
  try {
    const loaded = loadLicense(env, now, undefined, { audience: "brain" });
    if (!loaded.ok || loaded.source === "none") return undefined;
    const token = loaded.source === "env" ? env.ZERO_LICENSE?.trim() : readFileSync(env.ZERO_LICENSE_FILE!.trim(), "utf8").trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

// The paid audit logic (export with proof, retention) lives in enterprise/src/audit/chain.ts. These pass it through;
// the free chain helpers come from the caller, and the license is checked inside the enterprise code.
export { AuditRequestError };
export type { AuditChainSource, ProofExport, ProofExportRequest, PruneOutcome, PruneRequest };

export function auditProofExport<Row extends { id: number }, Target>(source: AuditChainSource<Row, Target>, target: Target, request: ProofExportRequest): ProofExport {
  return buildAuditProofExport(source, target, request);
}

export function auditPrune<Row extends { id: number }, Target>(source: AuditChainSource<Row, Target>, target: Target, request: PruneRequest): PruneOutcome {
  return pruneAuditWithArchive(source, target, request);
}

/** Plain audit export as NDJSON, CEF or syslog (audit-export entitlement). Null when allowed, else the message to show. Keeps working after expiry: an export is a read. */
export function auditExportRefusal(): string | null {
  return enterpriseAuditExportRefusal(process.env, new Date());
}

/** The SIEM push (siem-push entitlement). Null when it may run, else the message to show. Asked again on every poll, so an expiry stops a running push. Never throws; the caller must not fail on it. */
export function siemPushRefusal(): string | null {
  return enterpriseSiemPushRefusal(process.env, new Date());
}

/** Timestamp anchoring of the audit chain head (audit-anchor entitlement). Null when allowed, else the message to show. Checking a receipt is free and never asks. */
export function auditAnchorRefusal(): string | null {
  return enterpriseAuditAnchorRefusal(process.env, new Date());
}
