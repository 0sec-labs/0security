import type { Severity, AttackCategory } from "./attack-template.js";
import type { Evidence } from "./case-graph.js";
import type { PocStep, VerificationSpec } from "./poc-verification.js";
import type { VerificationResult } from "./verification.js";
import type { ResearchEvidenceEnvelope } from "./research-evidence.js";

// ── Findings ──

export type FindingStatus = "discovered" | "verified" | "confirmed" | "scored" | "reported" | "fixed" | "false-positive";
export type FindingTriageStatus = "new" | "accepted" | "suppressed";
export type FindingWorkflowStatus =
  | "backlog"
  | "todo"
  | "agent_review"
  | "in_progress"
  | "human_review"
  | "blocked"
  | "done"
  | "cancelled";

export type CaseTargetType = "ai-app" | "package" | "repository" | "web-app" | "unknown";
export type WorkItemKind =
  | "surface_map"
  | "hypothesis"
  | "poc_build"
  | "blind_verify"
  | "consensus"
  | "human_review";
export type WorkItemStatus = "backlog" | "todo" | "in_progress" | "blocked" | "done" | "cancelled";
export type ArtifactKind = "request" | "response" | "analysis" | "verdicts" | "sessions" | "events";
export type WorkerStatus = "idle" | "claiming" | "running" | "sleeping" | "stopped" | "error";

export interface FindingRemediation {
  summary: string;
  steps: string[];
  codeExample?: { before: string; after: string; language: string };
  references: string[];
}

/**
 * Per-layer triage telemetry. Each entry records what happened when one
 * triage layer (holding-it-wrong, evidence_gate, oracle, …) evaluated a
 * finding: did it pass, reject, downgrade, or skip; what was its confidence;
 * what reason did it give; how long did it take; what did it cost.
 *
 * The array is append-only and ordered by execution. A downstream router
 * model trains on it: given the layerVerdicts a finding accumulates, can a
 * cheaper subset of layers reach the same final verdict?
 *
 * See 0#112 for the design and 0#113 for the dynamic-routing
 * model that consumes this telemetry.
 */
export type TriageLayerName =
  | "holding_it_wrong"
  | "evidence_gate"
  | "reachability"
  | "multi_modal"
  | "oracle"
  | "pov_gate"
  | "poc_gen"
  | "structured_verify"
  | "consensus"
  | "kernel_oracle"
  | "publishability";

/**
 * Disclosure-worthiness verdict for a finding (issue #537 / #539).
 *
 * "Reproduces" ≠ "in scope." A finding can be a real, reproducible behaviour
 * and still not be worth filing — because the maintainer's threat model
 * disclaims it (`by_design`), an advisory already covers it (`duplicate`), the
 * latest version patched it (`fixed`), or the sink is only reachable from dead
 * / unexported code (`unreachable`). The valuable exception is `fix_bypass`: an
 * advisory exists, but our PoC still reproduces on the latest published version
 * — those ARE worth disclosing and must never be dropped as duplicates.
 *
 * `needs_verify` is the conservative fallback: the gate wanted to suppress but
 * the finding is severity/class-protected (see `canAutoSuppress`), so it is
 * routed to human review instead of being silently dropped.
 */
export type PublishabilityDecision =
  | "in_scope"
  | "by_design"
  | "duplicate"
  | "fixed"
  | "unreachable"
  | "fix_bypass"
  | "needs_verify";

/**
 * Business-impact scoring for a finding (issue #1103). Qualifies raw
 * `severity` + `exploitability` with the decision-relevant question a triager
 * actually asks: how much does this bug matter, and how hard is it to reach?
 *
 * The engine self-prioritizes on these so a nominally "critical" bug gated
 * behind root+host-migration (an FS-image UAF that needs a mounted attacker
 * image = noise) sorts BELOW a "high" bug that hits every device on the network
 * (a remote-unauth NFC crash = headline). Optional/additive — populated by the
 * impact-assessment triage layer; undefined on findings that predate it.
 */

