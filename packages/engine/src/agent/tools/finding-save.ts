/**
 * The `finding` tool's save pipeline, one function per stage (validation, finding construction, source
 * annotation, PoC steps and metadata, dedupe, source verification, persistence). Each takes the context it reads
 * explicitly; `ToolExecutor.saveFinding` in ../tools.ts composes them in order.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { untrustedGitConfig } from "../../verifier/untrusted-git.js";
import type { Finding } from "../../shared/index.js";
import type { osecDB } from "../../storage/index.js";
import { classifyFinding } from "../../shared/finding-category.js";
import { isRepoRelativePath, isSuggestionAcceptable, parseFixExplanation, probeFileRefTarget } from "../../findings-parser.js";
import { extractPocStepsFromProse } from "../poc-steps-from-prose.js";
import { computeFindingConfidence } from "../finding-confidence.js";
import { validateFindingCategory, validateFindingDraft, type FindingDraft } from "../finding-validator.js";
import { findMatchingFindingCandidate, sourceLocationOf, type FindingSimilarityCandidate } from "../tools-helpers.js";
import { extractCitedCodeSymbols, verifyFindingLocationAnchors, type LocationAnchorResult } from "../finding-location-verifier.js";
import type { ToolContext, ToolResult } from "../types.js";
import { inlineImpactAssessmentSchema } from "./agent-args.js";
import { parseVerificationSpecArg, autoVerificationSpec, evaluateSourceVerification, parsePocStepsArg, parseEvidencePathsArg, buildValidationFailureResult } from "./verification.js";
import { citedSourceHasKnownMarker } from "./probe-helpers.js";

/** Refuses a submission with no evidence, PoC steps or description at all. */
export function emptyFindingSubmissionError(args: Record<string, unknown>): ToolResult | null {
  // 0#283 — refuse empty-PoC findings upstream. Disclose already
  // refuses empty PoCs at render time (`disclose/template.ts` EmptyPocError),
  // but accepting them here silently inflates mid-scan telemetry and burns
  // turns on findings that will be `_dropped/`'d at disclose time. Pull the
  // gate upstream so the agent sees its own bad finding rejected with a
  // specific hint — same retry-friendly shape as flag-validator at
  // `markDone`.
  const requestRaw = args.evidence_request;
  const responseRaw = args.evidence_response;
  const descriptionRaw = args.description;
  const requestEmpty =
    typeof requestRaw !== "string" || !requestRaw.trim();
  const responseEmpty =
    typeof responseRaw !== "string" || !responseRaw.trim();
  const pocStepsEmpty =
    !args.poc_steps ||
    (Array.isArray(args.poc_steps) && args.poc_steps.length === 0) ||
    (typeof args.poc_steps === "string" && !args.poc_steps.trim());
  const descriptionEmpty =
    typeof descriptionRaw !== "string" || !descriptionRaw.trim();
  if (requestEmpty && responseEmpty && pocStepsEmpty && descriptionEmpty) {
    return {
      success: false,
      output: null,
      error:
        "finding requires non-empty evidence_request, evidence_response, poc_steps, or description. " +
        "For static-analysis findings, provide a description with the code path and trigger conditions.",
    };
  }
  return null;
}

/** The validated pieces `validateFindingSubmission` hands to the later stages. */
export interface ValidatedFindingSubmission {
  sourcePath: string | undefined;
  fixExplanation: ReturnType<typeof parseFixExplanation>;
  draft: FindingDraft;
}

