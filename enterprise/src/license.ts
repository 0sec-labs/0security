// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Offline license check. A license is a signed token, `payload.signature`, both base64url.
// The payload is JSON; the signature is Ed25519 over the exact payload bytes. Verification is
// local math with the local clock. This module opens no network connection and reports nothing
// to anyone. The key comes only from the process environment (ZERO_LICENSE) or from a file whose
// path is named in the process environment (ZERO_LICENSE_FILE). A repository, a project file or
// a database cannot supply it.
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

/**
 * The feature registry: every entitlement name a token may carry, what it gates, which component
 * honours it (`honouredBy`, token audiences) and which limit keys it accepts. This is the single
 * list; enterprise/tools/feature-registry.mjs and the closed entitlements package carry the same
 * entries and tests fail when they drift. Documented in enterprise/FEATURES.md.
 * A name a build does not list is ignored and reported in `unknownFeatures`.
 */
export const FEATURE_REGISTRY = [
  { name: "findings-server", label: "the shared findings server", gates: "Shared findings server with a team workspace.", honouredBy: ["cli"], limits: [] },
  { name: "rbac", label: "role-based access control", gates: "Roles and permissions in the findings server.", honouredBy: ["cli"], limits: [] },
  { name: "scim", label: "SCIM provisioning", gates: "SCIM user and group provisioning for the findings server.", honouredBy: ["cli"], limits: [] },
  { name: "saml", label: "SAML sign-in", gates: "SAML 2.0 sign-in for the findings server.", honouredBy: ["cli"], limits: [] },
  { name: "evidence-signing", label: "evidence signing", gates: "Signing of evidence bundles with the customer key.", honouredBy: ["cli"], limits: [] },
  { name: "audit-chain", label: "the tamper-evident audit log", gates: "Audit export with chain proof.", honouredBy: ["cli"], limits: [] },
  { name: "retention", label: "retention policies", gates: "Audit and findings retention pruning.", honouredBy: ["cli"], limits: [] },
  { name: "ha", label: "high availability with a shared database", gates: "Several server replicas on one PostgreSQL database.", honouredBy: ["cli"], limits: ["nodes"] },
  { name: "bb-managed", label: "the managed Bitbucket integration", gates: "Hosted Bitbucket Cloud integration that runs scans for connected repositories.", honouredBy: ["hub"], limits: ["repos"] },
  { name: "bb-runner", label: "the customer-hosted runner", gates: "Runner that executes Bitbucket scans inside the customer network.", honouredBy: ["runner", "hub"], limits: ["repos", "runsPerMonth"] },
  { name: "org-scans", label: "organisation-wide scans", gates: "Scheduled scans across many repositories of an organisation.", honouredBy: ["hub"], limits: ["repos", "runsPerMonth"] },
  { name: "managed-runs", label: "metered scan runs", gates: "Scan runs executed and metered by the hosted service.", honouredBy: ["hub", "runner"], limits: ["runsPerMonth"] },
  { name: "fleet", label: "the central dashboard", gates: "Central dashboard over the repositories and scans of an organisation.", honouredBy: ["hub"], limits: ["repos", "seats"] },
  { name: "sso", label: "hosted single sign-on", gates: "Single sign-on for the hosted dashboard.", honouredBy: ["hub"], limits: ["seats"] },
  { name: "org-roles", label: "organisation roles", gates: "Roles and permissions across an organisation in the hosted dashboard.", honouredBy: ["hub"], limits: ["seats"] },
  { name: "org-audit", label: "the organisation audit log", gates: "Audit log of actions across an organisation in the hosted dashboard.", honouredBy: ["hub"], limits: [] },
  { name: "policy-distribution", label: "policy distribution", gates: "Central policy set that the hub distributes to repositories and CLIs.", honouredBy: ["hub", "cli"], limits: ["repos"] },
  { name: "ticket-sync", label: "ticket sync", gates: "Syncing findings to the customer ticket tracker.", honouredBy: ["hub"], limits: ["ticketSyncsPerMonth"] },
  { name: "evidence-countersign", label: "evidence countersigning", gates: "Hosted countersignature on evidence bundles.", honouredBy: ["hub"], limits: [] },
  { name: "bitbucket-native", label: "the native Bitbucket integration", gates: "Native Bitbucket integration: the pull request review trigger (poll, webhook and the Bitbucket Sentinel trigger) and fix pull requests opened on Bitbucket.", honouredBy: ["cli"], limits: [] },
  { name: "brain", label: "0security Cloud hosted generation", gates: "Calls to 0security Cloud, the hosted attack-generation service.", honouredBy: ["brain"], limits: ["callsPerDay", "callsPerWindow", "brainCallsPerMonth", "maxBodyBytes", "nextMoveMaxBodyBytes"] },
  { name: "audit-export", label: "audit log export", gates: "Audit log export as NDJSON, CEF or syslog (the audit export command). Verifying a log or an export stays free.", honouredBy: ["cli"], limits: [] },
  { name: "siem-push", label: "the SIEM push", gates: "Native push of the audit log to a collector (ZERO_AUDIT_SINK_URL) from the findings server.", honouredBy: ["cli"], limits: [] },
  { name: "audit-anchor", label: "audit timestamp anchoring", gates: "Requesting an RFC 3161 timestamp for the audit chain head from a time-stamp authority you configure (`0security config audit-anchor`). Verifying a receipt stays free and offline.", honouredBy: ["cli"], limits: [] },
  { name: "framework-packs", label: "signed framework packs", gates: "Loading signed custom framework packs (an organisation's own control lists) for red-team coverage and compliance reports.", honouredBy: ["cli"], limits: [] },
] as const;