/**
 * How the attacker has to be positioned to reach the sink — the gate that
 * turns raw severity into real risk. Ordered most→least dangerous.
 *   - `remote-unauth`         — reachable over the network with no auth.
 *   - `remote-auth`           — reachable over the network but requires valid
 *     authentication (e.g. a contributor with write access).
 *   - `proximity-rf`          — needs RF/physical proximity (NFC, BLE, Wi-Fi).
 *   - `local-unpriv`          — needs an unprivileged local account.
 *   - `local-priv`            — needs an already-privileged local account
 *     (root/admin) — a low-value LPE target: the attacker is already there.
 *   - `needs-hardware`        — needs specific/attacker-supplied hardware.
 *   - `needs-host-migration`  — needs the victim to mount/import/migrate an
 *     attacker-supplied artifact (FS image, VM, container) first.
 */
export type ReachabilityTier =
  | "remote-unauth"
  | "remote-auth"
  | "proximity-rf"
  | "local-unpriv"
  | "local-priv"
  | "needs-hardware"
  | "needs-host-migration"
  | "unknown";

/**
 * What the attacker gets once they trigger the bug. Ordered least→most severe.
 *   - `dos-crash`   — denial of service / crash only.
 *   - `info-leak`   — reads memory / secrets they shouldn't.
 *   - `integrity-tampering` — tampers with data, workflows, policies, or
 *     build artifacts (CI config, signing keys, policy files) without
 *     achieving arbitrary code execution or data exfiltration.
 *   - `lpe-to-root` — local privilege escalation to root/admin.
 *   - `rce`         — arbitrary remote code execution.
 */
export type Weaponizability =
  | "dos-crash"
  | "info-leak"
  | "integrity-tampering"
  | "lpe-to-root"
  | "rce"
  | "unknown";

/**
 * Deployment context of a finding's exploit path — where the vulnerable code
 * actually runs. Bounty programs reject dev/test/build-only findings outright,
 * and the engine auto-downgrades them. Set by the mechanical path heuristic at
 * lead→finding conversion; the model lens may refine it, but the mechanical
 * tag wins on conflict (it is the deterministic floor).
 *
 * - `prod_reachable`: the vulnerable code is deployed to production or could
 *   reach a production runtime via a trust-boundary crossing.
 * - `dev_only`: dev-only surface (seeds, .dev.vars, dev servers).
 * - `test_only`: files in test directories or matching test patterns.
 * - `build_only`: build/config tooling, CI, scaffolding, generated code.
 */
export type DeploymentContext = "prod_reachable" | "dev_only" | "test_only" | "build_only";

/**
 * Business-consequence tier, separate from technical severity and CVSS.
 * `unassessed` means missing context, never negligible impact. Its queue position
 * remains visible between assessed high and moderate priorities.
 */
export type BusinessImpact = "headline" | "notable" | "modest" | "noise" | "unassessed";

/**
 * Structured impact assessment attached to a {@link Finding} by the
 * impact-assessment triage layer. Optional/additive.
 */
export interface ImpactAssessment {
  /** How the attacker has to be positioned to reach the sink. */
  reachability_tier: ReachabilityTier;
  /** Free-text scope of who/what is affected (e.g. "every device with NFC"). */
  blast_radius: string;
  /** What the attacker gains once the bug fires. */
  weaponizability: Weaponizability;
  /** The coarse tier the engine ranks on. */
  business_impact: BusinessImpact;
  /** Short human-readable justification, stable for the same input. */
  rationale: string;
  /** Assessment provenance; a heuristic is never an assessed business consequence. */
  assessment_source?: "model" | "provided" | "heuristic";
}

export type LayerVerdictKind =
  | "pass"      // layer ran and approved the finding
  | "reject"    // layer ran and rejected (suppressed) the finding
  | "downgrade" // layer ran and downgraded severity but kept the finding
  | "skip"      // layer was disabled or didn't run for this finding
  | "error";    // layer threw, finding kept (conservative default)

export interface LayerVerdict {
  layer: TriageLayerName;
  verdict: LayerVerdictKind;
  /** 0.0–1.0 confidence in the verdict, where applicable. */
  confidence?: number;
  /** Short human-readable reason. Stable across runs for the same input. */
  reason: string;
  /** Wall-clock duration of this layer, in milliseconds. */
  durationMs: number;
  /** USD cost of this layer (LLM tokens etc). 0 for regex/grep layers. */
  costUsd: number;
  /** Severity transition if the layer changed it. */
  changedSeverity?: { from: Severity; to: Severity };
}

