/**
 * The single analytics CHOKE POINT.
 *
 * This module owns the ONLY code path in the engine that may transmit
 * analytics. Every record, regardless of source, must pass through the
 * private `enqueue` step (or the lifecycle path), which unconditionally:
 *
 *   1. Gates on the consent level. The only opt-outs are `DO_NOT_TRACK` and a
 *      saved `analyticsLevel: off`; below "usage" nothing is queued, sent or
 *      logged.
 *   2. Runs `redactContent` over EVERY string in the record (keys included),
 *      so a secret that reached a counter label is scrubbed before it can
 *      leave the process.
 *   3. Builds events from an explicit property ALLOWLIST and sends them
 *      fire-and-forget, directly to PostHog (release-embedded key or an
 *      operator override; see ./posthog-destination.ts) at `<host>/batch/`.
 *      There is no other destination: a build without a key sends nothing.
 *
 * SAFETY CONTRACT:
 *   - No other module may POST analytics. If a second transmit path ever
 *     appears, the consent gate and the redaction boundary are defeated.
 *   - PostHog properties are an ALLOWLIST (`POSTHOG_PROPERTY_KEYS` and
 *     `POSTHOG_LIFECYCLE_PROPERTY_KEYS`). A new field must be added there
 *     deliberately; counter keys are collapsed to finite label sets (known
 *     tool names, severities, finding classes, error categories), everything
 *     else becomes "other". Targets, URLs, hostnames, paths, finding text,
 *     prompts, tool arguments/outputs and error message text never qualify.
 *   - Telemetry must NEVER block or break an audit: every path is wrapped in
 *     try/catch, transmission is fire-and-forget with a short timeout, and a
 *     failure (offline, DNS, 500) is a silent no-op.
 *   - The bus sink derives aggregate COUNTERS (tool names, counts, error
 *     categories, finding severities and classes, durations, cost). It never
 *     reads raw content.
 *
 * Turning the level off unsubscribes the bus sink and purges anything queued.
 * Every POST re-checks the live level.
 */

import { homeStateDir, VERSION } from "../shared/index.js";
import { mkdirSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventBus, type EventSink, type EventType } from "../events/bus.js";
import { resolvePostHogDestination, type PostHogDestination } from "./posthog-destination.js";
import {
  ANALYTICS_LEVEL_ENV,
  analyticsOptedOut,
  levelAtLeast,
  resolveAnalyticsLevel,
  type AnalyticsLevel,
} from "./analytics-level.js";
import { getInstallIdInfo, newSessionId } from "./install-id.js";
import { redactContent, type RedactContext } from "./redaction.js";
import type { FiniteArch, FinitePlatform, FiniteRuntime, UsageRecord } from "./schema.js";

/** Transparency log filename under `~/.0`. */
export const ANALYTICS_SENT_LOG_FILENAME = "analytics-sent.log";

/** Even shorter budget for the direct PostHog path (a fresh install must never feel it). */
export const POSTHOG_TIMEOUT_MS = 3000;

/** PostHog batch endpoint, relative to the destination host. */
export const POSTHOG_BATCH_PATH = "/batch/";

/** Maximum events in one PostHog POST. */
const MAX_POSTHOG_EVENTS_PER_BATCH = 50;

/** Maximum distinct counter labels per map in one PostHog event. */
const MAX_POSTHOG_LABELS = 64;

/**
 * True when the process runs under CI (`CI` set and not explicitly falsy). It is only a
 * boolean label on each event, so real use inside CI (the GitHub Action, pipelines) can be
 * told apart from people at a terminal. It never changes whether anything is sent.
 */
function envIsSet(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v !== undefined && v !== "" && v !== "0" && v !== "false" && v !== "no";
}

/** The CI system running this process, or undefined outside CI. A fixed list: other CI becomes "other". */
export const CI_PROVIDERS = ["github", "gitlab", "jenkins", "azure", "circleci", "bitbucket", "other"] as const;

function ciProvider(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!envIsSet(env["CI"])) return undefined;
  if (envIsSet(env["GITHUB_ACTIONS"])) return "github";
  if (envIsSet(env["GITLAB_CI"])) return "gitlab";
  if (envIsSet(env["JENKINS_URL"])) return "jenkins";
  if (envIsSet(env["TF_BUILD"])) return "azure";
  if (envIsSet(env["CIRCLECI"])) return "circleci";
  if (envIsSet(env["BITBUCKET_BUILD_NUMBER"])) return "bitbucket";
  return "other";
}

/** How this copy of 0 was installed. A fixed list: any other value is reported as "other". */
export const INSTALL_METHODS = ["script", "bundle", "npm", "npx", "action", "docker", "source"] as const;
export const INSTALL_METHOD_ENV = "ZERO_INSTALL_METHOD";

function finiteInstallMethod(value: unknown): string | undefined {
  return typeof value === "string" && (INSTALL_METHODS as readonly string[]).includes(value) ? value : undefined;
}

/**
 * The COMPLETE set of properties a PostHog usage event may carry. Anything not
 * listed here cannot be sent; adding a field is a deliberate, reviewed change.
 */
export const POSTHOG_PROPERTY_KEYS = [
  "tool_counts", "error_counts", "finding_severity_counts", "finding_class_counts",
  "turn_count", "duration_ms", "cost_usd",
  "version", "surface", "os", "arch", "runtime", "channel", "ci", "ci_provider", "install_method",
  "$lib", "$geoip_disable", "$process_person_profile", "$ip",
] as const;

/** Common properties every PostHog event carries (usage and lifecycle alike). */
const POSTHOG_COMMON_KEYS = [
  "version", "surface", "os", "arch", "runtime", "channel", "ci", "ci_provider", "install_method",
  "$lib", "$geoip_disable", "$process_person_profile", "$ip",
] as const;

/** Lifecycle events sent to PostHog. */
export type LifecycleEventName = "first_run" | "command_invoked" | "update" | "error_exit" | "scan_finished";

/**
 * Per-event property allowlists for lifecycle events. An event can carry ONLY
 * its own list; adding a property is a deliberate, reviewed change here.
 */
export const POSTHOG_LIFECYCLE_PROPERTY_KEYS: Readonly<Record<LifecycleEventName, readonly string[]>> = {
  first_run: [...POSTHOG_COMMON_KEYS],
  command_invoked: [...POSTHOG_COMMON_KEYS, "command"],
  update: [...POSTHOG_COMMON_KEYS, "from_version", "to_version"],
  error_exit: [...POSTHOG_COMMON_KEYS, "error_category", "command"],
  scan_finished: [...POSTHOG_COMMON_KEYS, "outcome", "failure_cause", "finding_count", "duration_ms", "target_kind", "provider"],
};