export type EnterpriseFeature = (typeof FEATURE_REGISTRY)[number]["name"];

/** The names of the registry, in registry order. */
export const ENTERPRISE_FEATURES: readonly EnterpriseFeature[] = FEATURE_REGISTRY.map((f) => f.name);

/** Where to get a license key. */
export const ENTERPRISE_URL = "https://0.security/enterprise/";

// Compile-time test license public key, injected via bun --define.
// Defaults to "" when not set (e.g. release builds); Bun strips the branch
// and key string from the compiled binary when "__ZERO_TEST_LICENSE_PUBKEY__" is "".
declare const __ZERO_TEST_LICENSE_PUBKEY__: string | undefined;

/** Days after `expires` during which paid features keep working with a warning. */
export const GRACE_DAYS = 30;

/** How far `issuedAt` may be ahead of the local clock before the key is refused. */
export const CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LICENSE_BYTES = 16 * 1024;

/**
 * Public verification keys by key id, as base64 of the SPKI DER. Only public keys live in the
 * repository. A rotation adds a new id here and ships in a release. The first key (k1) was retired before any
 * license was issued, so it is not trusted.
 */
export const PRODUCTION_PUBLIC_KEYS: Readonly<Record<string, string>> = {
  k2: "MCowBQYDK2VwAyEAUxEPtyoYm5GKqhDt8/eTJ6URcS8Gl/Gkm1ipEF26pNU=",
};

export interface LicensePayloadV1 {
  v: 1;
  id: string;
  customer: string;
  seats: number;
  features: string[];
  issuedAt: string;
  expires: string;
  kid: string;
}

/** Limits of one entitlement, for example `{ repos: 200 }`. Names are free; values are whole numbers of 0 or more. */
export type EntitlementLimits = Readonly<Record<string, number>>;

/** Components that may honour a token. Unknown names are kept, so new components need no release. */
export const LICENSE_AUDIENCES = ["cli", "hub", "brain", "runner"] as const;

