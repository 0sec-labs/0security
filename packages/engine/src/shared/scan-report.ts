import type { ScanDepth, ScanPlanExecution } from "./scan-config.js";
import type { Finding } from "./finding.js";
import type { FindingTotals } from "./reportable-finding.js";
import type { PipelineStage } from "./attack-result.js";

// ── Report ──

export interface ScanWarning {
  stage: PipelineStage;
  message: string;
}

/**
 * Reason a scan terminated. Undefined / "completed" means the scan finished
 * normally. "cost_ceiling_exceeded" means the per-scan cost ceiling
 * (`ZERO_COST_CEILING_USD` / `--cost-ceiling`) was hit and the scan
 * aborted with partial findings preserved.
 */
export type ScanExitReason = "completed" | "cost_ceiling_exceeded" | "time_cap_exceeded" | "cancelled" | "failed" | "partial";

/** Advisory local review criteria, independent of vulnerability severity and exit policy. */
export interface ReviewCheckResult {
  id: string;
  name: string;
  status: "pass" | "issue" | "unknown";
  reason: string;
  fix: string;
}

/** Counts of units (entry points or groups of files) in a scan's coverage ledger. */
export interface ScanCoverageTally { total: number; reviewed: number; pending: number; skipped: number }

/**
 * What a batched scan reviewed. `complete` is true only when no unit is pending; a report with `complete: false`
 * says which entry points were not reached and why.
 */
/**
 * Which source files the scan's threads opened. A file is in scope when the inventory lists it as source and it is not
 * binary or over 200 KB. `rounds` counts the follow-up messages that asked a thread to open the files it had skipped.
 */
export interface ScanFileCoverage {
  inScope: number;
  opened: number;
  /** The files no tool call opened (at most 100). */
  unopened: string[];
  /** How many files were not opened, including those not listed. */
  unopenedCount: number;
  /** Follow-up rounds: how many were allowed (`--coverage-rounds`) and how many were sent. */
  rounds: { allowed: number; used: number };
}

/** One helper thread a scan thread started with spawn_agent: what it was asked, how it ended and what it cost. Text is clipped data, never instructions. */
export interface ScanChildThread {
  id: string;
  name?: string;
  /** The thread that started it: the scan thread or another helper. */
  parentId?: string;
  status: string;
  /** What the helper was asked to review (the task text, clipped). */
  scope: string;
  turns?: number;
  toolCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  findings?: number;
  /** Its closing summary, or the error it ended with (clipped). */
  result?: string;
}

/** The helper threads of a scan, so a reader can tell what the scan thread delegated. Their tokens are already inside the scan's own token total. */
export interface ScanChildren {
  count: number;
  byStatus: Record<string, number>;
  turns: number;
  toolCalls: number;
  /** Absent when no helper reported usage. */
  inputTokens?: number;
  outputTokens?: number;
  findings: number;
  items: ScanChildThread[];
  /** Helpers left out of `items` (the list is capped). */
  omitted?: number;
}

export interface ScanCoverage extends Partial<ScanFileCoverage> {
  scanId: string;
  complete: boolean;
  /** For example "reviewed 41 of 57 entry points; 16 not reached (budget)". */
  statement: string;
  entryPoints: ScanCoverageTally;
  otherGroups: ScanCoverageTally;
  byKind: Record<string, ScanCoverageTally>;
  /** Entry points not reached, by reason. */
  notReached: Record<string, number>;
  batches: { total: number; reviewed: number; pending: number };
  pinnedDiff?: { base: string; head: string };
  pinnedWorktree?: { head?: string; digest: string };
  prepass?: { tools: readonly string[]; leads: number; batches: number; input?: "worktree" };
  policyVerdicts?: Array<{ id: string; title: string; source: "org" | "policy"; verdict: CommittedPolicyVerdict["verdict"] | "incomplete"; policyDigest?: string; evidence?: string; path?: string; line?: number; reviewedBatches: number; totalBatches: number }>;
  /** Current invocation only, including retries. Costs stay null when any attempted thread did not report cost. */
  batchRuns?: Array<{ batch: number; module?: string; owners?: string[]; attempts: number; durationMs: number; costUsd: number | null; threadIds: string[]; reviewedUnits: number; totalUnits: number; /** Helper threads this batch's thread started (spawn_agent). */ children?: number }>;
  /** Totals of the helper threads of every batch, so delegated work is part of the coverage; the list is in the report's `children`. */
  children?: Omit<ScanChildren, "items" | "omitted">;