/**
 * Supply-chain dependency attribution (issue #565). Optional and additive —
 * stamped onto a Finding by the malicious-package oracles so a reviewer can
 * tell whether a supply-chain finding originates from the audited root package
 * itself (`direct`) or from a transitive dependency pulled in beneath it
 * (`transitive`). Real-world supply-chain attacks ride transitive deps
 * (event-stream was transitive), so attribution is the difference between
 * "this package is malicious" and "something three levels down is malicious".
 */
export interface SupplyChainAttribution {
  /** Whether the finding is about the audited root or a transitive dependency. */
  relation: "direct" | "transitive";
  /** The package the finding is actually about, formatted `name@version`. */
  package: string;
  /**
   * Depth in the resolved dependency tree. 0 = the audited root package,
   * 1 = a direct dependency of the root, 2+ = deeper transitive deps.
   */
  depth?: number;
  /**
   * Best-effort resolved path of package names from the audited root down to
   * the package this finding is about, e.g. `["my-app", "a", "evil-pkg"]`.
   */
  dependencyPath?: string[];
}

/**
 * Safe summary of code-only VerificationSpec evaluation against the scoped
 * source workspace. This is not a behavioral replay result and must never be
 * used as canonical reproduction evidence.
 */
export interface SourceVerificationSummary {
  status: "matched" | "not_confirmed" | "inconclusive";
  /** Number of source predicates in the spec. */
  totalPredicates: number;
  /** Number of predicates that matched. */
  matchedPredicates: number;
  /** Number evaluated but not matched. */
  notMatchedPredicates: number;
  /** Number the bounded evaluator could not evaluate. */
  inconclusivePredicates: number;
  /** True when a behavioral spec remains pending; behavior is never run here. */
  behaviorPending: boolean;
}