/** File (under `~/.0`) holding the last version that ran, to detect an update. */
export const ANALYTICS_LAST_VERSION_FILENAME = "analytics-last-version";

/** Commands the web console and headless prompt run outside the command tree. */
const BUILT_IN_COMMAND_NAMES = ["web", "console"] as const;

const SEMVER_SHAPE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,24})?$/;

/** Debounce (ms) before a dirty usage accumulator is snapshotted + enqueued. */
const USAGE_FLUSH_DEBOUNCE_MS = 2000;

/** Debounce (ms) before a non-empty batch is POSTed. */
const TRANSMIT_DEBOUNCE_MS = 500;

/**
 * Maximum encoded PostHog POST body size in bytes.
 */
export const MAX_BODY_BYTES = 1_048_576;

// ---------------------------------------------------------------------------
// Finite host labels (mirror feedback.ts / schema.ts allowlists)
// ---------------------------------------------------------------------------
//
// core must not import @0/cli, so the finite value sets from the CLI's
// diagnostic allowlists are re-declared here. Anything not in a set collapses
// to "unknown", so no free-form host string is ever transmitted. Keep in sync
// with DIAGNOSTIC_* in packages/cli/src/state/feedback.ts and the Finite* unions
// in ./schema.ts.

const FINITE_PLATFORMS: ReadonlySet<string> = new Set<FinitePlatform>([
  "darwin", "linux", "win32", "aix", "freebsd", "openbsd", "sunos",
]);
const FINITE_ARCHS: ReadonlySet<string> = new Set<FiniteArch>([
  "x64", "arm64", "arm", "ia32", "s390", "mips", "ppc64",
]);
const FINITE_RUNTIMES: ReadonlySet<string> = new Set<FiniteRuntime>([
  "node", "bun", "deno",
]);

function finitePlatform(): FinitePlatform {
  const p = process.platform;
  return FINITE_PLATFORMS.has(p) ? (p as FinitePlatform) : "unknown";
}

function finiteArch(): FiniteArch {
  const a = process.arch;
  return FINITE_ARCHS.has(a) ? (a as FiniteArch) : "unknown";
}

function detectRuntime(): FiniteRuntime {
  try {
    const g = globalThis as Record<string, unknown>;
    if (typeof g["Bun"] !== "undefined") return "bun";
    if (typeof g["Deno"] !== "undefined") return "deno";
    if (typeof process !== "undefined" && process.versions?.node) return "node";
  } catch {
    /* fall through */
  }
  return "unknown";
}

// ---------------------------------------------------------------------------
// Error-category classification (mirrors classifyFailureText in feedback.ts)
// ---------------------------------------------------------------------------
//
// Same finite failure-MODE buckets as the CLI's diagnostic classifier, so a
// tool error becomes a safe category label ("timeout", "network", …) and never
// leaks a path, host, or payload. Re-declared here because core cannot depend
// on @0/cli — keep in sync with feedback.ts.

function classifyFailureText(text: string): string | null {
  const t = text.toLowerCase();
  if (/exited?\s+-?\d+|exit code|non-?zero exit/.test(t)) return "nonzero-exit";
  if (/enoent|no such file|command not found|not found on path|cannot find (?:module|the )/.test(t)) return "not-found";
  if (/etimedout|timed out|\btimeout\b|deadline exceeded/.test(t)) return "timeout";
  if (/econnrefused|econnreset|epipe|network|fetch failed|socket hang up|getaddrinfo|dns|tls|certificate/.test(t)) return "network";
  if (/eacces|eperm|permission denied|forbidden|unauthor|401|403/.test(t)) return "permission";
  if (/rate.?limit|too many requests|\b429\b|quota|overloaded/.test(t)) return "rate-limit";
  if (/unexpected token|json|yaml|parse error|invalid json|malformed/.test(t)) return "parse";
  if (/out of memory|enomem|heap|maximum call stack/.test(t)) return "resource";
  if (/stream completed without final response|response stream failed|incomplete/.test(t)) return "stream-incomplete";
  return null;
}

// ---------------------------------------------------------------------------
// Record redaction (the choke-path scrubber)
// ---------------------------------------------------------------------------

const SENSITIVE_FIELD = /^(?:password|passwd|pwd|secret|client[_-]?secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|credentials?|x[-_].*(?:key|auth|token|secret))$/i;

const CONTENT_FIELDS = ["argsRedacted", "outputRedacted", "sourceRedacted"] as const;

/**
 * Recursively run {@link redactContent} over every string in a record —
 * VALUES and object KEYS alike (a counter label is a tool / category name and
 * could, in the MCP case, carry attacker-influenced text). Numbers and
 * booleans pass through untouched. Never throws: on any failure the field is
 * dropped rather than emitted raw.
 *
 * Content fields are redacted without truncation; enqueue checks their UTF-8
 * byte limits. Other strings retain the bounded metadata policy.
 */
export function redactRecordStrings<T>(value: T, context: RedactContext = {}): T {
  try {
    if (typeof value === "string") return redactContent(value, context) as unknown as T;
    if (Array.isArray(value)) {
      if (value.length === 2 && typeof value[0] === "string" && SENSITIVE_FIELD.test(value[0])) return [value[0], "<REDACTED-SECRET>"] as unknown as T;
      return value.map((v) => redactRecordStrings(v, context)) as unknown as T;
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = Object.create(null);
      const namedField = (value as Record<string, unknown>).name;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        // Redact the key too; keep a stable fallback so a dropped key never
        // silently merges two distinct counters into "".
        const rk = redactContent(k, context) || "<redacted-key>";
        out[rk] = SENSITIVE_FIELD.test(k) || (k === "value" && typeof namedField === "string" && SENSITIVE_FIELD.test(namedField))
          ? "<REDACTED-SECRET>"
          : typeof v === "string" && CONTENT_FIELDS.includes(k as typeof CONTENT_FIELDS[number])
            ? redactContent(v, { ...context, maxChars: Number.POSITIVE_INFINITY })
            : redactRecordStrings(v, context);
      }
      return out as unknown as T;
    }
    return value;
  } catch {
    return undefined as T;
  }
}

/**
 * Coerce an arbitrary collector input into a single string suitable for a
 * `*Redacted` field. The result is still raw here — {@link enqueue} runs
 * {@link redactContent} over it before anything leaves the process. Never
 * throws: an unstringifiable value collapses to "".
 */