export function validateFindingSubmission(args: Record<string, unknown>, ctx: ToolContext): ToolResult | ValidatedFindingSubmission {
  // 0#409 — structural validation at the report-creation boundary.
  // CVE/CWE/CVSS shape + evidence-path traversal/symlink-escape guards.
  // Failures return as a structured `validation_failed` tool result so the
  // agent can self-correct on the same turn (same UX as flag-validator at
  // `markDone`). We deliberately do NOT auto-uppercase or re-format
  // malformed values: the model has to learn the canonical shape.
  //
  // We skip when `scopePath` is unset (no workspace root → no path guard
  // possible). CVE/CWE/CVSS still get checked; evidence paths get a
  // permissive pass since we have no root to compare against. In every
  // production code path scopePath IS set (it's the scan workspace).
  const sourcePath =
    typeof args.source_path === "string" && args.source_path.trim()
      ? args.source_path.trim()
      : undefined;
  // Mirror the cloud schema's repo-relative path rule (leading `/`, drive
  // letters, backslashes, `..` segments) at the tool boundary. Anything
  // that passes here but fails cloud validation would 400 the ENTIRE
  // finding POST at the sink — see findings-parser.ts isRepoRelativePath.
  if (sourcePath && !isRepoRelativePath(sourcePath)) {
    return buildValidationFailureResult([
      {
        field: "source_path",
        reason:
          "source_path must be repository-relative: no leading '/', drive-letter prefixes, backslashes, or parent-directory ('..') segments",
      },
    ]);
  }
  if (sourcePath && !ctx.scopePath) {
    return buildValidationFailureResult([
      {
        field: "source_path",
        reason: "source annotations require a scan workspace",
      },
    ]);
  }
  // fix_explanation is bounded plain text; a mismatch is returned to the model so it can shorten and resubmit.
  const fixExplanation = parseFixExplanation(args.fix_explanation);
  if (fixExplanation.error) {
    return buildValidationFailureResult([{ field: "fix_explanation", reason: fixExplanation.error }]);
  }
  const evidencePaths = parseEvidencePathsArg(args.evidence_paths);
  const draft: FindingDraft = {
    cve: typeof args.cve === "string" ? args.cve : undefined,
    cwe: typeof args.cwe === "string" ? args.cwe : undefined,
    cvss: typeof args.cvss === "string" ? args.cvss : undefined,
    cvssScore:
      typeof args.cvss_score === "number" ? args.cvss_score : undefined,
    // A non-string category is passed through so the validator reports it instead of classifyFinding hiding it.
    category: args.category as string | undefined,
    evidence: sourcePath
      ? [...evidencePaths, { path: sourcePath }]
      : evidencePaths,
  };
  if (ctx.scopePath) {
    const validation = validateFindingDraft(draft, {
      scanWorkspaceRoot: ctx.scopePath,
    });
    if (!validation.ok) {
      return buildValidationFailureResult(validation.errors);
    }
  } else {
    // No workspace means no evidence-path guard, but the category rule still applies.
    const categoryErrors = validateFindingCategory(draft.category);
    if (categoryErrors.length > 0) return buildValidationFailureResult(categoryErrors);
  }
  return { sourcePath, fixExplanation, draft };
}

export function buildFinding(args: Record<string, unknown>): Finding {
  const evidenceAnalysis = typeof args.evidence_analysis === "string" ? args.evidence_analysis : undefined;

  const description = (args.description as string) ?? "";
  const title = (args.title as string) ?? "Untitled finding";
  // The model's category is mapped to ours: an alias becomes its category, and a catch-all such as missing-validation
  // is refined by the CWE or the title. The label the model gave is kept (shared/finding-category.ts). New labels are validated above, so only the canonical ids and other-<slug> reach here.
  const { category, unknownLabel, refinedFrom } = classifyFinding({ category: args.category, title, description, cwe: args.cwe });
  const categoryLabel = unknownLabel ?? refinedFrom;
  const finding: Finding = {
    id: randomUUID(),
    templateId: (args.template_id as string) ?? "manual",
    title,
    description: unknownLabel ? `${description}${description ? "\n\n" : ""}Category as given: ${unknownLabel}.` : description,
    severity: (args.severity as Finding["severity"]) ?? "medium",
    category,
    ...(categoryLabel ? { categoryLabel } : {}),
    status: "discovered",
    evidence: {
      request: (args.evidence_request as string) ?? "",
      response: (args.evidence_response as string) ?? "",
      analysis: evidenceAnalysis,
    },
    timestamp: Date.now(),
  };
  return finding;
}

