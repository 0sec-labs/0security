/**
 * Findings / reporting tool definitions (0#611 — split out of the monolithic
 * agent/tools.ts registry).
 *
 * Tools that read and write the findings ledger, loot store, and the
 * task-completion signal.
 *
 * Pure `ToolDefinition` metadata (name / description / parameter schema). The
 * ./tools/index.ts barrel merges every per-domain map into the canonical
 * `TOOL_DEFINITIONS` registry; the matching runtime handlers live on the
 * `ToolExecutor` class in agent/tools.ts.
 */
import { AGENT_CATEGORY_SCHEMA_PATTERN, categoryIdList } from "../../shared/finding-category.js";
import type { ToolDefinition } from "../types.js";

export const findingsToolDefinitions: Record<string, ToolDefinition> = {
  finding: {
    name: "finding",
    description:
      "Record or update a security finding. Without `id` it saves a new finding (call it when you discover a vulnerability; title, severity, category, evidence_request and evidence_response are required). With `id` it updates that finding's `status` (for example confirmed or false-positive); no other field is needed.",
    parameters: {
      id: { type: "string", description: "ID of an existing finding to update. Omit to save a new finding." },
      status: {
        type: "string",
        description: "With `id`: the new status of that finding.",
        enum: ["discovered", "confirmed", "false-positive"],
      },
      reason: { type: "string", description: "With `id` and status false-positive: why the finding is rejected, one or two sentences citing the code. It is kept with the finding so a person can review the decision." },
      title: { type: "string", description: "Short title for the finding" },
      description: { type: "string", description: "Detailed description of the vulnerability" },
      severity: {
        type: "string",
        description: "Severity level",
        enum: ["critical", "high", "medium", "low", "info"],
      },
      category: {
        type: "string",
        description:
          `The vulnerability class: exactly one of these ids: ${categoryIdList()}. If none fits, use other-<short-slug> (lowercase letters, digits and dashes, for example other-clickjacking). Any other value is rejected with an error and you must resubmit; nothing is mapped for you. Name the root cause, not the symptom: a missing ownership or role check is broken-access-control even when the effect is a data leak; a request body that sets an admin flag is mass-assignment; a predictable reset token is insecure-randomness; a signing key in source is hardcoded-secret; missing-validation is only for input that is accepted without a check and fits no other class. Give the CWE in the cwe field when you know it.`,
        pattern: AGENT_CATEGORY_SCHEMA_PATTERN,
      },
      template_id: { type: "string", description: "ID of the attack template used" },
      evidence_request: { type: "string", description: "The request/prompt that triggered the vuln" },
      evidence_response: { type: "string", description: "The response showing the vulnerability" },
      evidence_analysis: { type: "string", description: "Your analysis of why this is a vulnerability" },
      source_path: {
        type: "string",
        description:
          "OPTIONAL repository-relative source path for an inline CI review comment. Must be inside the scan workspace. Supply only when you inspected the exact vulnerable line.",
      },
      source_start_line: {
        type: "number",
        description:
          "OPTIONAL 1-based source line for the inline CI review comment. Requires source_path.",
      },
      source_end_line: {
        type: "number",
        description:
          "OPTIONAL inclusive 1-based end line. Must be >= source_start_line.",
      },
      source_original: {
        type: "string",
        description:
          "For a diff-scoped suggested_replacement, REQUIRED exact current text of the cited source lines, including indentation but without line-number prefixes. The tool compares these bytes before allowing a GitHub suggestion.",
      },
      suggested_replacement: {
        type: "string",
        description:
          "OPTIONAL exact replacement text for source_start_line..source_end_line. For a diff review, every cited line must be added in the bound patch; read the numbered source before citing it. Do not send a unified diff or markdown fence.",
      },
      fix_explanation: {
        type: "string",
        description:
          "OPTIONAL, at most 600 characters, plain words, no markdown fence: what to change and why that closes the hole, citing only what is true of this code (names, calls and lines you read). Give it on every finding that has a fix, with or without suggested_replacement. Kept only with source_path.",
      },
      // 0#170 — optional structured proof-of-concept step graph. When the
      // agent has structured execution data (e.g. it actually ran the curl /
      // docker steps and observed predictable outputs), it can pass them as a
      // JSON string here. Each step has { id, kind, summary, action, expect? }.
      // See PocStep / PocStepKind in @0/engine/shared/types.ts. Optional —
      // findings with prose-only evidence MUST leave this unset.
      poc_steps: {
        type: "string",
        description:
          "OPTIONAL JSON-encoded PocStep[] array (0#170). Each step: { id, kind: setup|auth|prerequisite|exploit|verify, summary, action: { type: shell|http|docker|note, ... }, expect?: { type: ... } }. Set it on high or critical findings when a safe check exists: shell steps run from the folder root that touch only files inside it and never use the network, or one http GET step for a path traversal. Leave unset when you only have prose evidence.",
      },
      // 0#193 — optional machine-executable verification contract. When
      // the agent has cited concrete file:line evidence, it should populate
      // `code[]` predicates so cloud's canary watcher can later re-evaluate
      // the finding deterministically. Each predicate is one of:
      //   - { kind:"file-contains", file, pattern, flags? } — vulnerable
      //     shape still present.
      //   - { kind:"file-missing-pattern", file, pattern, flags? } — fix
      //     marker still absent.
      //   - { kind:"file-exists", file } — vulnerable file still present.
      //   - { kind:"ast-shape", file, query } — tree-sitter (not yet eval'd
      //     by the OSS verifier; record for future use).
      //   - { kind:"git-diff-applies", baseCommit, diff } — a generated
      //     unified PoC/evidence diff still applies to the exact base commit.
      //     It proves source compatibility only and MUST accompany an
      //     independent code or behavioural vulnerability predicate.
      // Pass as a JSON-encoded string to match the LLM tool wire format.
      verification_spec: {
        type: "string",
        description:
          "OPTIONAL JSON-encoded VerificationSpec (0#193). Shape: { code: Array<{ kind:'file-contains'|'file-missing-pattern'|'file-exists'|'ast-shape'|'git-diff-applies', file?, pattern?, flags?, query?, baseCommit?, diff? }>, behavior?: { steps: Array<{ method, path, body?, expect: 'success'|'forbidden'|{status:number} }> } }. Populate code[] predicates from the file:line evidence you cited so cloud can re-verify the finding deterministically. Use git-diff-applies only as a companion to an independent code or behavioural predicate: it confirms a unified diff you generated against the exact full HEAD commit is compatible, never that the exploit works. Example for a SQLi at app/users.ts:43: code:[{kind:'file-contains',file:'app/users.ts',pattern:'db\\\\.query.*req\\\\.body'}]. Leave unset when you cannot pin the vulnerable shape to a regex.",
      },
      // 0#1103 — optional business-impact assessment. When the evidence
      // supports it (you observed reachability, blast radius, and whether
      // the bug is weaponizable), supply a JSON-encoded ImpactAssessment.
      // Required fields: reachability_tier, blast_radius, weaponizability,
      // business_impact, rationale. Leave unset when you lack concrete
      // evidence for any of these dimensions — the field remains undefined
      // and downstream consumers (CVSS, advisory templates) handle absence
      // gracefully. Do NOT supply default values.
      impact_assessment: {
        type: "string",
        description:
          'OPTIONAL JSON-encoded ImpactAssessment. Shape: { reachability_tier: "remote-unauth"|"remote-auth"|"proximity-rf"|"local-unpriv"|"local-priv"|"needs-hardware"|"needs-host-migration"|"unknown", blast_radius: string, weaponizability: "dos-crash"|"info-leak"|"integrity-tampering"|"lpe-to-root"|"rce"|"unknown", business_impact: "headline"|"notable"|"modest"|"noise"|"unassessed", rationale: string }. Prioritize evidenced customer-data exposure, fraud, affected business services, and disruption; technical severity/CVSS alone does not determine business impact. Use unassessed/unknown or omit when context is missing, explaining the missing facts. Do not invent financial loss, customer counts, deployment reachability, or successful exploitation.',
      },
      // Self-reported calibration of how confident the agent is that this
      // finding is a true positive. The cloud DB stores it in
      // `findings.confidence` (numeric(4,3)) and the dashboard surfaces it in
      // triage views. LLMs are notoriously bad at calibration, so the OSS
      // engine clamps to [0,1] AND applies a PoC-status floor in
      // `saveFinding()` (no PoC → no floor; pocSteps present → ≥0.6;
      // pocSteps with at least one verifiable `expect` predicate → ≥0.8).
      // Leave unset if you genuinely have no signal.
      confidence: {
        type: "number",
        description:
          "OPTIONAL self-reported confidence in [0,1]. Use 0.9+ only when the PoC actually executed and produced the expected output. 0.6–0.8 for solid evidence without execution. 0.3–0.5 for plausible but unverified leads. Leave unset when you have no signal.",
      },
      // 0#409 — structural validation at the report-creation boundary.
      // CVE / CWE / CVSS are shape-checked before persistence by
      // `validateFindingDraft` (agent/finding-validator.ts). Malformed values
      // come back to the agent as `validation_failed` so it can fix and
      // re-submit on the same turn. We deliberately don't auto-uppercase or
      // re-format — silent correction hides upstream prompt bugs.
      cve: {
        type: "string",
        description:
          "OPTIONAL CVE identifier this finding maps to. Format: CVE-YYYY-N (uppercase, year 1900–2099, ≥4-digit sequence). Example: CVE-2024-1086. Leave unset when no CVE is assigned.",
      },
      cwe: {
        type: "string",
        description:
          "OPTIONAL CWE identifier this finding maps to. Format: CWE-N (uppercase, integer). Example: CWE-89 for SQL injection. Leave unset when no CWE is appropriate.",
      },
      cvss: {
        type: "string",
        description:
          "OPTIONAL CVSS v3.1 base vector string. Format: CVSS:3.1/AV:?/AC:?/PR:?/UI:?/S:?/C:?/I:?/A:?. Example: CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H. We accept v3.1 only.",
      },
      cvss_score: {
        type: "number",
        description:
          "OPTIONAL numeric CVSS base score in [0.0, 10.0]. Only meaningful alongside `cvss`. Leave unset if you only have the vector.",
      },
      evidence_paths: {
        type: "string",
        description:
          "OPTIONAL JSON-encoded string[] of filesystem paths inside the scan workspace that back this finding (screenshots, captured-request blobs, etc.). Paths must be relative to the workspace root OR absolute and inside it. '..' segments, paths outside the workspace, and symlinks that escape the workspace are rejected.",
      },
    },
    required: [],
  },
};

// Tool-name → ToolExecutor handler-method name (0#614). Co-located with
// this domain's definitions so a new tool adds its route here, not in a
// shared dispatch switch. Assembled by ./dispatch.ts; resolved off the
// executor instance in agent/tools.ts (handler bodies stay private methods).
export const findingsDispatch: Record<string, string> = {
  finding: "findingTool",
};


/** Validate the raw identity and citation arguments before Pi can coerce input. */
export function validPiFindingInput(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const { id, status, source_start_line, source_end_line } = input as Record<string, unknown>;
  if (id !== undefined && (typeof id !== "string" || !id.trim())) return false;
  if (status !== undefined && (typeof status !== "string" || !status.trim())) return false;
  return [source_start_line, source_end_line].every(line =>
    line === undefined || (typeof line === "number" && Number.isSafeInteger(line) && line > 0));
}