export interface LicensePayloadV2 {
  v: 2;
  id: string;
  customer: string;
  plan: string;
  seats: number;
  /** Components allowed to honour this token. */
  aud: string[];
  /** Entitlement name to its limits. An empty object means no limit beyond the grant. */
  entitlements: Record<string, EntitlementLimits>;
  issuedAt: string;
  /** Not valid before this time. */
  nbf: string;
  expires: string;
  kid: string;
  /** Revocation id. Defaults to `id` when the token omits it. */
  rid: string;
  /** Present and true on a trial key (30 days, every feature). Older builds do not read it and treat the token as a normal one. */
  trial?: true;
  /** Organisation a trial key is bound to. Informational: the verifier does not check it against anything. */
  org?: string;
  /**
   * Organisation or hub tenant the token is bound to (the hub organisation id). A caller that knows its tenant passes it
   * in `VerifyOptions.tenant` and a token bound to another one is refused (`tenant-mismatch`). Every token issued since
   * 2026-12-16 carries it; an older token without it stays valid until it expires, with a warning (`binding: "unbound"`).
   */
  tenant?: string;
  /** Set when the one allowed 30-day extension of a trial was issued, with the reason given at issue time. */
  trialExtension?: TrialExtension;
}

export interface TrialExtension {
  reason: string;
  /** ISO time of the extension. */
  at: string;
}

export type LicensePayload = LicensePayloadV1 | LicensePayloadV2;

/** `valid`: before expiry. `grace`: expired less than GRACE_DAYS ago. `expired`: past grace. */
export type LicenseState = "valid" | "grace" | "expired" | "none" | "invalid";

export type LicenseFailure =
  | "missing"
  | "unreadable"
  | "malformed"
  | "unsupported-version"
  | "unknown-key"
  | "bad-signature"
  | "invalid-payload"
  | "not-yet-valid"
  | "audience-mismatch"
  | "tenant-mismatch";

/**
 * `bound`: a v2 token that names its organisation or hub tenant. `unbound`: a v2 token issued before tenant binding; it stays
 * valid until it expires, with a warning. `null`: no genuine v2 token (v1 tokens carry no binding and are never renewed as v1).
 */
export type LicenseBinding = "bound" | "unbound" | null;

/** Warning shown for a genuine v2 token that names no organisation or hub tenant. */
export const UNBOUND_LICENSE_WARNING = "This license key is not bound to an organisation. It stays valid until it expires; ask for a bound key when you renew.";

export interface LicenseVerdict {
  /** True when the license is genuine and paid writes are allowed (state valid or grace). */
  ok: boolean;
  state: LicenseState;
  /** Known features granted by the license. Empty unless the signature verified. */
  features: EnterpriseFeature[];
  /** Feature names in the token that this build does not know. */
  unknownFeatures: string[];
  /** Limits per known entitlement (v1 tokens grant every feature with no limits). Empty unless the signature verified. */
  entitlements: Record<string, EntitlementLimits>;
  /** ISO expiry, or null when no genuine license was read. */
  expires: string | null;
  /** ISO end of the grace period, or null. */
  graceEndsAt: string | null;
  payload: LicensePayload | null;
  reason: LicenseFailure | null;
  /** Whether the genuine v2 token names its organisation or hub tenant. */
  binding: LicenseBinding;
}

export type PublicKeys = Readonly<Record<string, string>>;

function verdict(partial: Partial<LicenseVerdict> & Pick<LicenseVerdict, "state">): LicenseVerdict {
  return { ok: false, features: [], unknownFeatures: [], entitlements: {}, expires: null, graceEndsAt: null, payload: null, reason: null, binding: null, ...partial };
}

function invalid(reason: LicenseFailure): LicenseVerdict {
  return verdict({ state: "invalid", reason });
}

/** Strict base64url decode: rejects anything that does not round-trip. */
function decodeBase64Url(text: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const bytes = Buffer.from(text, "base64url");
  return bytes.toString("base64url") === text ? bytes : null;
}

