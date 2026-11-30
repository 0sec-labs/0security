import type { TokenUsageForPricing } from "./pricing.js";

// ── Scan Configuration ──

export type ScanDepth = "quick" | "default" | "deep";
export type OutputFormat = "terminal" | "json" | "markdown" | "html" | "sarif" | "pdf";
export type RuntimeMode = "api" | "claude" | "codex" | "auto";
export type ScanMode = "probe" | "deep" | "mcp" | "web" | "http_audit" | "llm-ipi";
export type PackageEcosystem = "npm" | "pypi" | "cargo" | "oci";

/** The operator-visible objective used to derive a bounded scan plan. */
export type ScanGoal =
  | "known-vulnerabilities"
  | "unknown-vulnerabilities"
  | "misconfigurations";

/** Whether multiple planned runs share one sequential or concurrent lane. */
export type ScanExecutionMode = "sequential" | "parallel";

/**
 * The complete pre-launch contract. Limits cover the whole plan, including
 * every selected run and its subagents; they are not multiplied per run.
 */
export interface ScanPlan {
  goal: ScanGoal;
  depth: ScanDepth;
  runCount: number;
  executionMode: ScanExecutionMode;
  timeCapMs: number;
  costCapUsd: number;
}
/**
 * Structural seam for sharing one scan-wide cost ledger across planned runs.
 * The concrete implementation lives in @0/engine; shared types must not
 * import the core package.
 */
export interface ScanCostLedgerLike {
  add(
    usage: TokenUsageForPricing,
    model?: string,
  ): void;
  totalCostUsd(): number;
  markUnpricedUsage(): void;
  hasUnpricedUsage(): boolean;
}

export type ScanAttemptStatus = "completed" | "failed" | "rejected" | "cancelled" | "time_cap_exceeded" | "cost_ceiling_exceeded";

export interface ScanAttemptOutcome {
  runIndex: number;
  status: ScanAttemptStatus;
  durationMs: number;
  costUsd?: number;
  error?: string;
}

/** Explicit request selection; confirmation is retained only from provider response metadata. */
export interface AssessmentAccessProgram {
  requested: "standard" | "daybreak_blue" | "daybreak_red";
  confirmed?: "standard" | "daybreak_blue" | "daybreak_red";
}

export interface ScanPlanExecution {
  accessProgram?: AssessmentAccessProgram;
  plan?: ScanPlan;
  plannedRuns?: number;
  completedRuns?: number;
  attempts?: ScanAttemptOutcome[];
  estimatedCostUsd?: number;
  executionSuccessful?: boolean;
  error?: string;
  usage?: TokenUsageForPricing;
}

export function validateScanPlan(plan: ScanPlan): void {
  if (!Number.isInteger(plan.runCount) || plan.runCount < 1) {
    throw new Error("Scan plan runCount must be a positive integer");
  }
  if (plan.depth !== "quick" && plan.depth !== "default" && plan.depth !== "deep") {
    throw new Error(`Unknown scan depth "${String(plan.depth)}"`);
  }
  if (!Number.isFinite(plan.timeCapMs) || plan.timeCapMs <= 0) {
    throw new Error("Scan plan timeCapMs must be a positive finite number");
  }
  if (!Number.isFinite(plan.costCapUsd) || plan.costCapUsd <= 0) {
    throw new Error("Scan plan costCapUsd must be a positive finite number");
  }
  if (plan.executionMode !== "sequential" && plan.executionMode !== "parallel") {
    throw new Error(`Unknown scan execution mode "${String(plan.executionMode)}"`);
  }
  if (
    plan.goal !== "known-vulnerabilities" &&
    plan.goal !== "unknown-vulnerabilities" &&
    plan.goal !== "misconfigurations"
  ) {
    throw new Error(`Unknown scan goal "${String(plan.goal)}"`);
  }
}


// ── Authentication ──

export type AuthType = "bearer" | "cookie" | "basic" | "header";

export interface AuthConfigBearer {
  type: "bearer";
  token: string;
}

export interface AuthConfigCookie {
  type: "cookie";
  value: string;
}

export interface AuthConfigBasic {
  type: "basic";
  username: string;
  password: string;
}

export interface AuthConfigHeader {
  type: "header";
  name: string;
  value: string;
}

export type AuthConfig = AuthConfigBearer | AuthConfigCookie | AuthConfigBasic | AuthConfigHeader;

// ── Multi-identity access-control testing (0#564) ──

/**
 * Privilege tier of a named identity, used for vertical-privilege-escalation
 * reasoning (a `user`/`anonymous` identity reaching an `admin`-only endpoint
 * is a BFLA / vertical privesc). Free-form strings are accepted so engagements
 * can model bespoke role names, but the three canonical tiers carry meaning in
 * the access-control probe's verdict logic.
 */
export type IdentityRole = "admin" | "user" | "anonymous" | (string & {});

/**
 * One named identity for broken-access-control testing (BOLA/IDOR/BFLA,
 * 0#564). Holds a human label, an optional privilege role, and the
 * credential the engine acts with when this identity is active. An identity
 * with no `auth` is treated as unauthenticated (anonymous) — exactly what you
 * want as the negative-control principal in an authz diff.
 */
export interface NamedIdentity {
  /**
   * Stable, human-readable label (e.g. `"alice"`, `"admin"`, `"anon"`). Used
   * verbatim in probe evidence and finding text, so keep it short + distinct.
   */
  label: string;
  /**
   * Privilege tier. Optional; defaults to `"anonymous"` when `auth` is unset
   * and `"user"` otherwise. Drives vertical-privesc verdicts.
   */
  role?: IdentityRole;
  /**
   * Credential this identity authenticates with. Omit for an unauthenticated
   * identity (the negative control in an A-vs-B authz diff).
   */
  auth?: AuthConfig;
}