export interface Finding {
  id: string;
  templateId: string;
  title: string;
  description: string;
  severity: Severity;
  category: AttackCategory;
  /** The label the model gave when the category was refined or mapped from it (`idor` filed as broken-access-control). */
  categoryLabel?: string;
  status: FindingStatus;
  evidence: Evidence;
  fingerprint?: string;
  /** `custom` when a rule file the user passed with `0 scan --rules` flagged this place. */
  ruleSource?: "custom";
  /** With `0 scan --known`: whether another tool already reported this flaw. */
  knownStatus?: "new" | "already-known";
  /** An already-known finding the scan recorded with its own analysis of the code. */
  confirmedIndependently?: boolean;
  /** The known item an already-known or independently confirmed finding matches. */
  knownBy?: { tool: string; ruleId: string; path: string; startLine: number };
  triageStatus?: FindingTriageStatus;
  /** Findings this one absorbed as the same flaw reported twice (by two passes or batches): id and title of each. Reports list them as "also reported as". */
  mergedFrom?: Array<{ id: string; title: string }>;
  /** Scan ids in a `--rescan` chain that found this flaw. Absent on a plain scan. */
  foundInScans?: string[];
  /** With `--rescan`: how many scans the chain has (including the latest). Absent on a plain scan. */
  scansTotal?: number;
  /** With `--rescan`: `new` when only the latest scan found it, `already-known` when an earlier scan had it too. */
  rescanStatus?: "new" | "already-known";
  triageNote?: string;
  /** ISO time an accepted risk lapses. See `effectiveTriageStatus`. */
  triageExpiresAt?: string;
  /** Free-text label of the approver, as typed by the operator. Not authenticated. */
  triageApprover?: string;
  /** Set after a scan when the folder's declared scope names this finding's vector (`0 scan --scope`). Absent otherwise. */
  scope?: "in-scope" | "out-of-scope";
  /** The reason the declared scope gives for the vector. */
  scopeReason?: string;
  /** Where the scope came from: a file name, never a path outside the scan. */
  scopeSource?: string;
  /** Operator-supplied work priority, independent of technical severity and observed impact. */
  businessContext?: import("./business-context.js").FindingBusinessContext;
  /**
   * Append-only list of triage layer verdicts, ordered by execution.
   * Empty until the triage stage runs. See {@link LayerVerdict} for details.
   */
  layerVerdicts?: LayerVerdict[];
  /** Scanner that produced this finding when it was imported from another tool's report; absent for findings 0 found. */
  tool?: string;
  workflowStatus?: FindingWorkflowStatus;
  workflowAssignee?: string | null;
  /**
   * ISO-8601 timestamp of the last workflow-state transition (0#414).
   * Optional and additive — set by the DB writer on every save and threaded
   * back through the restore mapper so resume paths preserve audit ordering.
   */
  workflowUpdatedAt?: string | null;
  /**
   * Legacy technical ranking score (0–100), populated during the "scored" stage.
   * This is neither a CVSS score nor an assessed business priority.
   * Optional and additive. The shared `Finding` keeps it loosely typed
   * (numeric only) so it can be threaded through the persistence round-trip
   * without coupling shared to the scoring engine.
   */
  score?: number | null;
  confidence?: number; // 0.0–1.0 agent-assessed confidence
  cvssVector?: string; // CVSS vector string
  cvssScore?: number; // CVSS numeric score (0–10)
  remediation?: FindingRemediation;
  /**
   * Structured source location for CI review annotations. Populated only when
   * the agent cites an exact workspace-contained path and line range at
   * finding time. Consumers must still intersect this with the provider's
   * changed-line map before posting an inline comment.
   */
  reviewAnnotation?: {
    path: string;
    startLine: number;
    endLine?: number;
    /** Base commit for a cited line in a file deleted by a pull request. */
    baseRevision?: string;
    /** Replacement text for a provider-native suggestion block. */
    suggestion?: string;
    /**
     * Plain-language explanation of the fix (at most 600 characters): what to change and why it closes the hole.
     * Stored inside the existing reviewAnnotation JSON column, so it needs no migration; absent on older findings.
     */
    fixExplanation?: string;
    /**
     * Exact cited source lines contain a maintainer-awareness marker
     * (TODO/FIXME/XXX/HACK or a known-limitation note). The cloud holds
     * automatic disclosure promotion; this never drops the finding.
     */
    knownMarker?: boolean;
    /** True when cited code symbols were absent from the cited line window and found elsewhere (in the file, or in another finding's file). The finding gets `publishability = needs_verify`. */
    locationMismatch?: boolean;
    /** Result of checking cited symbols against the captured source for this finding. */
    locationAnchor?: "grounded" | "ungrounded";
    /**
     * The cited file was not under review: it was supplied as context because a reviewed file imports it. Several
     * batches can import the same file and report one flaw in it, so these merge more readily (see mergePasses).
     */
    viaImport?: boolean;
  };
  /**
   * Ordered proof-of-concept step graph (0#170). Optional and additive —
   * findings produced before this field existed leave it undefined, and every
   * renderer/exporter/sink must continue to work in that case. When populated,
   * downstream consumers (screenshot renderer, behavioural re-verify, advisory
   * markdown) prefer this structured form over the prose `evidence.*` strings.
   */
  pocSteps?: PocStep[];
  /**
   * Machine-executable verification contract (0#193).
   * Optional and additive. When populated, cloud's canary watcher (and any
   * OSS caller) can re-evaluate whether the finding is still real against
   * a fresh checkout of the target repo. See {@link VerificationSpec}.
   */
  verificationSpec?: VerificationSpec;
  /**
   * Result of the safe, code-only source-predicate check performed at save
   * time when a VerificationSpec and scoped workspace are available. Distinct
   * from `verification_result`, which is produced by canonical replay.
   */
  sourceVerification?: SourceVerificationSummary;
  /**
   * Prior PoC execution report (0#171 / 0#414). Optional and
   * additive. Typed as `unknown` here because the concrete
   * `PocExecutionReport` shape lives in `@0/engine/disclose` and shared
   * must not import from core. Consumers that need the full shape
   * narrow it at the call site.
   */
  pocExecution?: unknown;
  /**
   * Last deterministic-replay verification result attached to this finding
   * (0#193). Optional and additive — populated by the replay runner
   * (or by cloud after re-running the verifier) and consumed by the
   * disclosure / promotion gates. The shape is validated by
   * `VerificationResultSchema` in this same module; we type it as the
   * inferred TS type here to keep import-cycle risk down (no zod runtime
   * dep needed for callers that only *read* the field).
   */
  verification_result?: VerificationResult;
  /**
   * Proof by local reproduction. `proof` is a recipe the model proposed (never
   * run); `result` is written only by the reproduction harness. Additive: absent
   * on findings that never had either.
   */
  reproduction?: import("./reproduction.js").FindingReproduction;
  /**
   * Outcome of the PoC the harness ran in the sandbox after a high or critical
   * finding was saved: script-matched, script-unmatched or static-only, with the
   * run record. Only the harness writes it. Additive: absent on older findings.
   */
  executedPoc?: import("./executed-poc.js").ExecutedPoc;
  /**
   * Refutation-first formal verification evidence. Only the formal-verify harness
   * writes it, and only `replay_confirmed` may appear on an emitted finding.
   * Additive: absent on findings that never went through `0 verify`.
   */
  formalVerify?: import("./formal-verify.js").FormalVerifyEvidence;
  /** Target-neutral research receipts attached by the shared adapter plane. */
  researchEvidence?: ResearchEvidenceEnvelope[];
  /**
   * Structured root cause: the bug class, the unsafe pattern, the guard that is missing and where the control should
   * live. It seeds variant hunting. Optional and additive: absent on findings that never had one.
   */
  rootCause?: RootCause;
  /** Id of the finding whose root cause this finding shares (found by variant hunting). Optional and additive. */
  variantOf?: string;
  /**
   * Optional parent finding link for derived findings. Kernel crash ingest
   * uses this when a crash-triggered subsystem review finds sibling bugs.
   */
  relatedFindingId?: string;
  /**
   * Disclosure-worthiness verdict from the publishability triage layer
   * (issue #537 / #539). Optional and additive — undefined until the
   * `publishability` layer runs (flag-gated, default OFF). When populated it
   * is the single in-product signal of whether a reproducible finding is
   * actually worth filing; the pre-file gate consumes it. See
   * {@link PublishabilityDecision}.
   */
  publishability?: PublishabilityDecision;
  /**
   * Advisory references the dedup check matched against this finding (GHSA /
   * CVE / OSV ids, issue #537 / #539). Optional and additive. Populated by the
   * publishability layer's dedup step; carries the evidence behind a
   * `duplicate` / `fix_bypass` decision so a reviewer can see what was matched.
   */
  dedupRefs?: string[];
  /**
   * Intra-scan semantic dedupe mapping (anchored incremental LLM clustering,
   * `triage/semantic-dedupe.ts`, flag-gated `ZERO_FEATURE_SEMANTIC_DEDUPE`,
   * default OFF). Optional and additive — undefined unless the post-pass ran.
   * Canonical findings carry `isCanonical: true` and map to themselves;
   * duplicates carry the canonical's id, a stable `clusterId` (`scanId:canonicalId`),
   * and the clustering reason so downstream consumers can collapse or display
   * the duplicate set without re-deriving it.
   */
  semanticDedupe?: {
    /** Id of the canonical finding this finding maps to. */
    canonicalId: string;
    /** Whether this finding IS the canonical for its cluster. */
    isCanonical: boolean;
    /** Stable cluster identifier: `${scanId}:${canonicalId}`. */
    clusterId: string;
    /** Human-readable reason for the clustering decision. */
    reason: string;
  };
  /**
   * Incremental rank assigned by the ranking post-pass
   * (`triage/incremental-rank.ts`, flag-gated
   * `ZERO_FEATURE_INCREMENTAL_RANK`, default OFF). 1 = highest comparative
   * promise for a security researcher. Optional and additive — undefined
   * unless the post-pass ran; ranks are per-scan, not global.
   */
  findingRank?: number;
  /**
   * Public-advisory novelty verdict (issue #851). Optional and additive —
   * undefined until the publishability layer's novelty step runs (flag-gated
   * via `ZERO_FEATURE_PUBLISHABILITY_GATE`, OSS ecosystems only). The
   * structured counterpart to the old text-over-notes heuristic the disclosure
   * cockpit used: `matches-CVE-…` / `matches-GHSA-…` mean a live OSV / GitHub
   * Advisory DB lookup found a published advisory covering this package+version
   * (downgrade send → courtesy), `novel` means the lookup ran and found nothing
   * (keep in the send lane), and `possibly-known` means the lookup was
   * inconclusive or skipped (private/SaaS target, no version, etc.). The
   * evidence behind a `matches-*` verdict lives in {@link advisoryMatches}.
   */
  noveltyVerdict?:
    | "novel"
    | "possibly-known"
    | `matches-GHSA-${string}`
    | `matches-CVE-${string}`;
  /**
   * Advisory links backing a `matches-*` {@link noveltyVerdict} (issue #851).
   * Optional and additive — each entry is a published advisory (OSV / GHSA /
   * CVE) covering this finding's package+version, with the advisory id and a
   * link a reviewer can open. Empty/undefined when the verdict is `novel` /
   * `possibly-known`.
   */
  advisoryMatches?: Array<{
    source: "OSV" | "GHSA" | "CVE";
    id: string;
    url?: string;
    version?: string;
  }>;
  /**
   * Inline (in-loop) validation verdict (issue #554). Optional and additive.
   * Set by the native attack loop's onFindingSaved hook when
   * ZERO_FEATURE_INLINE_VALIDATION is on and a high/critical finding is saved:
   * a fast deterministic oracle re-runs the PoC inline so the attack agent gets
   * a real-time ground-truth signal instead of burning turns on an unprovable
   * lead. `confirmed` means the oracle reproduced the exploit — downstream
   * triage reuses this to skip the redundant batch oracle / PoV gate (no
   * double-spend). `inconclusive` (the oracle errored or could not run to a
   * conclusion) NEVER marks a finding false-positive. See
   * {@link InlineValidationVerdict}.
   */
  inlineValidation?: InlineValidationVerdict;
  /**
   * Supply-chain dependency attribution (issue #565). Optional and additive —
   * populated by the transitive malicious-package scan and the
   * dependency-confusion check. When absent, the finding predates the
   * attribution work or is not a supply-chain finding. See
   * {@link SupplyChainAttribution}.
   */
  supplyChain?: SupplyChainAttribution;
  /**
   * Structured kernel-exploit state carried forward between weaponization
   * stages (kernel-autonomy Phase 1). Optional and additive — undefined for
   * non-kernel findings and for kernel findings that never reached
   * weaponization. The canonical typed shape (`KernelExploitContext`) lives in
   * `@0/engine/kernel/exploit`; shared must not import from core (the
   * dependency only runs core → shared), so we mirror it here with a
   * structurally-identical lightweight interface. Core consumers can assign a
   * `KernelExploitContext` into this field and read it back without a cast
   * because the shapes match field-for-field. See {@link KernelExploitState}.
   */
  kernelExploit?: KernelExploitState;
  /**
   * Business-impact assessment (issue #1103). Optional and additive —
   * populated by the impact-assessment triage layer, undefined on findings
   * that predate it. Qualifies `severity` with reachability + weaponizability
   * so the engine can self-prioritize (deprioritize `noise`, escalate
   * `headline`). Round-trips into the `findings.impact_assessment` jsonb
   * column. See {@link ImpactAssessment}.
   */
  impactAssessment?: ImpactAssessment;
  /**
   * Deployment context classification (issue #1215). Set by the mechanical path
   * heuristic at lead→finding conversion in {@link leadToCandidateFinding}.
   * `prod_reachable` (default) means the heuristic found no dev/test/build
   * evidence; it does NOT guarantee prod reachability. Optional and additive -
   * findings produced before this field existed leave it undefined, and every
   * downstream consumer must work in that case.
   */
  deploymentContext?: DeploymentContext;
  timestamp: number;
}