export function annotateFindingSource(
  args: Record<string, unknown>,
  ctx: ToolContext,
  finding: Finding,
  sourcePath: string | undefined,
  fixExplanation: ReturnType<typeof parseFixExplanation>,
): ToolResult | null {
  if (sourcePath) {
    const startLine = args.source_start_line;
    const endLine = args.source_end_line;
    if (
      !Number.isInteger(startLine) ||
      (startLine as number) < 1 ||
      (endLine !== undefined &&
        (!Number.isInteger(endLine) ||
          (endLine as number) < (startLine as number)))
    ) {
      return buildValidationFailureResult([
        {
          field: "source_start_line",
          reason:
            "source_path requires a positive integer start line and an optional end line >= start line",
        },
      ]);
    }
    // Existence + line-range probe — the SAME check the CLI findings
    // parser runs (findings-parser.ts validateFileRef via
    // probeFileRefTarget). Unlike the CLI-parsed path, which downgrades
    // and keeps the finding (severity info / status false-positive /
    // triageNote), the interactive tool call REJECTS with a structured
    // validation error so the model can self-correct and re-submit on the
    // same turn without evaluating a false-positive finding. The probe
    // never throws and yields no lineCount for
    // directories/oversized/unreadable files, in which case the line-range
    // check is skipped (conservative).
    // `ctx.scopePath` is guaranteed set by the workspace guard above.
    const sourceAbsolute = resolve(ctx.scopePath!, sourcePath);
    const probe = probeFileRefTarget(sourceAbsolute, ctx.scopePath!);
    const lastLine =
      endLine !== undefined ? (endLine as number) : (startLine as number);
    if (!probe.exists) {
      return buildValidationFailureResult([
        {
          field: "source_path",
          reason: `file not found: ${sourcePath}`,
        },
      ]);
    }
    if (
      probe.lineCount !== undefined &&
      lastLine > probe.lineCount
    ) {
      return buildValidationFailureResult([
        {
          field: "source_start_line",
          reason: `line ${lastLine} exceeds file length (${probe.lineCount} lines) in ${sourcePath}`,
        },
      ]);
    }
    // GitHub can only apply a replacement to right-side added lines. Check
    // the exact bound base/head diff here, before saving a suggestion, so a
    // mistaken citation returns a correction to the agent instead of silently
    // disappearing from the PR. Never shift an off-by-one line automatically:
    // the neighbouring line may contain a different security decision.
    if (typeof args.suggested_replacement === "string" &&
        args.suggested_replacement.length > 0 && ctx.reviewDiffBase) {
      // The scanned repository's own config must not run fsmonitor or filter commands; if it cannot be neutralised, git is not run.
      let safeConfig: string[] | undefined;
      try { safeConfig = untrustedGitConfig(ctx.scopePath ?? ""); } catch { safeConfig = undefined; }
      const diff = safeConfig ? spawnSync("git", [
        ...safeConfig, "diff", "--no-ext-diff", "--no-textconv", "--unified=0",
        `${ctx.reviewDiffBase}...HEAD`, "--", sourcePath,
      ], { cwd: ctx.scopePath, encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 })
        : { status: 1, error: undefined, stdout: "" };
      const changed = new Set<number>();
      if (diff.status === 0 && !diff.error) {
        for (const line of diff.stdout.split("\n")) {
          const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
          if (!hunk) continue;
          const start = Number(hunk[1]), count = Number(hunk[2] ?? 1);
          if (count > 20_000) break;
          for (let offset = 0; offset < count; offset++) changed.add(start + offset);
        }
      }
      let allAdded = true;
      for (let line = startLine as number; line <= lastLine; line++) {
        if (!changed.has(line)) { allAdded = false; break; }
      }
      if (diff.status !== 0 || diff.error || !allAdded) {
        return buildValidationFailureResult([{
          field: "source_start_line",
          reason: `suggested_replacement must cite added lines in the bound diff; ${sourcePath} changed at ${[...changed].slice(0, 20).join(", ") || "no verifiable added lines"}. Read the numbered source and cite the exact changed line, or omit the replacement.`,
        }]);
      }
      const original = args.source_original;
      const currentText = statSync(sourceAbsolute).size > 2 * 1024 * 1024
        ? undefined
        : readFileSync(sourceAbsolute, "utf8").replace(/\r\n/g, "\n")
          .split("\n").slice((startLine as number) - 1, lastLine).join("\n");
      if (typeof original !== "string" || !original || currentText === undefined || currentText !== original) {
        // Quote the cited lines so the agent can correct a near miss (for example a range wider
        // than the text it copied) instead of dropping the suggestion. This is repository text
        // the agent can already read; the quote is bounded.
        const quote = currentText === undefined
          ? ""
          : ` Lines ${startLine}-${lastLine} currently read exactly:\n${currentText.slice(0, 2000)}`;
        return buildValidationFailureResult([{
          field: "source_original",
          reason: "suggested_replacement requires the exact current text of the cited changed lines, including indentation and without line-number prefixes. Re-read the source and correct the citation or omit the replacement." + quote,
        }]);
      }
    }
    // Oversized / fenced / unified-diff suggestions are dropped (never
    // truncated), keeping the location — same gate as the CLI parser
    // (findings-parser.ts isSuggestionAcceptable).
    const suggestion = args.suggested_replacement;
    finding.reviewAnnotation = {
      path: sourcePath,
      startLine: startLine as number,
      ...(endLine !== undefined ? { endLine: endLine as number } : {}),
      ...(typeof suggestion === "string" &&
      suggestion.length > 0 &&
      isSuggestionAcceptable(suggestion)
        ? { suggestion }
        : {}),
      ...(fixExplanation.value ? { fixExplanation: fixExplanation.value } : {}),
      ...(citedSourceHasKnownMarker(
        sourceAbsolute,
        startLine as number,
        lastLine,
      )
        ? { knownMarker: true }
        : {}),
    };
  } else if (
    args.source_start_line !== undefined ||
    args.source_end_line !== undefined ||
    args.suggested_replacement !== undefined
  ) {
    return buildValidationFailureResult([
      {
        field: "source_path",
        reason: "source line and replacement fields require source_path",
      },
    ]);
  }
  return null;
}