function parseIso(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

interface Parsed {
  payload: LicensePayload;
  issuedMs: number;
  expiresMs: number;
  nbfMs: number | null;
  /** Granted names in token order, with their limits. */
  grants: [string, EntitlementLimits][];
}

function parseLimits(value: unknown): EntitlementLimits | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(value)) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) return null;
    out[k] = n;
  }
  return out;
}

function parsePayload(bytes: Buffer): Parsed | "unsupported-version" | null {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  if (p.v !== 1 && p.v !== 2) return typeof p.v === "number" ? "unsupported-version" : null;
  const issuedMs = parseIso(p.issuedAt);
  const expiresMs = parseIso(p.expires);
  if (
    typeof p.id !== "string" || p.id === "" ||
    typeof p.customer !== "string" ||
    typeof p.kid !== "string" || p.kid === "" ||
    typeof p.seats !== "number" || !Number.isInteger(p.seats) || p.seats < 1 ||
    issuedMs === null || expiresMs === null || expiresMs <= issuedMs
  ) {
    return null;
  }
  if (p.v === 1) {
    if (!Array.isArray(p.features) || !p.features.every((f) => typeof f === "string")) return null;
    const features = p.features as string[];
    return {
      payload: { v: 1, id: p.id, customer: p.customer, seats: p.seats, features, issuedAt: p.issuedAt as string, expires: p.expires as string, kid: p.kid },
      issuedMs,
      expiresMs,
      nbfMs: null,
      grants: features.map((f): [string, EntitlementLimits] => [f, {}]),
    };
  }
  const nbfMs = parseIso(p.nbf);
  if (
    typeof p.plan !== "string" || p.plan === "" ||
    !Array.isArray(p.aud) || p.aud.length === 0 || !p.aud.every((a) => typeof a === "string" && a !== "") ||
    nbfMs === null || nbfMs >= expiresMs ||
    (p.rid !== undefined && (typeof p.rid !== "string" || p.rid === "")) ||
    (p.tenant !== undefined && (typeof p.tenant !== "string" || p.tenant === "")) ||
    typeof p.entitlements !== "object" || p.entitlements === null || Array.isArray(p.entitlements)
  ) {
    return null;
  }
  const entitlements: Record<string, EntitlementLimits> = {};
  for (const [name, value] of Object.entries(p.entitlements)) {
    const limits = parseLimits(value);
    if (!limits) return null;
    entitlements[name] = limits;
  }
  // Trial markers are optional and read leniently: a shape this build does not understand is ignored,
  // like any other field it does not know, so a token never fails because a newer issuer added detail.
  const ext = typeof p.trialExtension === "object" && p.trialExtension !== null && !Array.isArray(p.trialExtension) ? (p.trialExtension as Record<string, unknown>) : null;
  const trialExtension: TrialExtension | undefined = ext && typeof ext.reason === "string" && ext.reason !== "" && parseIso(ext.at) !== null ? { reason: ext.reason, at: ext.at as string } : undefined;
  return {
    payload: {
      v: 2, id: p.id, customer: p.customer, plan: p.plan, seats: p.seats, aud: p.aud as string[], entitlements,
      issuedAt: p.issuedAt as string, nbf: p.nbf as string, expires: p.expires as string, kid: p.kid, rid: (p.rid as string | undefined) ?? p.id,
      ...(p.trial === true ? { trial: true as const } : {}),
      ...(typeof p.org === "string" && p.org !== "" ? { org: p.org } : {}),
      ...(trialExtension ? { trialExtension } : {}),
      ...(typeof p.tenant === "string" ? { tenant: p.tenant } : {}),
    },
    issuedMs,
    expiresMs,
    nbfMs,
    grants: Object.entries(entitlements),
  };
}

function importKey(b64: string): KeyObject | null {
  try {
    return createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" });
  } catch {
    return null;
  }
}