/**
 * Lightweight, dependency-free mirror of `@0/engine`'s `KernelExploitContext`
 * so the shared `Finding` can carry kernel-exploit state without importing from
 * core (which would invert the workspace dependency direction). Kept
 * structurally identical to the core type — when one changes, change both.
 */
export interface KernelExploitState {
  /** Derived shape of the controlled write primitive. */
  writeProfile?: KernelWritePrimitiveProfile;
  /** Candidate heap-spray reclaim plans. */
  sprayPlans?: KernelSprayPlan[];
  /** The targeted root-tail finisher plan. */
  rootTailPlan?: KernelRootTailPlan;
  /** Highest escalation rung any run has actually reached (monotone). */
  highestRung?: KernelEscalationRung;
  /** Whether a controlled reclaim was observed to land. */
  reclaimLanded?: boolean;
  /** Whether local privilege escalation (root) was deterministically achieved. */
  lpeAchieved?: boolean;
  /** Reference (path / id) to a proof artifact for the achieved capability. */
  proofArtifactRef?: string;
}

/** Mirror of core's `EscalationRung` (weakest → strongest). */
export type KernelEscalationRung =
  | "none"
  | "attempted"
  | "triggered"
  | "reclaim"
  | "arb-read"
  | "arb-write"
  | "root";