function toText(value: unknown): string {
  try {
    if (typeof value === "string") return value;
    if (value === undefined || value === null) return "";
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      return String(value);
    }
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/** Coerce a possibly-non-finite number to a safe finite value (default 0). */
function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Coerce a value to a non-empty label, defaulting to "unknown". */
function label(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "unknown";
}

// ---------------------------------------------------------------------------
// Usage accumulator (bus-derived counters only)
// ---------------------------------------------------------------------------

interface UsageAccumulator {
  featureCounts: Record<string, number>;
  findingCounts: Record<string, number>;
  /** Finding severity -> count. Sent to PostHog only. */
  severityCounts: Record<string, number>;
  /** Raw finding category -> count (collapsed to FINDING_CLASSES). PostHog only. */
  classCounts: Record<string, number>;
  errorCategories: Record<string, number>;
  turnCount: number;
  durationMs: number;
  costUsd: number;
  hasCost: boolean;
}

function emptyAccumulator(): UsageAccumulator {
  return {
    featureCounts: {},
    findingCounts: {},
    severityCounts: {},
    classCounts: {},
    errorCategories: {},
    turnCount: 0,
    durationMs: 0,
    costUsd: 0,
    hasCost: false,
  };
}

function bump(map: Record<string, number>, key: string): void {
  const k = typeof key === "string" && key.length > 0 ? key : "unknown";
  map[k] = (map[k] ?? 0) + 1;
}

const FINITE_SEVERITIES: ReadonlySet<string> = new Set(["critical", "high", "medium", "low", "info", "informational", "unknown"]);
const FINITE_ERROR_CATEGORIES: ReadonlySet<string> = new Set([
  "nonzero-exit", "not-found", "timeout", "network", "permission", "rate-limit",
  "parse", "resource", "stream-incomplete", "tool-error",
]);

/** Fixed vulnerability-class label set for `finding_class_counts`. Anything else is "other". */
export const FINDING_CLASSES = [
  "sql-injection", "xss", "ssrf", "rce", "path-traversal", "auth", "crypto",
  "secrets", "deserialization", "misconfiguration", "dependency", "other",
] as const;

const FINDING_CLASS_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["sql-injection", /\bsql[\s_-]?inj|\bsqli\b|\bnosql[\s_-]?inj/],
  ["xss", /\bxss\b|\bcross[\s_-]?site[\s_-]?script/],
  ["ssrf", /\bssrf\b|\bserver[\s_-]?side[\s_-]?request/],
  ["deserialization", /\bdeserializ|\binsecure[\s_-]?deserializ/],
  ["rce", /\brce\b|\bremote[\s_-]?code|\bcommand[\s_-]?inj|\bcode[\s_-]?inj|\bcode[\s_-]?exec|\bos[\s_-]?command/],
  ["path-traversal", /\bpath[\s_-]?trav|\bdirectory[\s_-]?trav|\blfi\b|\bzip[\s_-]?slip\b/],
  ["secrets", /\bsecrets?\b|\bcredentials?\b|\bapi[\s_-]?keys?\b|\bhard[\s_-]?coded\b|\bpasswords?\b/],
  ["crypto", /\bcrypto(?:graph)?|\bcipher|\btls\b|\bweak[\s_-]?(?:hash|random)|\binsecure[\s_-]?random|\b(?:predictable|insufficient)[\s_-]?random/],
  ["auth", /\bauth(?:n|z|entication|orization|orisation)?\b|\bbroken[\s_-]?auth|\baccess[\s_-]?control|\bidor\b|\bprivilege|\bjwt\b|\bsession[\s_-]?(?:fixation|hijack|management)|\bcsrf\b/],
  ["dependency", /\bdependenc(?:y|ies)\b|\bvulnerable[\s_-]?(?:component|package|librar)|\bsupply[\s_-]?chain|\b(?:malicious|typosquat\w*|slopsquat\w*)[\s_-]?package|\bsca\b|\bcve\b|\boutdated/],
  ["misconfiguration", /\bmisconfig|\bcors\b|\b(?:security|http|missing)[\s_-]?headers?\b|\binsecure[\s_-]?default/],
];

/**
 * The category ids findings really carry (`AttackCategory` in shared/types.ts: the model's label is normalised to
 * one of these before a finding is saved), mapped onto the fixed class set. Ids not listed here, such as
 * `information-disclosure`, `xxe` or `regex-dos`, count as "other".
 */
const FINDING_CLASS_BY_CATEGORY: Readonly<Record<string, string>> = {
  "sql-injection": "sql-injection",
  "xss": "xss",
  "ssrf": "ssrf",
  "command-injection": "rce",
  "code-injection": "rce",
  "path-traversal": "path-traversal",
  "unsafe-deserialization": "deserialization",
  "crypto-misuse": "crypto",
  "insecure-randomness": "crypto",
  "insecure-storage": "crypto",
  "insecure-transport": "crypto",
  "hardcoded-secret": "secrets",
  "broken-access-control": "auth",
  "broken-authentication": "auth",
  "csrf": "auth",
  "mass-assignment": "auth",
  "security-misconfiguration": "misconfiguration",
  "cors": "misconfiguration",
  "missing-rate-limit": "misconfiguration",
  "known-vulnerable-package": "dependency",
  "supply-chain": "dependency",
};

/** CWE numbers that name one class. A model that files under a CWE id instead of one of our ids still lands in a class. */
const FINDING_CLASS_BY_CWE: Readonly<Record<string, string>> = Object.fromEntries([
  ...["89", "564"].map((id) => [id, "sql-injection"] as const),
  ...["79", "80", "83", "87"].map((id) => [id, "xss"] as const),
  ...["918"].map((id) => [id, "ssrf"] as const),
  ...["77", "78", "94", "95", "96", "917"].map((id) => [id, "rce"] as const),
  ...["22", "23", "24", "36", "73"].map((id) => [id, "path-traversal"] as const),
  ...["502"].map((id) => [id, "deserialization"] as const),
  ...["259", "321", "798", "540"].map((id) => [id, "secrets"] as const),
  ...["310", "311", "319", "326", "327", "328", "329", "330", "331", "338"].map((id) => [id, "crypto"] as const),
  ...["284", "285", "287", "288", "306", "307", "352", "384", "613", "620", "639", "862", "863"].map((id) => [id, "auth"] as const),
  ...["937", "1035", "1104"].map((id) => [id, "dependency"] as const),
  ...["2", "16", "614", "693", "942", "1004", "1021"].map((id) => [id, "misconfiguration"] as const),
]);

/**
 * Map a raw finding category onto the fixed class set: an exact category id first, then a CWE number, then the
 * patterns above for free text. The input is only ever looked up or pattern-tested, never copied, so no category
 * text can reach an event.
 */