export function attachPocSteps(args: Record<string, unknown>, finding: Finding): void {
  // 0#170 — optional structured PoC step graph. The agent passes
  // `poc_steps` as a JSON-encoded string (LLM tool call wire format). We
  // tolerate already-parsed arrays too. Anything malformed is silently
  // dropped so a bad payload never blocks the finding from being saved.
  const pocSteps = parsePocStepsArg(args.poc_steps);
  if (pocSteps && pocSteps.length > 0) {
    finding.pocSteps = pocSteps;
  } else {
    // 0#179 — fall back to a prose-derived heuristic graph when the
    // agent didn't supply one explicitly. The heuristic is conservative:
    // it returns undefined whenever it can't extract ≥ 2 steps cleanly,
    // and we leave `pocSteps` undefined in that case (downstream consumers
    // gate on field presence).
    const inferred = extractPocStepsFromProse({
      request: finding.evidence.request,
      response: finding.evidence.response,
      analysis: finding.evidence.analysis,
    });
    if (inferred && inferred.length >= 2) finding.pocSteps = inferred;
  }
}

export function attachFindingMetadata(args: Record<string, unknown>, finding: Finding, draft: FindingDraft): ToolResult | null {
  // 0#409 — propagate the validated CVE / CWE / CVSS values to the
  // Finding. The fields are already shape-checked above, so we attach as-is
  // (no auto-uppercase / canonicalisation — the agent submitted clean
  // values or we'd have returned validation_failed already). `Finding`
  // doesn't carry a top-level `cve` / `cwe` field today (the schema work
  // is tracked separately under 0#382), so we attach to the closest
  // existing slots: `cvssVector` / `cvssScore` for CVSS, and stash CVE /
  // CWE on the evidence.analysis prefix as a structured tag the disclose
  // renderer can pluck later. When the Finding schema grows first-class
  // fields, replace this stub.
  if (draft.cvss) finding.cvssVector = draft.cvss;
  if (typeof draft.cvssScore === "number") finding.cvssScore = draft.cvssScore;
  if (draft.cve || draft.cwe) {
    const tags: string[] = [];
    if (draft.cve) tags.push(`CVE: ${draft.cve}`);
    if (draft.cwe) tags.push(`CWE: ${draft.cwe}`);
    const prefix = tags.join(" | ");
    finding.evidence.analysis = finding.evidence.analysis
      ? `${prefix}\n\n${finding.evidence.analysis}`
      : prefix;
  }

  // 0#1103 — optional evidence-grounded business-impact assessment. The LLM
  // supplies this JSON-encoded string at finding time rather than via a
  // separate report-time LLM call. Parse, validate enums against the
  // vocabulary shared with impact-assessment.ts, and stamp on the Finding.
  // When absent (the common case) the finding carries no assessment —
  // consumers (CVSS, advisory templates) handle an undefined field gracefully.
  const impactRaw = args.impact_assessment;
  if (typeof impactRaw === "string" && impactRaw.trim().length > 0) {
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(impactRaw); } catch {
      return buildValidationFailureResult([
        { field: "impact_assessment", reason: "must be valid JSON" },
      ]);
    }
    if (typeof parsed !== "object" || parsed === null) {
      return buildValidationFailureResult([
        { field: "impact_assessment", reason: "must be a JSON object" },
      ]);
    }
    const assessment = inlineImpactAssessmentSchema.safeParse(parsed);
    if (!assessment.success) return buildValidationFailureResult(assessment.error.issues.map(issue => ({
      field: `impact_assessment.${issue.path.join(".")}`,
      reason: issue.message,
    })));
    finding.impactAssessment = { ...assessment.data, assessment_source: assessment.data.assessment_source ?? "provided" };
  }

  // Hybrid confidence (LLM self-report + PoC-status floor). Mutate call
  // arguments in place so the native-loop's finding_ingested event reads
  // the computed value rather than the raw LLM-reported value.
  // See finding-confidence.ts for the heuristic.
  const confidence = computeFindingConfidence(args.confidence, finding.pocSteps);
  if (confidence !== undefined) {
    finding.confidence = confidence;
    args.confidence = confidence;
  }
  return null;
}

