import type { ScanDepth, OutputFormat, RuntimeMode, PackageEcosystem } from "./scan-config.js";
import type { Severity } from "./attack-template.js";
import type { Finding } from "./finding.js";
import type { ReportSummary } from "./scan-report.js";

// ── Package Audit (0 audit) ──

export interface AuditConfig {
  package: string;
  version?: string;
  ecosystem?: PackageEcosystem;
  depth: ScanDepth;
  format: OutputFormat;
  runtime?: RuntimeMode;
  timeout?: number;
  verbose?: boolean;
  dbPath?: string;
  apiKey?: string;
  model?: string;
  /** Bounded operator hypothesis appended to audit prompts for controlled A/B research. */
  hypothesis?: string;
  /** Hard cost ceiling in USD; aborts the audit when exceeded. Default: no ceiling. */
  costCeilingUsd?: number;
  /**
   * Transitive-dependency source-audit budget (issue #565). Maximum number of
   * distinct (name@version) transitive packages whose source is scanned by the
   * deterministic malicious-package oracles. Default 200.
   * Set to 0 to disable the transitive walk entirely (root-only behaviour).
   */
  transitiveAuditBudget?: number;
  /**
   * Internal/private npm scopes the org owns, e.g. `["@acme", "@internal"]`
   * (issue #565). A dependency whose name lives in one of these scopes but
   * which ALSO resolves on the public registry is flagged as a
   * dependency-confusion risk. Empty/undefined disables the check.
   */
  internalScopes?: string[];
  /**
   * Exact internal/private npm package names (unscoped) the org publishes
   * privately (issue #565). Same dependency-confusion semantics as
   * {@link internalScopes} but for names without an `@scope/` prefix.
   */
  internalPackages?: string[];
}

export interface SemgrepFinding {
  ruleId: string;
  message: string;
  severity: string;
  path: string;
  startLine: number;
  endLine: number;
  snippet: string;
  metadata?: Record<string, unknown>;
}

export interface NpmAuditFinding {
  name: string;
  severity: Severity;
  title: string;
  range?: string;
  source?: number | string;
  url?: string;
  via: string[];
  fixAvailable: boolean | string;
}

/**
 * Token usage from an LLM-driven scan / audit / review. Optional because
 * non-LLM runtimes (semgrep-only, deterministic-only) won't populate it.
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/**
 * Provenance of the exact package source an audit ran against — registry,
 * tarball, and integrity of the artifact installed. Captured so a benchmark
 * result is reproducible (you can re-fetch the identical bytes that were
 * audited). Optional: not every install path captures it yet.
 */
export interface SourceProvenance {
  /** Registry the package source was fetched from (e.g. https://registry.npmjs.org). */
  registry: string;
  /** Tarball URL of the exact artifact installed + audited. */
  tarballUrl: string;
  /** Subresource integrity of the tarball (e.g. `sha512-…`). */
  integrity: string;
  /** True once the downloaded tarball's hash was checked against `integrity`. */
  integrityVerified?: boolean;
  /** The version spec originally requested (e.g. `sequelize@6.37.8`). */
  requestedSpec: string;
  /** How the resolved version was pinned (e.g. `npm-package-lock`, `pypi-json`). */
  resolvedFrom: string;
}

export interface AuditReport {
  package: string;
  version: string;
  ecosystem?: PackageEcosystem;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  semgrepFindings: number;
  npmAuditFindings: NpmAuditFinding[];
  summary: ReportSummary;
  findings: Finding[];
  /** LLM token usage (input + output). Undefined when no LLM agent ran. */
  usage?: TokenUsage;
  /** Estimated USD cost from token usage at the configured model rates. */
  estimatedCostUsd?: number;
  /**
   * Provenance of the audited package source. Undefined when the install path
   * didn't capture it; consumers must handle absence.
   */
  sourceProvenance?: SourceProvenance;
}