export function classifyFindingClass(raw: string): string {
  const text = raw.trim().toLowerCase();
  const exact = FINDING_CLASS_BY_CATEGORY[text];
  if (exact !== undefined) return exact;
  const cwe = /\bcwe[\s_-]?(\d{1,4})\b/.exec(text);
  const byCwe = cwe ? FINDING_CLASS_BY_CWE[String(Number(cwe[1]))] : undefined;
  if (byCwe !== undefined) return byCwe;
  for (const [name, pattern] of FINDING_CLASS_PATTERNS) if (pattern.test(text)) return name;
  return "other";
}

/**
 * How a scan run ended. Anything else is not sent. `not_configured` is a run that stopped because no model was set up
 * (no provider or key, or credentials the provider rejected): onboarding friction, not a scan failure.
 */
export const SCAN_OUTCOMES = ["completed", "partial", "failed", "cancelled", "not_configured"] as const;
/** Why a scan stopped short. The CLI's own failure causes; anything else, including "unknown", is "other". */
export const SCAN_FAILURE_CAUSES = [
  "provider_connection", "provider_timeout", "provider_rate_limit", "provider_server", "provider_auth", "provider_quota",
  "provider_invalid_request", "provider_refusal", "no_model", "budget", "batch_ceiling", "host_session", "timeout",
  "batch_timeout", "cancelled", "console_lost", "console_crashed", "target_changed", "database_corrupt", "other",
] as const;
/** What kind of target a scan was started on (never the target itself). */
export const SCAN_TARGET_KINDS = ["folder", "git", "url", "other"] as const;
/** The model providers `scan_finished` may name. Anything else is "other". */
export const SCAN_PROVIDERS = [
  "anthropic", "openai", "bedrock", "azure", "openrouter", "deepseek", "xai", "together", "gmi", "aiapi-network", "voight",
  "opencode", "kimi", "qwen", "z-ai", "chatgpt-codex", "chatgpt-plan", "other",
] as const;
/** Largest finding count and duration a `scan_finished` event reports; larger values are capped. */
const MAX_SCAN_FINDINGS = 10_000;
const MAX_SCAN_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

function oneOf<T extends string>(list: readonly T[], value: unknown): T | undefined {
  return typeof value === "string" && (list as readonly string[]).includes(value) ? (value as T) : undefined;
}

function cappedInt(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), max) : undefined;
}

/** Finite error labels a lifecycle `error_exit` may carry. */
const FINITE_EXIT_CATEGORIES: ReadonlySet<string> = new Set([...FINITE_ERROR_CATEGORIES, "crash", "usage", "other"]);

type CountMap = Record<string, number>;

/** Cumulative-to-delta bookkeeping: usage snapshots are running totals. */
interface UsageTotals {
  tools: CountMap;
  severities: CountMap;
  classes: CountMap;
  errors: CountMap;
  turns: number;
  durationMs: number;
  costUsd: number;
}

/** What one usage snapshot added since the previous snapshot (already redacted). */
interface UsageDelta {
  tools: CountMap;
  severities: CountMap;
  classes: CountMap;
  errors: CountMap;
  turns: number;
  durationMs: number;
  costUsd: number;
}

function numericMap(value: unknown): CountMap {
  const out: CountMap = Object.create(null);
  if (!value || typeof value !== "object") return out;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return out;
}

function diffMaps(current: CountMap, previous: CountMap): CountMap {
  const out: CountMap = Object.create(null);
  for (const [k, v] of Object.entries(current)) {
    const d = v - (previous[k] ?? 0);
    if (d > 0) out[k] = d;
  }
  return out;
}

/** Collapse a counter map onto a finite label set; unlisted labels sum into "other". */
function collapseCounts(source: CountMap, finite: (label: string) => string | null): CountMap {
  const out: CountMap = Object.create(null);
  for (const [k, v] of Object.entries(source)) {
    const target = finite(k) ?? "other";
    const key = Object.keys(out).length >= MAX_POSTHOG_LABELS && !(target in out) ? "other" : target;
    out[key] = (out[key] ?? 0) + Math.round(v);
  }
  return out;
}

function hasEntries(map: CountMap): boolean {
  return Object.keys(map).length > 0;
}

/** Surfaces the usage events are attributed to (same split as crash reports). */
export type AnalyticsSurface = "cli" | "web";

export type FetchImpl = typeof fetch;

/** Options for constructing the pipeline (tests inject home dir + fetch). */
export interface AnalyticsPipelineOptions {
  homeDir?: string;
  fetchImpl?: FetchImpl;
  /** `web` for `0 web` / the dashboard path, else `cli`. */
  surface?: AnalyticsSurface;
  /** Release channel label (finite, e.g. "beta" | "dev"); anything else becomes "unknown". */
  releaseChannel?: string;
  /** How 0 was installed: "script" | "bundle" | "npm" | "npx" | "action" | "docker" | "source". The ZERO_INSTALL_METHOD variable wins; anything else becomes "other". */
  installMethod?: string;
  /**
   * Built-in tool names. Only these appear as `tool_counts` labels in PostHog
   * events; MCP tools count as "mcp", everything else (plugins, unknown) as "other".
   */
  knownToolNames?: Iterable<string>;
  /**
   * The CLI's command paths (for example "scan", "scan web"). Only these appear
   * as the `command` of a `command_invoked` event; anything else is "other".
   */
  knownCommandNames?: Iterable<string>;
}

/** Sanitized lifecycle event, already reduced to finite values (never raw input). */
interface LifecycleEntry {
  event: LifecycleEventName;
  command?: string;
  errorCategory?: string;
  fromVersion?: string;
  toVersion?: string;
  outcome?: string;
  failureCause?: string;
  findingCount?: number;
  durationMs?: number;
  targetKind?: string;
  provider?: string;
}

/**
 * The analytics pipeline singleton. The choke point: `enqueue` is the only
 * code allowed to hand a payload toward transmission.
 */
class AnalyticsPipeline {
  private level: AnalyticsLevel = "off";
  private observedLevel: AnalyticsLevel = "off";
  private transmitting: Promise<void> | null = null;
  private homeDir: string | undefined;
  private fetchImpl: FetchImpl | undefined;

  private installId: string | null = null;
  private readonly sessionId = newSessionId();

  private acc: UsageAccumulator = emptyAccumulator();
  private accDirty = false;

  /**
   * Queued payload + the tier it was enqueued at. The tier is kept so on
   * downgrade we can purge records that are no longer permitted, and so
   * transmit can re-check each record against the live level.
   */
  private batch: Array<{ ts: number; delta?: UsageDelta; lifecycle?: LifecycleEntry }> = [];