/** Mirror of core's `WritePrimitiveProfile`. */
export interface KernelWritePrimitiveProfile {
  dstOffset?: number;
  lenOffset?: number;
  srcOffset?: number;
  writeWidth?: "controlled" | "fixed";
  controllable?: boolean;
  /** Offset of the callable fn-ptr (timer_list.function) for a `call` primitive. */
  funcPtrOffset?: number;
  conclusion?: string;
}

/** Mirror of core's `SprayPlan`. */
export interface KernelSprayPlan {
  primitive: string;
  bucketMatch?: boolean;
  contentControlled?: boolean;
  unprivileged?: boolean;
  sameCpuPinnable?: boolean;
  persistence?: "transient" | "persistent";
  viabilityReason?: string;
}

/** Mirror of core's `RootTailPlan`. */
export interface KernelRootTailPlan {
  tail: "modprobe_path" | "core_pattern" | "cred" | "fake-cred" | "workqueue-www";
  targetSymbol?: string;
  /** Resolved target symbol address as a `0x…` hex string (unslid under KASLR). */
  targetAddr?: string;
  /** Unslid kernel base (`_text`) as a `0x…` hex string, for slide computation. */
  unslidBase?: string;
  /** Whether KASLR (`RANDOMIZE_BASE`) is on for the target kernel. */
  kaslrOn?: boolean;
  /** Whether the chain has an established kernel-address leak. */
  hasLeak?: boolean;
  pathString?: string;
  byteFidelityOk?: boolean;
  dropUidTrigger?: boolean;
  /** `fake-cred` honesty flag: KASLR on + no kernel-text leak ⇒ text leak required. */
  hardenedNeedsTextLeak?: boolean;
  reason?: string;
}