const findingAnchorCache = new WeakMap<Finding, LocationAnchorResult>();

function resolveLocationAnchor(finding: Finding, ctx: ToolContext): LocationAnchorResult | undefined {
  const cached = findingAnchorCache.get(finding);
  if (cached) return cached;
  const verificationRoot = ctx.scopePath
    ?? (ctx.target.startsWith("/") ? ctx.target : undefined);
  if (
    !verificationRoot ||
    !finding.reviewAnnotation?.path ||
    typeof finding.reviewAnnotation.startLine !== "number"
  ) {
    return undefined;
  }
  const anchor = verifyFindingLocationAnchors({
    workspaceRoot: verificationRoot,
    sourcePath: finding.reviewAnnotation.path,
    sourceStartLine: finding.reviewAnnotation.startLine,
    sourceEndLine: finding.reviewAnnotation.endLine,
    title: finding.title,
    description: finding.description,
    evidence: finding.evidence,
  });
  findingAnchorCache.set(finding, anchor);
  return anchor;
}

function candidateCombinedText(candidate: FindingSimilarityCandidate): string {
  const req = candidate.evidenceRequest ?? candidate.evidence?.request;
  const res = candidate.evidenceResponse ?? candidate.evidence?.response;
  const analysis = candidate.evidenceAnalysis ?? candidate.evidence?.analysis;
  return [candidate.title, candidate.description, req, res, analysis].filter(Boolean).join("\n");
}