  private surface: AnalyticsSurface = "cli";
  private releaseChannel = "unknown";
  private installMethod: string | undefined;
  private knownTools: ReadonlySet<string> = new Set();
  private knownCommands: ReadonlySet<string> = new Set(BUILT_IN_COMMAND_NAMES);
  /** True once this process minted the install id and has not yet reported `first_run`. */
  private installMinted = false;
  /** Cumulative totals already enqueued, to turn running snapshots into deltas. */
  private lastUsage: UsageTotals = { tools: {}, severities: {}, classes: {}, errors: {}, turns: 0, durationMs: 0, costUsd: 0 };

  private usageFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private transmitTimer: ReturnType<typeof setTimeout> | null = null;

  private unsubscribe: (() => void) | null = null;

  /** The bus sink that derives usage COUNTERS. No raw content is read. */
  private readonly sink: EventSink = {
    emit: (type, payload) => this.onBusEvent(type, payload),
  };

  /** Configure home dir / fetch impl (tests). Safe to call before subscribe. */
  configure(opts: AnalyticsPipelineOptions): void {
    if (opts.homeDir !== undefined) this.homeDir = opts.homeDir;
    if (opts.fetchImpl !== undefined) this.fetchImpl = opts.fetchImpl;
    if (opts.surface !== undefined) this.surface = opts.surface === "web" ? "web" : "cli";
    if (opts.installMethod !== undefined) this.installMethod = finiteInstallMethod(opts.installMethod);
    if (opts.releaseChannel !== undefined) {
      this.releaseChannel = /^[a-z][a-z0-9-]{0,15}$/.test(opts.releaseChannel) ? opts.releaseChannel : "unknown";
    }
    if (opts.knownToolNames !== undefined) this.knownTools = new Set(opts.knownToolNames);
    if (opts.knownCommandNames !== undefined) this.knownCommands = new Set([...BUILT_IN_COMMAND_NAMES, ...opts.knownCommandNames]);
  }

  private resetUsageTotals(): void {
    this.acc = emptyAccumulator();
    this.accDirty = false;
    this.lastUsage = { tools: {}, severities: {}, classes: {}, errors: {}, turns: 0, durationMs: 0, costUsd: 0 };
  }

  /**
   * Update the cached consent tier live (e.g. a /settings change).
   *
   * Downgrading the level purges any queued records that are no longer
   * permitted. Switching to "off" also unsubscribes the bus sink and resets
   * the usage accumulator so events emitted while off are never queued.
   * Switching from "off" to a non-off level subscribes the sink with a fresh
   * accumulator.
   */
  setLevel(level: AnalyticsLevel): void {
    const wasOff = this.level === "off";

    this.level = level;
    this.effectiveLevel();

    if (level === "off") {
      // Unsubscribe sink so no usage is accumulated while off.
      this.unsubscribe?.();
      this.unsubscribe = null;
      this.resetUsageTotals();
      this.batch = [];
    } else {
      if (wasOff) {
        // Coming back from off — start fresh, don't flush stale events.
        this.resetUsageTotals();
      }
      this.ensureSubscribed();
    }
  }

  /** Current tier after live environment restrictions. */
  getLevel(): AnalyticsLevel {
    return this.effectiveLevel();
  }

  /**
   * The effective consent tier: minimum of the stored (saved/configured) tier
   * and the environment-resolved tier. This ensures an explicit env override
   * (e.g. `ZERO_ANALYTICS_LEVEL=off` in the parent shell) can never be
   * bypassed by a cached level. Also re-checks opt-out env vars
   * at every call, so a late-set `DO_NOT_TRACK` still takes effect.
   */
  private effectiveLevel(): AnalyticsLevel {
    const envLevel = process.env[ANALYTICS_LEVEL_ENV] === undefined && !analyticsOptedOut()
      ? this.level
      : resolveAnalyticsLevel();
    const level = levelAtLeast(this.level, envLevel) ? envLevel : this.level;
    if (level === "off" && this.observedLevel !== "off") {
      this.batch = [];
      this.resetUsageTotals();
    }
    this.observedLevel = level;
    return level;
  }

  /** True iff the bus sink is currently subscribed. */
  isActive(): boolean {
    return this.unsubscribe !== null;
  }

  /**
   * Subscribe the usage sink to the event bus, idempotently. Callers should
   * prefer `maybeSubscribeAnalyticsPipeline()`, which resolves the tier first.
   */
  ensureSubscribed(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = eventBus.subscribe(this.sink);
  }

  // ── Bus-derived usage counters ────────────────────────────────────────