/** Operator-provided ownership contract for deterministic, read-only BOLA replay. */
export interface AccessControlFixture {
  url: string;
  ownerIdentity: string;
  comparisonIdentities: string[];
  ownershipMarker: string;
  /** Operator-owned restriction for a disposable resource's observed state.
   * Only these exact URLs can contribute to a confirmed write milestone. */
  stateChange?: { disposable: true; jsonPointer: string; stepUrls: string[] };
}

export interface ScanConfig {
  cyberAccessProgram?: AssessmentAccessProgram["requested"];
  /** Host callback for observed provider metadata; never populated from model text. */
  onAccessProgram?: (metadata: AssessmentAccessProgram) => void;
  accessControlFixtures?: AccessControlFixture[];
  target: string;
  depth: ScanDepth;
  format: OutputFormat;
  runtime?: RuntimeMode;
  mode?: ScanMode;
  /** Explicit pre-launch limits and execution intent. Omitted keeps legacy one-run behavior. */
  plan?: ScanPlan;
  /** Shared ledger for a multi-run plan; omitted creates one for this run. */
  costLedger?: ScanCostLedgerLike;
  /** Operator-approved role selections; the selected runtime enforces reachability. */
  agentModels?: Readonly<Record<string, string>>;
  autoRoute?: boolean;
  singleModel?: boolean;
  /** Plan-wide cancellation inherited by every phase and descendant. */
  signal?: AbortSignal;
  repoPath?: string;
  /**
   * Package ecosystem of the target (npm / pypi / cargo / …). Optional; when
   * unset the publishability dedup gate (issue #537 / #539) defaults to npm.
   * Used to resolve the advisory DB and the source repository.
   */
  ecosystem?: string;
  /**
   * Resolved package version of the target (e.g. "4.17.4"). Optional; when set
   * the publishability novelty gate (issue #851) scopes its OSV / GitHub
   * Advisory lookup to advisories that actually affect THIS version, instead of
   * matching any historical advisory for the package. Unset → the gate falls
   * back to a package-level lookup (less precise → `possibly-known` on a hit).
   */
  version?: string;
  /**
   * Source repository as "owner/repo", for the publishability dedup gate's
   * repo-issue + SECURITY.md sources. Optional; when unset the scanner
   * best-effort resolves it from package metadata (npm only today) and leaves
   * it undefined if it cannot resolve cleanly — those two sources then no-op
   * rather than risk a false duplicate against a guessed repo.
   */
  repository?: string;
  apiKey?: string;
  model?: string;
  templateFilter?: string[];
  maxConcurrency?: number;
  timeout?: number;
  /**
   * Explicit attack-agent turn ceiling. When omitted the engine derives its
   * normal budget from `depth`; benchmark adapters set this to make the
   * declared per-attempt budget enforceable.
   */
  maxAttackTurns?: number;
  /** Whole-scan wallclock timeout for single-process runners. */
  scanTimeout?: number;
  verbose?: boolean;
  /**
   * Single credential the agent authenticates with. Legacy singular field,
   * retained for back-compat: when `identities` is unset this is the only
   * credential, and the engine internally wraps it into a one-entry identity
   * list (see `resolveIdentities`). Prefer `identities` for any scan that
   * needs broken-access-control testing.
   */
  auth?: AuthConfig;
  /**
   * Named identities for multi-principal access-control testing (BOLA/IDOR/
   * BFLA + horizontal/vertical privesc, 0#564). When ≥2 entries are
   * present the engine can act as identity A, capture an authorized response,
   * replay the same request as identity B / unauthenticated, and diff
   * status + body to flag broken object-/function-level authorization.
   *
   * Back-compat: `auth` and `identities` are reconciled by `resolveIdentities`
   * — if only `auth` is set it becomes a single identity; if both are set
   * `identities` wins and `auth` is ignored.
   */
  identities?: NamedIdentity[];
  /** Path to an OpenAPI 3.x / Swagger 2.0 spec file for pre-loaded endpoint knowledge */
  apiSpecPath?: string;
  /** Enable best-of-N strategy racing: run multiple attack strategies in parallel, take the first that succeeds */
  race?: boolean;
  /** Enable EGATS (Evidence-Gated Attack Tree Search): beam-search over hypothesis tree */
  egats?: boolean;
  /**
   * Hard per-scan cost ceiling in USD. When set, the cumulative estimated
   * cost is checked after every tool call and the scan aborts cleanly
   * (exit code 4, partial findings preserved) once exceeded. Default
   * undefined → no ceiling, behavior unchanged.
   */
  costCeilingUsd?: number;
  /**
   * Tool-call dispatch protocol for the legacy text-based agent loop
   * (0#232). `"json"` (default) keeps the `TOOL_CALL: <name> {...}`
   * format. `"xml"` switches to the `<command>` / `<flag>` / `<finding>` /
   * `<note>` protocol from `agent/xml-dispatch.ts` — survives malformed-
   * JSON output from cheap OpenRouter / Gemini / DeepSeek models. `"auto"`
   * picks XML when the model name matches the cheap-provider list, JSON
   * otherwise. Has no effect on the native API loop, which always uses
   * provider-native tool_use blocks.
   */
  dispatchMode?: "json" | "xml" | "auto";
}