export interface VerifyOptions {
  /** The component asking (cli, hub, brain, runner). A v2 token whose `aud` omits it is refused. v1 tokens carry no audience and pass. */
  audience?: string;
  /**
   * The organisation or hub tenant asking. A v2 token bound to another tenant is refused (`tenant-mismatch`). A token that
   * names no tenant passes with `binding: "unbound"`. Without this option the binding is reported but not compared.
   */
  tenant?: string;
}

/**
 * Check a token against the public keys and the clock. Never throws.
 * `keys` defaults to the production keys; tests pass their own.
 */
export function verifyLicense(token: string, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS, options: VerifyOptions = {}): LicenseVerdict {
  const testPubkey = typeof __ZERO_TEST_LICENSE_PUBKEY__ === "string" && __ZERO_TEST_LICENSE_PUBKEY__.length > 0 ? __ZERO_TEST_LICENSE_PUBKEY__ : "";
  const effectiveKeys: PublicKeys = keys === PRODUCTION_PUBLIC_KEYS && testPubkey
    ? { ...PRODUCTION_PUBLIC_KEYS, "test-e2e-1": testPubkey }
    : keys;
  if (typeof token !== "string" || token.trim() === "") return verdict({ state: "none", reason: "missing" });
  const parts = token.trim().split(".");
  if (parts.length !== 2) return invalid("malformed");
  const payloadBytes = decodeBase64Url(parts[0]);
  const signature = decodeBase64Url(parts[1]);
  if (!payloadBytes || !signature) return invalid("malformed");

  const parsed = parsePayload(payloadBytes);
  if (parsed === "unsupported-version") return invalid("unsupported-version");
  if (!parsed) return invalid("malformed");

  const keyText = Object.prototype.hasOwnProperty.call(effectiveKeys, parsed.payload.kid) ? effectiveKeys[parsed.payload.kid] : undefined;
  const key = keyText === undefined ? null : importKey(keyText);
  if (!key) return invalid("unknown-key");
  let genuine = false;
  try {
    genuine = verify(null, payloadBytes, key, signature);
  } catch {
    genuine = false;
  }
  if (!genuine) return invalid("bad-signature");

  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return invalid("invalid-payload");
  if (parsed.issuedMs > nowMs + CLOCK_SKEW_MS) return invalid("not-yet-valid");
  if (parsed.nbfMs !== null && parsed.nbfMs > nowMs + CLOCK_SKEW_MS) return invalid("not-yet-valid");
  if (parsed.payload.v === 2 && options.audience !== undefined && !parsed.payload.aud.includes(options.audience)) return invalid("audience-mismatch");
  if (parsed.payload.v === 2 && options.tenant !== undefined && parsed.payload.tenant !== undefined && parsed.payload.tenant !== options.tenant) return invalid("tenant-mismatch");

  const known = new Set<string>(ENTERPRISE_FEATURES);
  const entitlements: Record<string, EntitlementLimits> = {};
  const unknownFeatures: string[] = [];
  for (const [name, limits] of parsed.grants) {
    if (!known.has(name)) {
      if (!unknownFeatures.includes(name)) unknownFeatures.push(name);
    } else if (!(name in entitlements)) entitlements[name] = limits;
  }
  const features = Object.keys(entitlements) as EnterpriseFeature[];
  const graceEndMs = parsed.expiresMs + GRACE_DAYS * DAY_MS;
  const state: LicenseState = nowMs < parsed.expiresMs ? "valid" : nowMs < graceEndMs ? "grace" : "expired";
  return verdict({
    ok: state !== "expired",
    state,
    features,
    unknownFeatures,
    entitlements,
    expires: parsed.payload.expires,
    graceEndsAt: new Date(graceEndMs).toISOString(),
    payload: parsed.payload,
    binding: parsed.payload.v === 2 ? (parsed.payload.tenant !== undefined ? "bound" : "unbound") : null,
  });
}

export type LicenseSource = "env" | "file" | "none";