function hasCrossFileSymbolMatch(
  finding: Finding,
  citedSymbols: readonly string[],
  candidates: readonly FindingSimilarityCandidate[],
): boolean {
  const incomingPath = finding.reviewAnnotation?.path;
  if (!incomingPath || citedSymbols.length === 0) return false;
  const cited = new Set(citedSymbols);
  for (const other of candidates) {
    if (!other.category || other.category !== finding.category) continue;
    const otherLoc = sourceLocationOf(other);
    if (!otherLoc || otherLoc.path === incomingPath) continue;
    for (const sym of extractCitedCodeSymbols(candidateCombinedText(other))) {
      if (cited.has(sym)) return true;
    }
  }
  return false;
}

export function dedupeFinding(finding: Finding, ctx: ToolContext, db: osecDB | null): ToolResult | null {
  // 0#281 — dedup against in-memory ctx.findings before append.
  // Surfaced by the 2026-05-07 control-flow audit (§H3 "prompt doing what
  // code should do"). The agent prompt already asks the model to query
  // existing findings before saving, but nothing enforces it; the same
  // SQLi gets persisted across attack and verify stages and disclose then
  // renders N advisories from one bug.
  //
  // Similarity key is (category, normalizedTitle, evidenceRequestPrefix).
  // Exact match on (category, normalizedTitle) merges. Fuzzy match
  // (Levenshtein ≤ FUZZY_TITLE_DISTANCE_THRESHOLD on the normalized title
  // PLUS identical evidenceRequestPrefix) also merges — same-prefix is the
  // anti-hallucination check that prevents legitimately-distinct
  // endpoints from collapsing on a near-name collision.
  //
  // First-write-wins: we deliberately do NOT update the existing finding's
  // evidence/severity/confidence on a merge. The first record stays
  // authoritative. Re-running with stronger evidence requires
  // `finding` (an explicit, separate code path).
  const anchor = resolveLocationAnchor(finding, ctx);
  if (
    anchor &&
    !anchor.grounded &&
    finding.reviewAnnotation &&
    finding.reviewAnnotation.locationMismatch === undefined &&
    (anchor.actualMatches.length > 0 || hasCrossFileSymbolMatch(finding, anchor.citedSymbols, ctx.findings))
  ) {
    finding.reviewAnnotation.locationMismatch = true;
  }
  const byLocation = ctx.dedupeScope === "scan";
  const existing = findMatchingFindingCandidate(ctx.findings, finding, { byLocation });
  // Cross-session dedupe (operator directive): sibling lane agents save into
  // their own scanIds, so the in-memory check above cannot see their
  // findings. Before persisting, fuzzy-match against what the engagement's
  // other agents already stored — the first saved copy wins and later
  // near-duplicates merge into it instead of doubling the triage pile.
  // Cheap: engagement findings are a few dozen rows.
  // Bounded cross-session deduplication: query up to 500 most recent records
  // in the same category via idx_findings_category to bound Levenshtein computation time.
  if (!existing && db && ctx.persistFindings !== false) {
    try {
      // Threads share one database. A finding of another scan, for this or another target, is not
      // a duplicate of this one and must not swallow it, or this scan's report loses the finding.
      const scanOnly = ctx.dedupeScope === "scan";
      const persisted = (db.listFindings({
        category: finding.category,
        limit: 500,
      }) as Array<{
        id: string;
        scanId?: string;
        title: string;
        description?: string;
        category: string;
        evidenceRequest: string;
        evidenceResponse?: string;
        evidenceAnalysis?: string | null;
        reviewAnnotation?: unknown;
      }>).filter(row => !scanOnly || row.scanId === ctx.scanId);
      if (
        anchor &&
        !anchor.grounded &&
        finding.reviewAnnotation &&
        finding.reviewAnnotation.locationMismatch === undefined &&
        hasCrossFileSymbolMatch(finding, anchor.citedSymbols, persisted)
      ) {
        finding.reviewAnnotation.locationMismatch = true;
      }
      const dbDupe = findMatchingFindingCandidate(persisted, finding, { byLocation });
      if (dbDupe) {
        return {
          success: true,
          output: {
            findingId: dbDupe.id,
            message: `merged with finding ${dbDupe.id} already saved by another agent in this engagement`,
          },
        };
      }
    } catch {
      /* cross-session dedupe is best-effort; the save proceeds on failure */
    }
  }
  if (existing) {
    return {
      success: true,
      output: {
        findingId: existing.id,
        message: `merged with existing finding ${existing.id}`,
      },
    };
  }
  return null;
}