/**
 * Verdict from the in-loop ("validate-on-save") deterministic check (#554).
 * Attached to {@link Finding.inlineValidation}. Lives in shared so both the
 * core attack loop (which writes it) and downstream consumers (triage oracle
 * layer) can read it without an import cycle.
 */
export interface InlineValidationVerdict {
  /** The deterministic oracle reproduced the exploit out-of-band. */
  confirmed: boolean;
  /**
   * The oracle could not run to a conclusion (harness/infra error, or the
   * inline check itself threw). Inconclusive is NEVER a refutation — the full
   * verification batch re-checks the finding later.
   */
  inconclusive: boolean;
  /** Short human-readable reason for the verdict. */
  reason: string;
  /** Concrete artifact the oracle reproduced (when confirmed). */
  evidence?: string;
  /** Oracle confidence (0–1) when confirmed. */
  confidence?: number;
}


/** Why a finding exists, in a form that can be searched for elsewhere. */
export interface RootCause {
  /** The class of bug, for example "SQL injection" or "missing authorization". */
  bugClass: string;
  /** The shape of the unsafe code: the sink and where its input comes from. */
  unsafePattern: { sink: string; source: string };
  /** What check or guard is missing at the site. */
  missingGuard: string;
  /** Where the control should live so every site is covered (a shared helper, a middleware, a type). */
  designOrigin: string;
}