export interface LoadedLicense extends LicenseVerdict {
  source: LicenseSource;
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Read the license from `env` (ZERO_LICENSE, else the file named by ZERO_LICENSE_FILE) and verify it.
 * Nothing else is consulted. No key means the free behaviour.
 */
export function loadLicense(env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS, options: VerifyOptions = {}): LoadedLicense {
  const inline = env.ZERO_LICENSE?.trim();
  if (inline) return { ...verifyLicense(inline, now, keys, options), source: "env" };
  const file = env.ZERO_LICENSE_FILE?.trim();
  if (file) {
    let text: string;
    try {
      if (statSync(file).size > MAX_LICENSE_BYTES) return { ...invalid("unreadable"), source: "file" };
      text = readFileSync(file, "utf8");
    } catch {
      return { ...invalid("unreadable"), source: "file" };
    }
    return { ...verifyLicense(text, now, keys, options), source: "file" };
  }
  return { ...verdict({ state: "none", reason: "missing" }), source: "none" };
}

/**
 * How a feature behaves under the current license.
 * `full`: paid reads and writes. `read-only`: licensed but past grace; paid writes stop, reads,
 * export and verification keep working. `none`: not licensed.
 */
export type FeatureMode = "full" | "read-only" | "none";

export function featureMode(name: EnterpriseFeature, env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): FeatureMode {
  if (!(ENTERPRISE_FEATURES as readonly string[]).includes(name)) return "none";
  const lic = loadLicense(env, now, keys);
  if (!lic.features.includes(name)) return "none";
  return lic.ok ? "full" : "read-only";
}

/** True when paid writes for the feature are allowed (license valid or in grace). */
export function hasFeature(name: EnterpriseFeature, env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): boolean {
  return featureMode(name, env, now, keys) === "full";
}

/**
 * Limit `limit` of a granted entitlement, or undefined when the license grants no such limit.
 * Offline checkers treat it as a hard cap; the CLI shows a banner instead of stopping.
 */
export function entitlementLimit(lic: Pick<LicenseVerdict, "entitlements">, name: string, limit: string): number | undefined {
  const limits = Object.prototype.hasOwnProperty.call(lic.entitlements, name) ? lic.entitlements[name] : undefined;
  return limits !== undefined && Object.prototype.hasOwnProperty.call(limits, limit) ? limits[limit] : undefined;
}

const FEATURE_LABELS: Record<string, string> = Object.fromEntries(FEATURE_REGISTRY.map((f) => [f.name, f.label]));

/** User-facing message for a feature that is not available, or null when it is. */
export function requireFeature(name: EnterpriseFeature, env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): string | null {
  const label = FEATURE_LABELS[name] ?? name;
  const lic = loadLicense(env, now, keys);
  const mode = featureMode(name, env, now, keys);
  if (mode === "full") return null;
  if (mode === "read-only") {
    return `Your 0security enterprise license expired on ${lic.expires?.slice(0, 10)}. ${label[0].toUpperCase()}${label.slice(1)} is read-only until you renew. Your data stays readable and exportable. Renew at ${ENTERPRISE_URL}`;
  }
  if (lic.state === "invalid") {
    return `The 0security enterprise license is not valid (${lic.reason}). ${label[0].toUpperCase()}${label.slice(1)} needs a valid enterprise license. Get a key at ${ENTERPRISE_URL}`;
  }
  if (lic.state === "none") {
    return `${label[0].toUpperCase()}${label.slice(1)} needs an enterprise license. Get a key at ${ENTERPRISE_URL}, then set ZERO_LICENSE or ZERO_LICENSE_FILE.`;
  }
  return `Your 0security enterprise license does not include ${label}. Contact us at ${ENTERPRISE_URL}`;
}

export class EnterpriseLicenseError extends Error {
  readonly feature: EnterpriseFeature;
  constructor(feature: EnterpriseFeature, message: string) {
    super(message);
    this.name = "EnterpriseLicenseError";
    this.feature = feature;
  }
}

/** Throwing form of requireFeature. */
export function assertFeature(name: EnterpriseFeature, env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): void {
  const message = requireFeature(name, env, now, keys);
  if (message) throw new EnterpriseLicenseError(name, message);
}

export interface LicenseStatus {
  state: LicenseState;
  source: LicenseSource;
  customer: string | null;
  licenseId: string | null;
  seats: number | null;
  /** v2 tokens only. */
  plan: string | null;
  /** Revocation id (v2; for v1 the license id). */
  rid: string | null;
  /** True for a trial key. */
  trial: boolean;
  /** Organisation a trial key is bound to, when it names one. */
  org: string | null;
  /** Organisation or hub tenant the key is bound to (v2), or null. */
  tenant: string | null;
  /** `unbound` for a genuine v2 key issued before tenant binding (still valid until it expires). */
  binding: LicenseBinding;
  /** True when the trial carries its one 30-day extension. */
  trialExtended: boolean;
  features: EnterpriseFeature[];
  unknownFeatures: string[];
  issuedAt: string | null;
  expires: string | null;
  graceEndsAt: string | null;
  /** Whole days until expiry (negative once expired); null without a genuine license. */
  daysToExpiry: number | null;
  /** Days left rounded up, never below 0; null without a genuine license. A fresh 30-day key reads 30. */
  daysLeft: number | null;
  reason: LicenseFailure | null;
}

/** Diagnostics for `config get license` and the startup line. Contains no secret. */
export function licenseStatus(env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): LicenseStatus {
  const lic = loadLicense(env, now, keys);
  const expiresMs = lic.expires ? Date.parse(lic.expires) : null;
  return {
    state: lic.state,
    source: lic.source,
    customer: lic.payload?.customer ?? null,
    licenseId: lic.payload?.id ?? null,
    seats: lic.payload?.seats ?? null,
    plan: lic.payload?.v === 2 ? lic.payload.plan : null,
    rid: lic.payload ? (lic.payload.v === 2 ? lic.payload.rid : lic.payload.id) : null,
    trial: lic.payload?.v === 2 && lic.payload.trial === true,
    org: lic.payload?.v === 2 ? lic.payload.org ?? null : null,
    tenant: lic.payload?.v === 2 ? lic.payload.tenant ?? null : null,
    binding: lic.binding,
    trialExtended: lic.payload?.v === 2 && lic.payload.trialExtension !== undefined,
    features: lic.features,
    unknownFeatures: lic.unknownFeatures,
    issuedAt: lic.payload?.issuedAt ?? null,
    expires: lic.expires,
    graceEndsAt: lic.graceEndsAt,
    daysLeft: expiresMs === null ? null : Math.max(0, Math.ceil((expiresMs - now.getTime()) / DAY_MS)),
    daysToExpiry: expiresMs === null ? null : Math.floor((expiresMs - now.getTime()) / DAY_MS),
    reason: lic.reason,
  };
}

/** `trial, 12 days left` while valid; `trial, expired (grace)` and `trial, expired` after. Days round up, so a fresh key reads 30. */
function trialHeadline(status: LicenseStatus): string {
  if (status.state === "valid") {
    const left = status.daysLeft ?? 0;
    return `trial, ${left} ${left === 1 ? "day" : "days"} left`;
  }
  return status.state === "grace" ? "trial, expired (grace)" : "trial, expired";
}

/** Plain-text lines for the CLI and the startup log. */
export function formatLicenseStatus(status: LicenseStatus): string[] {
  if (status.state === "none") return ["License: none (free features only)", `Enterprise features need a key: ${ENTERPRISE_URL}`];
  if (status.state === "invalid") return [`License: not valid (${status.reason})`, `Get a key at ${ENTERPRISE_URL}`];
  const lines = [
    `License: ${status.trial ? trialHeadline(status) : status.state}`,
    `Customer: ${status.customer}`,
    ...(status.org ? [`Organisation: ${status.org}`] : []),
    ...(status.tenant ? [`Bound to: ${status.tenant}`] : []),
    `Seats: ${status.seats}`,
    ...(status.plan ? [`Plan: ${status.plan}`] : []),
    `Features: ${status.features.length ? status.features.join(", ") : "none"}`,
    `Expires: ${status.expires?.slice(0, 10)}`,
  ];
  if (status.trial && status.trialExtended) lines.push("Trial: extended once; no further extension.");
  if (status.binding === "unbound") lines.push(`Warning: ${UNBOUND_LICENSE_WARNING}`);
  if (status.state === "grace") lines.push(`Grace: paid features keep working until ${status.graceEndsAt?.slice(0, 10)}. Renew at ${ENTERPRISE_URL}`);
  if (status.state === "expired") lines.push(`Expired: paid writes are stopped. Reads, export and verification still work. Renew at ${ENTERPRISE_URL}`);
  return lines;
}

/**
 * Accounts the free edition holds in a team workspace, whatever the sign-in method. One constant: the free
 * tier size is an operator decision and changes here only (the docs say "up to 5 accounts" in prose).
 */
export const FREE_TEAM_SEATS: number = 5;

export interface TeamSeats {
  /** Accounts that may be active at once. */
  allowed: number;
  /** `license`: a genuine key with the `rbac` feature, in `valid` or `grace`, sets the number. `free`: anything else. */
  source: "license" | "free";
  /** License state behind the number. */
  state: LicenseState;
  /** ISO end of the grace period when the key is past expiry but still counted, else null. */
  graceEndsAt: string | null;
}

/**
 * How many team accounts the workspace may hold. With no key, an unreadable key, a key without `rbac`, or a key
 * past its grace period the free number applies. A genuine key for the CLI that grants `rbac` and is valid or in
 * grace allows its `seats` (the `seats` limit of the `rbac` entitlement when a v2 token sets one, else the token's
 * `seats`; never fewer than the free number). The token's `seats` is mandatory: a key without it does not verify, so
 * it grants nothing. This only limits creating or re-enabling accounts: nobody who already has an account is locked
 * out when the number goes down. The gate is open code, like `rbac`.
 */
export function teamSeats(env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): TeamSeats {
  const lic = loadLicense(env, now, keys, { audience: "cli" });
  if (lic.ok && lic.payload && lic.features.includes("rbac")) {
    const limit = entitlementLimit(lic, "rbac", "seats");
    return { allowed: Math.max(FREE_TEAM_SEATS, limit ?? lic.payload.seats), source: "license", state: lic.state, graceEndsAt: lic.state === "grace" ? lic.graceEndsAt : null };
  }
  return { allowed: FREE_TEAM_SEATS, source: "free", state: lic.state, graceEndsAt: null };
}

/** User-facing refusal for adding an account when `used` accounts already hold the seats, or null when there is room. */
export function seatDenial(used: number, seats: TeamSeats): string | null {
  if (used < seats.allowed) return null;
  if (seats.source === "license") {
    const grace = seats.state === "grace" ? ` Your license is in its grace period until ${seats.graceEndsAt?.slice(0, 10)}; renew it so the seats stay.` : "";
    return `This workspace has used all ${seats.allowed} ${seats.allowed === 1 ? "seat" : "seats"} of your 0security enterprise license. Ask for more seats at ${ENTERPRISE_URL}.${grace} Existing accounts keep working.`;
  }
  const cap = `up to ${FREE_TEAM_SEATS} ${FREE_TEAM_SEATS === 1 ? "account" : "accounts"}`;
  const lapsed = seats.state === "expired" ? " Your license has expired, so the free number applies; renew it to get your seats back." : seats.state === "invalid" ? " The license key set for this server is not valid, so the free number applies." : "";
  return `The free team server holds ${cap}. More accounts need an enterprise license that includes the \`rbac\` feature. See https://docs.0.security/server-mode/#free-and-paid for how to get a trial key, or ${ENTERPRISE_URL}.${lapsed} Existing accounts keep working.`;
}