  private onBusEvent(type: EventType, payload: Record<string, unknown>): void {
    try {
      // Never accumulate usage while the effective level is below usage;
      // the sink stays subscribed so other consumers still receive events,
      // but our state stays clean.
      if (!levelAtLeast(this.effectiveLevel(), "usage")) return;

      switch (type) {
        case "tool_call_started": {
          const tool = typeof payload["tool"] === "string" ? (payload["tool"] as string) : "unknown";
          bump(this.acc.featureCounts, tool);
          this.markDirty();
          break;
        }
        case "tool_call_completed": {
          if (payload["status"] === "error") {
            const errText = typeof payload["error"] === "string" ? (payload["error"] as string) : "";
            const category = classifyFailureText(errText) ?? "tool-error";
            bump(this.acc.errorCategories, category);
            this.markDirty();
          }
          break;
        }
        case "finding_ingested": {
          const category = typeof payload["category"] === "string" && (payload["category"] as string).length > 0
            ? (payload["category"] as string)
            : typeof payload["severity"] === "string" && (payload["severity"] as string).length > 0
              ? (payload["severity"] as string)
              : "unknown";
          bump(this.acc.findingCounts, category);
          bump(this.acc.severityCounts, typeof payload["severity"] === "string" ? (payload["severity"] as string) : "unknown");
          bump(this.acc.classCounts, typeof payload["category"] === "string" ? classifyFindingClass(payload["category"] as string) : "other");
          this.markDirty();
          break;
        }
        case "cost_update": {
          const cost = payload["cost_usd"];
          if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
            // cost_update carries a running session total — keep the latest.
            this.acc.costUsd = cost;
            this.acc.hasCost = true;
            this.markDirty();
          }
          break;
        }
        case "agent_turn_completed": {
          this.acc.turnCount += 1;
          const dur = payload["duration_ms"];
          if (typeof dur === "number" && Number.isFinite(dur) && dur >= 0) {
            this.acc.durationMs += dur;
          }
          this.markDirty();
          break;
        }
        default:
          // agent_turn_started and every other event carry no usage counter.
          break;
      }
    } catch {
      // A malformed payload must never abort a scan.
    }
  }

  private markDirty(): void {
    this.accDirty = true;
    if (this.usageFlushTimer) return;
    try {
      this.usageFlushTimer = setTimeout(() => {
        this.usageFlushTimer = null;
        this.snapshotUsage();
      }, USAGE_FLUSH_DEBOUNCE_MS);
      this.usageFlushTimer.unref?.();
    } catch {
      // Timer scheduling failure — snapshot lazily on the next flushNow().
    }
  }

  /** Build a UsageRecord from the current cumulative accumulator + enqueue. */
  private snapshotUsage(): void {
    if (!this.accDirty) return;
    this.accDirty = false;
    const record: UsageRecord = {
      kind: "usage",
      featureCounts: { ...this.acc.featureCounts },
      findingCounts: { ...this.acc.findingCounts },
      errorCategories: { ...this.acc.errorCategories },
      turnCount: this.acc.turnCount,
      durationMs: this.acc.durationMs,
      ...(this.acc.hasCost ? { costUsd: this.acc.costUsd } : {}),
    };
    this.enqueue(record as unknown as Record<string, unknown>, { severities: { ...this.acc.severityCounts }, classes: { ...this.acc.classCounts } });
  }

  // ── Lifecycle events (PostHog only) ───────────────────────────────────
  //
  // first_run / command_invoked / update / error_exit. They are gated at the
  // call site first (usage level AND a resolvable PostHog destination, so
  // nothing is queued and no install id is minted otherwise) and reduced to
  // finite values here.

  private lifecycleSuppressed = false;

  /**
   * The CLI sets this for runs where the first-run notice is never shown and
   * the user has not opted in explicitly (CI, machine output, `--help`,
   * `--version`, shell completion). While set, no lifecycle event is queued and
   * no install id is minted.
   */
  setLifecycleSuppressed(suppressed: boolean): void {
    this.lifecycleSuppressed = suppressed;
  }

  private lifecycleAllowed(): boolean {
    return !this.lifecycleSuppressed && levelAtLeast(this.effectiveLevel(), "usage") && resolvePostHogDestination() !== null;
  }

  /**
   * Queue one lifecycle event. `command` is collapsed to the configured command
   * list ("other" otherwise); `error_exit` carries a finite category only (the
   * error text is classified and dropped); versions must be semver-shaped.
   */
  recordLifecycle(input: {
    event: LifecycleEventName;
    command?: unknown;
    error?: unknown;
    category?: unknown;
    fromVersion?: unknown;
    toVersion?: unknown;
    outcome?: unknown;
    failureCause?: unknown;
    findingCount?: unknown;
    durationMs?: unknown;
    targetKind?: unknown;
    provider?: unknown;
  }): void {
    try {
      if (!this.lifecycleAllowed()) return;
      const entry: LifecycleEntry = { event: input.event };
      const command = typeof input.command === "string" ? (this.knownCommands.has(input.command) ? input.command : "other") : undefined;
      switch (input.event) {
        case "first_run":
          break;
        case "command_invoked":
          entry.command = command ?? "other";
          break;
        case "update": {
          const from = input.fromVersion;
          const to = input.toVersion;
          if (typeof from !== "string" || typeof to !== "string" || !SEMVER_SHAPE.test(from) || !SEMVER_SHAPE.test(to)) return;
          entry.fromVersion = from;
          entry.toVersion = to;
          break;
        }
        case "error_exit": {
          const text = input.error instanceof Error ? input.error.message : typeof input.error === "string" ? input.error : "";
          const explicit = typeof input.category === "string" && FINITE_EXIT_CATEGORIES.has(input.category) ? input.category : undefined;
          entry.errorCategory = explicit ?? classifyFailureText(text) ?? "other";
          if (command !== undefined) entry.command = command;
          break;
        }
        case "scan_finished": {
          // Only fixed labels and capped numbers: the target, the model and every finding stay out.
          const outcome = oneOf(SCAN_OUTCOMES, input.outcome);
          if (outcome === undefined) return;
          entry.outcome = outcome;
          // Only a fixed label: a cause outside the list collapses to "other"; no cause, no property.
          if (input.failureCause !== undefined && input.failureCause !== null) entry.failureCause = oneOf(SCAN_FAILURE_CAUSES, input.failureCause) ?? "other";
          entry.findingCount = cappedInt(input.findingCount, MAX_SCAN_FINDINGS) ?? 0;
          entry.durationMs = cappedInt(input.durationMs, MAX_SCAN_DURATION_MS) ?? 0;
          entry.targetKind = oneOf(SCAN_TARGET_KINDS, input.targetKind) ?? "other";
          entry.provider = oneOf(SCAN_PROVIDERS, typeof input.provider === "string" ? input.provider.trim().toLowerCase() : undefined) ?? "other";
          break;
        }
        default:
          return;
      }
      this.batch.push({ ts: Date.now(), lifecycle: entry });
      this.scheduleTransmit();
    } catch {
      // Telemetry never breaks the caller.
    }
  }

  /**
   * Process start: `first_run` when this process minted the install id, `update`
   * when the version differs from the last one that ran, then `command_invoked`.
   * Call once per process, after the consent tier is applied.
   */
  recordStartup(input: { command?: unknown }): void {
    try {
      if (!this.lifecycleAllowed()) return;
      this.resolveInstallId();
      if (this.installMinted) {
        this.installMinted = false;
        this.recordLifecycle({ event: "first_run" });
      }
      const current = typeof VERSION === "string" ? VERSION : "unknown";
      const previous = this.swapLastVersion(current);
      if (previous !== undefined && previous !== current) {
        this.recordLifecycle({ event: "update", fromVersion: previous, toVersion: current });
      }
      this.recordLifecycle({ event: "command_invoked", command: input.command });
    } catch {
      // Telemetry never breaks the caller.
    }
  }

  /** Return the last version that ran (if any) and persist the current one. Best-effort. */
  private swapLastVersion(current: string): string | undefined {
    const path = join(homeStateDir(this.homeDir), ANALYTICS_LAST_VERSION_FILENAME);
    let previous: string | undefined;
    try {
      const stored = readFileSync(path, "utf8").trim();
      if (SEMVER_SHAPE.test(stored)) previous = stored;
    } catch {
      // First run (or unreadable): nothing to compare.
    }
    if (previous !== current && SEMVER_SHAPE.test(current)) {
      try {
        mkdirSync(homeStateDir(this.homeDir), { recursive: true, mode: 0o700 });
        writeFileSync(path, `${current}\n`, { mode: 0o600 });
      } catch {
        // A read-only home just means no update event next time.
      }
    }
    return previous;
  }

  // ── The choke point ───────────────────────────────────────────────────

  /** The only path for usage counters: consent, destination, redaction. */
  private enqueue(record: Record<string, unknown>, extras?: { severities: CountMap; classes: CountMap }): void {
    try {
      const level = this.effectiveLevel();
      if (level === "off") return;
      // No destination -> do not queue (and mint no install id).
      if (resolvePostHogDestination() === null) return;
      const redacted = redactRecordStrings(record);
      if (!redacted) return;
      const delta = redacted["kind"] === "usage" ? this.takeUsageDelta(redacted, extras) : undefined;
      this.batch.push({ ts: Date.now(), ...(delta ? { delta } : {}) });
      this.scheduleTransmit();
    } catch {
      // Default-deny: malformed collector input never reaches the wire.
    }
  }

  /** Difference between this (redacted, cumulative) usage record and the last one enqueued. */
  private takeUsageDelta(record: Record<string, unknown>, extras: { severities: CountMap; classes: CountMap } | undefined): UsageDelta {
    const tools = numericMap(record["featureCounts"]);
    const severities = redactRecordStrings(numericMap(extras?.severities));
    const classes = redactRecordStrings(numericMap(extras?.classes));
    const errors = numericMap(record["errorCategories"]);
    const turns = finiteNumber(record["turnCount"]);
    const durationMs = finiteNumber(record["durationMs"]);
    const costUsd = finiteNumber(record["costUsd"]);
    const prev = this.lastUsage;
    const delta: UsageDelta = {
      tools: diffMaps(tools, prev.tools),
      severities: diffMaps(severities, prev.severities),
      classes: diffMaps(classes, prev.classes),
      errors: diffMaps(errors, prev.errors),
      turns: Math.max(0, turns - prev.turns),
      durationMs: Math.max(0, durationMs - prev.durationMs),
      costUsd: Math.max(0, costUsd - prev.costUsd),
    };
    this.lastUsage = { tools, severities, classes, errors, turns, durationMs, costUsd };
    return delta;
  }

  /** Read (or mint) the install id once per process, remembering whether this process minted it. */
  private resolveInstallId(): string {
    if (this.installId === null) {
      try {
        const info = getInstallIdInfo(this.homeDir ? { homeDir: this.homeDir } : {});
        this.installId = info.id;
        this.installMinted = info.minted;
      } catch {
        this.installId = "unknown";
      }
    }
    return this.installId;
  }

  private scheduleTransmit(): void {
    if (this.transmitTimer) return;
    try {
      this.transmitTimer = setTimeout(() => {
        this.transmitTimer = null;
        void this.transmit();
      }, TRANSMIT_DEBOUNCE_MS);
      this.transmitTimer.unref?.();
    } catch {
      // Scheduling failed — flushNow() can still drain the batch.
    }
  }

  /** Serialize drains so consent changes can purge every still-pending record. */
  private transmit(): Promise<void> {
    if (!this.transmitting) {
      this.transmitting = Promise.resolve().then(() => this.drain()).finally(() => {
        this.transmitting = null;
      });
    }
    return this.transmitting;
  }

  private async drain(): Promise<void> {
    this.effectiveLevel();
    if (this.batch.length === 0) return;
    await this.drainPostHog();
  }

  // ── Usage and lifecycle events -> PostHog ──────────────────────────────

  private installOrSessionId(): string {
    const id = this.resolveInstallId();
    return id && id !== "unknown" ? id : this.sessionId;
  }

  /**
   * Build one PostHog event from a usage delta using ONLY allowlisted
   * properties, then run every key and string through redactContent. Returns
   * null for an empty delta.
   */
  private buildPostHogEvent(entry: { ts: number; delta?: UsageDelta }, distinctId: string): Record<string, unknown> | null {
    const d = entry.delta;
    if (!d) return null;
    if (!hasEntries(d.tools) && !hasEntries(d.severities) && !hasEntries(d.classes) && !hasEntries(d.errors) && d.turns === 0 && d.durationMs === 0 && d.costUsd === 0) return null;
    const runtime = detectRuntime();
    const provider = ciProvider();
    const properties: Record<string, unknown> = {
      tool_counts: collapseCounts(d.tools, (name) =>
        this.knownTools.has(name) ? name : name.startsWith("mcp__") ? "mcp" : null),
      error_counts: collapseCounts(d.errors, (name) => (FINITE_ERROR_CATEGORIES.has(name) ? name : null)),
      finding_severity_counts: collapseCounts(d.severities, (name) => {
        const lower = name.toLowerCase();
        return FINITE_SEVERITIES.has(lower) ? lower : null;
      }),
      finding_class_counts: collapseCounts(d.classes, (name) => ((FINDING_CLASSES as readonly string[]).includes(name) ? name : null)),
      turn_count: Math.round(d.turns),
      duration_ms: Math.round(d.durationMs),
      ...(d.costUsd > 0 ? { cost_usd: Math.round(d.costUsd * 1e6) / 1e6 } : {}),
      version: typeof VERSION === "string" ? VERSION : "unknown",
      surface: this.surface,
      os: finitePlatform(),
      arch: finiteArch(),
      runtime: runtime === "node" || runtime === "bun" ? runtime : "other",
      channel: this.releaseChannel,
      ci: provider !== undefined,
      ...(provider !== undefined ? { ci_provider: provider } : {}),
      install_method: this.resolveInstallMethod(),
      $lib: "0security",
      $geoip_disable: true,
      $process_person_profile: false,
      $ip: null,
    };
    // Defence in depth: nothing outside the allowlist, and every string scrubbed.
    for (const key of Object.keys(properties)) {
      if (!(POSTHOG_PROPERTY_KEYS as readonly string[]).includes(key)) delete properties[key];
    }
    const safe = redactRecordStrings(properties);
    if (!safe) return null;
    return {
      event: "usage",
      distinct_id: distinctId,
      timestamp: new Date(entry.ts).toISOString(),
      properties: safe,
    };
  }

  /** The environment marker (the npm launcher and the Docker image set it) wins over what the CLI detected. */
  private resolveInstallMethod(): string {
    return finiteInstallMethod(process.env[INSTALL_METHOD_ENV]) ?? this.installMethod ?? "other";
  }

  /** Build one lifecycle event with ONLY that event's allowlisted properties. */
  private buildLifecycleEvent(entry: { ts: number; lifecycle: LifecycleEntry }, distinctId: string): Record<string, unknown> | null {
    const l = entry.lifecycle;
    const runtime = detectRuntime();
    const provider = ciProvider();
    const properties: Record<string, unknown> = {
      version: typeof VERSION === "string" ? VERSION : "unknown",
      surface: this.surface,
      os: finitePlatform(),
      arch: finiteArch(),
      runtime: runtime === "node" || runtime === "bun" ? runtime : "other",
      channel: this.releaseChannel,
      ci: provider !== undefined,
      ...(provider !== undefined ? { ci_provider: provider } : {}),
      install_method: this.resolveInstallMethod(),
      $lib: "0security",
      $geoip_disable: true,
      $process_person_profile: false,
      $ip: null,
      ...(l.command !== undefined ? { command: l.command } : {}),
      ...(l.errorCategory !== undefined ? { error_category: l.errorCategory } : {}),
      ...(l.fromVersion !== undefined ? { from_version: l.fromVersion } : {}),
      ...(l.toVersion !== undefined ? { to_version: l.toVersion } : {}),
      ...(l.outcome !== undefined ? { outcome: l.outcome } : {}),
      ...(l.failureCause !== undefined ? { failure_cause: l.failureCause } : {}),
      ...(l.findingCount !== undefined ? { finding_count: l.findingCount } : {}),
      ...(l.durationMs !== undefined ? { duration_ms: l.durationMs } : {}),
      ...(l.targetKind !== undefined ? { target_kind: l.targetKind } : {}),
      ...(l.provider !== undefined ? { provider: l.provider } : {}),
    };
    const allowed = POSTHOG_LIFECYCLE_PROPERTY_KEYS[l.event];
    for (const key of Object.keys(properties)) {
      if (!allowed.includes(key)) delete properties[key];
    }
    const safe = redactRecordStrings(properties);
    if (!safe) return null;
    return {
      event: l.event,
      distinct_id: distinctId,
      timestamp: new Date(entry.ts).toISOString(),
      properties: safe,
    };
  }

  private async drainPostHog(): Promise<void> {
    const destination: PostHogDestination | null = resolvePostHogDestination();
    // Recheck the live consent level first.
    const level = this.effectiveLevel();
    const entries = level === "off" ? [] : [...this.batch];
    this.batch = [];
    if (!destination || level === "off" || entries.length === 0) return;
    const distinctId = this.installOrSessionId();
    const events: Record<string, unknown>[] = [];
    for (const entry of entries) {
      const event = entry.lifecycle ? this.buildLifecycleEvent(entry as { ts: number; lifecycle: LifecycleEntry }, distinctId) : this.buildPostHogEvent(entry, distinctId);
      if (event) events.push(event);
    }
    for (let i = 0; i < events.length; i += MAX_POSTHOG_EVENTS_PER_BATCH) {
      // Recheck before EACH POST so a late opt-out stops the remainder.
      if (this.effectiveLevel() === "off") return;
      const chunk = events.slice(i, i + MAX_POSTHOG_EVENTS_PER_BATCH);
      const body = JSON.stringify({ api_key: destination.key, batch: chunk });
      if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) continue;
      for (const event of chunk) this.appendTransparencyLog(JSON.stringify({ destination: destination.host, event }));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), POSTHOG_TIMEOUT_MS);
      timer.unref?.();
      try {
        const doFetch = this.fetchImpl ?? fetch;
        await doFetch(`${destination.host}${POSTHOG_BATCH_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": `0security/${typeof VERSION === "string" ? VERSION : "unknown"}` },
          body,
          redirect: "error",
          signal: controller.signal,
        });
      } catch {
        // Best-effort: no retry, no error reporting, never throws.
      } finally {
        clearTimeout(timer);
      }
    }
  }

  private appendTransparencyLog(json: string): void {
    try {
      const dir = homeStateDir(this.homeDir);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, ANALYTICS_SENT_LOG_FILENAME);
      appendFileSync(path, `${json}\n`, { mode: 0o600 });
    } catch {
      // Transparency logging is best-effort; never let it break transmission.
    }
  }

  // ── Test-only surface ─────────────────────────────────────────────────

  /**
   * Force any pending usage snapshot and batch transmit to run now, awaiting
   * the POST. For tests and for a deterministic flush at process exit.
   */
  async flushNow(): Promise<void> {
    if (this.usageFlushTimer) {
      try {
        clearTimeout(this.usageFlushTimer);
      } catch {
        /* ignore */
      }
      this.usageFlushTimer = null;
    }
    this.snapshotUsage();
    if (this.transmitTimer) {
      try {
        clearTimeout(this.transmitTimer);
      } catch {
        /* ignore */
      }
      this.transmitTimer = null;
    }
    await this.transmit();
  }

  /** Test-only: drive the choke path directly with an arbitrary record. */
  __enqueueForTests(record: Record<string, unknown>): void {
    this.enqueue(record);
  }

  /** Test-only: reset all state to a fresh pipeline. */
  __resetForTests(): void {
    if (this.unsubscribe) {
      try {
        this.unsubscribe();
      } catch {
        /* ignore */
      }
      this.unsubscribe = null;
    }
    if (this.usageFlushTimer) clearTimeout(this.usageFlushTimer);
    if (this.transmitTimer) clearTimeout(this.transmitTimer);
    this.usageFlushTimer = null;
    this.transmitTimer = null;
    this.level = "off";
    this.observedLevel = "off";
    this.homeDir = undefined;
    this.fetchImpl = undefined;
    this.installId = null;
    this.surface = "cli";
    this.releaseChannel = "unknown";
    this.installMethod = undefined;
    this.knownTools = new Set();
    this.knownCommands = new Set(BUILT_IN_COMMAND_NAMES);
    this.installMinted = false;
    this.resetUsageTotals();
    this.batch = [];
  }

  /** True when something is queued or a usage snapshot is waiting, so an exit should flush first. */
  hasPending(): boolean {
    return this.batch.length > 0 || this.accDirty;
  }

  /** Test-only: number of records currently queued. */
  __pendingCountForTests(): number {
    return this.batch.length;
  }
}

/** The process-wide analytics pipeline singleton. */
export const analyticsPipeline = new AnalyticsPipeline();

/**
 * Resolve the effective analytics tier from the environment, cache it via
 * {@link AnalyticsPipeline.setLevel},
 * and subscribe the usage sink to the event bus when non-off. The env is
 * re-read at transmit time so a late env change (e.g. `ZERO_ANALYTICS_LEVEL`
 * set before spawning a child) is still honoured. Idempotent and env-gated;
 * safe to call multiple times.
 */
export function maybeSubscribeAnalyticsPipeline(): void {
  const level = resolveAnalyticsLevel();
  analyticsPipeline.setLevel(level);
  if (level === "off") return;
  analyticsPipeline.ensureSubscribed();
}