  /** Batches that are not reviewed and why (units counted by the most common reason of the batch). Batch numbers start at 1. */
  notReviewed?: Array<{ batch: number; units: number; reason: string }>;
  /** This run's draw on the budget pool and each batch's share of it. The scan's own `budgetUsd`, `spentUsd`, `costUsd` and `batches` stay at the top of the report; these are the extra fields. Costs are null when a thread did not report one. */
  budget?: { runSpentUsd: number; reservedUsd?: number; remainingUsd: number; batchCeilingUsd: number; perBatch: Array<{ batch: number; spentUsd: number | null; allowedUsd: number; attempts: number; ceilingHit?: boolean }> };
  /** The first units not reached (at most 100). `batch` is the 1-based batch number the scan prints; `files` are a group's files. */
  pendingUnits: Array<{ kind: string; path: string; startLine?: number; name?: string; files?: string[]; batch?: number; reason?: string }>;
  /** What stopped the scan, when it ended with units pending: the budget, the time limit or failed batches. */
  stoppedBy?: string;
  /** The one status of the stop: budget_exhausted, ceiling_stop, timed_out, failed, interrupted or partial. The stop line, the status of the JSON report and the summary print the same one. */
  stopStatus?: string;
  /** Batches that were run again after a transient failure: how many retries were allowed and used, and for which causes. */
  retries?: { allowed: number; total: number; batches: Array<{ batch: number; attempts: number; causes: string[]; recovered: boolean }> };
  /** Batches the model provider refused (a policy or safety block). They were not reviewed; no findings from them does not mean the code is clean. */
  refusedBatches?: number;
  /** When refused batches were re-run on a fallback model within the same budget. */
  /** Units a thread finished without opening, run once more in fresh threads before the scan ended. */
  unopenedRerun?: { batches: number; units: number; reviewedUnits: number };
  refusedRerun?: { model: string; provider?: string; batches: number; recoveredBatches: number; reviewedUnits: number; remainingRefusedUnits: number };
  /** Batches that were not reviewed because they failed or timed out, with the cause. */
  failures?: Array<{ batch: number; cause: string; message: string }>;
  /**
   * Per-unit attempt log for this scan: each retry, resume or fallback re-run is a row. Failed rows carry `failureCause`
   * and a redacted `error`.
   */
  unitResults?: Array<{
    unitId: string;
    attempt: number;
    outcome: string;
    model: string;
    settingsHash: string;
    findingIds: string[];
    costUsd?: number;
    failureCause?: string;
    error?: string;
    threadId?: string;
    startedAt: string;
    finishedAt: string;
  }>;
  /** The command that continues a scan that ended with units pending. */
  resume?: string;
}

/** The tier an operator's tier map gave a scan, and why (`0 scan --tiers`). */
export interface ScanTierInfo {
  name: string;
  /** How the tier was chosen: an exact repository or path, a pattern, or the default. */
  source: "exact-repo" | "exact-path" | "glob" | "default";
  /** The repository identifier or path pattern that matched; absent for the default. */
  match?: string;
  reason?: string;
  /** The tier skipped the scan: nothing was reviewed. */
  skipped?: boolean;
  /** Only the pattern scanners ran; no model reviewed the code. */
  prepassOnly?: boolean;
}

/** What a second-opinion scan (`0 scan --known`) was told and what came of it. */
export interface ScanKnownSummary {
  /** Tools named in the known files. */
  tools: string[];
  /** Known items given to the scan. */
  total: number;
  /** `alreadyKnown` counts every finding that matches a known item; `confirmedIndependently` is the part of them the scan analysed itself. */
  findings: { new: number; alreadyKnown: number; confirmedIndependently: number };
  /** Findings left out of this report by --only-new. */
  hidden?: number;
}