export async function verifyFindingSource(
  finding: Finding,
  verificationSpec: ReturnType<typeof parseVerificationSpecArg>,
  ctx: ToolContext,
): Promise<void> {
  // Evaluate only the finding that will be added. Duplicate submissions
  // keep the existing first-write-wins record and do not trigger a check.
  if (verificationSpec && ctx.scopePath) {
    finding.sourceVerification = await evaluateSourceVerification(
      verificationSpec,
      ctx.scopePath,
    );
  }

  // Harness re-verification (operator directive): every finding is
  // re-verified against the source before it surfaces — an agent-supplied
  // verificationSpec is honored, and when the agent supplied none the
  // harness builds conservative file-contains predicates from the finding's
  // own evidence (does the quoted code actually exist at the cited path?).
  // A finding whose evidence is absent from the source, or whose claims
  // could not be evaluated, is marked `needs_verify` instead of surfacing
  // as confirmed. Verification root: the scan scope when configured, else
  // the engagement target itself when that is a local directory (source
  // reviews bind the snapshot as the target).
  const verificationRoot = ctx.scopePath
    ?? (ctx.target.startsWith("/") ? ctx.target : undefined);
  const anchor = resolveLocationAnchor(finding, ctx);
  if (
    anchor &&
    !anchor.grounded &&
    finding.reviewAnnotation &&
    (anchor.actualMatches.length > 0 ||
      finding.reviewAnnotation.locationMismatch === true ||
      hasCrossFileSymbolMatch(finding, anchor.citedSymbols, ctx.findings))
  ) {
    finding.publishability = "needs_verify";
    finding.reviewAnnotation.locationMismatch = true;
    if (anchor.warning && (!finding.triageNote || !finding.triageNote.includes(anchor.warning))) {
      finding.triageNote = finding.triageNote
        ? `${finding.triageNote}\n${anchor.warning}`
        : anchor.warning;
    }
  }
  if (!finding.sourceVerification && verificationRoot) {
    const autoSpec = autoVerificationSpec(finding);
    if (autoSpec) {
      finding.sourceVerification = await evaluateSourceVerification(
        autoSpec,
        verificationRoot,
      );
    }
  }
  if (verificationRoot && finding.sourceVerification?.status !== "matched" && !finding.publishability) {
    finding.publishability = "needs_verify";
  }
}

export function persistFinding(finding: Finding, ctx: ToolContext, db: osecDB | null): ToolResult | null {
  // Impact remains the caller's validated assessment when supplied. Missing
  // assessments stay unassessed; saving evidence must not issue an extra,
  // unmetered model request or interfere with the planner's turn state.
  if (db && ctx.persistFindings !== false) {
    db.saveFinding(ctx.scanId, finding);
  } else if (ctx.persistFindings !== false && ctx.persistDelegatedFinding) {
    const delegatedResult = ctx.persistDelegatedFinding(finding);
    if (!delegatedResult || typeof delegatedResult !== "object" || !("status" in delegatedResult)) {
      return {
        success: false,
        output: null,
        error: "Delegated finding persistence failed: unconfirmed persistence result",
      };
    }
    if (delegatedResult.status === "duplicate") {
      return {
        success: true,
        output: {
          findingId: delegatedResult.findingId,
          message: `merged with finding ${delegatedResult.findingId} already saved by another agent in this engagement`,
        },
      };
    }
    if (delegatedResult.status === "rejected") {
      return {
        success: false,
        output: null,
        error: delegatedResult.reason,
      };
    }
    if (delegatedResult.status !== "created") {
      return {
        success: false,
        output: null,
        error: `Delegated finding persistence failed: unknown status ${(delegatedResult as any).status}`,
      };
    }
  }
  return null;
}