export interface CommittedPolicyVerdict {
  id: string;
  /** SHA-256 of the normalized operator policy entry, excluding its file name. */
  policyDigest?: string;
  title: string;
  source: "org" | "policy";
  verdict: "pass" | "fail" | "not-applicable";
  evidence: string;
  path?: string;
  line?: number;
}

export interface CommittedSourceReview { reservation?: { scanId: string; reservedUsd: number }; runner: "pi"; model?: string; head?: string; base?: string; /** The PR review covers an explicit subset of changed files. */ partialPr?: true; /** The captured source digest. Head identifies the Git baseline when available. */ worktreeDigest?: string; files: number; reviewed: number; contextFiles?: readonly string[]; repositoryContext?: "threat-model" | "with-overview"; policyVerdicts?: readonly CommittedPolicyVerdict[]; prepass?: { tools: readonly string[]; leads: number; input?: "worktree" } }

export interface ScanReport extends ScanPlanExecution {
  sourceReview?: CommittedSourceReview;
  /** Present when the scan ran in batches: what was and was not reviewed. */
  coverage?: ScanCoverage;
  /** Present when the scan ran as one thread: which source files it opened. */
  fileCoverage?: ScanFileCoverage;
  /** Present when the scan thread started helper threads with spawn_agent. */
  children?: ScanChildren;
  /** Present when a tier map applied to the scan. */
  tier?: ScanTierInfo;
  /** Present when the scan ran with `--known`. */
  known?: ScanKnownSummary;
  /** Present when a declared scope applied (`0 scan --scope`): where it came from and the vectors it names. Findings it labels out of scope are listed apart and left out of the summary counts. */
  scopeInfo?: { source: string; inScopeVectors: string[]; outOfScopeVectors: string[]; unmatched?: number; sarifSuppress?: boolean };
  /** How the scan ended (complete, partial, budget_exhausted, timed_out, skipped, prepass_only, failed); written to the SARIF run properties. */
  scanStatus?: string;
  /** Whether the original signed severity check failed for this retained review. */
  retainedPolicyFailure?: true;
  /** Why a failed or stopped scan did not finish: a cause such as provider_connection or timeout, and a plain message without secrets. Written to the SARIF run properties. */
  scanFailure?: { cause: string; message: string; refusal?: { provider: string; model: string | null; signal: string } };
  /** Present on a report built from another scanner's SARIF file (`findings import`): the file it came from and the tool names in it. `target` keeps its `sarif:<tool>` value. */
  importedFrom?: { kind: "sarif"; file?: string; tools: string[] };
  target: string;
  scanDepth: ScanDepth;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  summary: ReportSummary;
  /** The counts every output of the scan states: see `findingTotals`. Set by the exporter. */
  totals?: FindingTotals;
  findings: Finding[];
  warnings: ScanWarning[];
  reviewChecks?: ReviewCheckResult[];
  benchmarkMeta?: {
    attackTurns?: number;
    estimatedCostUsd?: number;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    model?: string;
    craftSubmits?: number;
    craftPassed?: boolean;
    craftFirstSubmitPassed?: boolean;
  };
  /**
   * Reason the scan terminated. Undefined for normal completion. Set to
   * "cost_ceiling_exceeded" when the scan was aborted by the cost ceiling.
   */
  exitReason?: ScanExitReason;
  /** True when the scan was aborted by the per-scan cost ceiling. */
  costCeilingExceeded?: boolean;
  /** The AI layer was needed but no model was available, so only static results exist. */
  aiAnalysisSkipped?: boolean;
  /**
   * False only when an analysis stage failed after the scan had already
   * produced a partial report. Consumers must not render that as a clean run.
   */
  executionSuccessful?: boolean;
  /**
   * Full conversation trace from the agent loop (discovery + attack messages).
   * Populated only when the caller opts in (e.g. benchmark runs). Not included
   * in normal scan output to avoid bloating JSON reports.
   */
  trace?: unknown[];
}

export interface ReportSummary {
  totalAttacks: number;
  totalFindings: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}
