/**
 * The report of a scan: the findings a thread stored, in a versioned shape.
 *
 * A scan is a thread that follows the `scan` skill (docs/design/scan-as-a-thread.md). Findings
 * are stored under the thread's id by the `finding` tool, whoever in the thread recorded them
 * (the thread itself or a helper agent), so the report reads the store and never the transcript.
 */
import { createHash } from "node:crypto";
import { applySuppressions, type SuppressionDeclaration } from "./committed-suppressions-load.js";
import { categoryFamily, classifyFinding, countedFindings, findingTotals, totalsLine, type FindingTotals, classifyKnown, isReportableFinding, labelWithScope, orderByScope, prepareFlaw, sameFlawPrepared, type PreparedFlaw, type Finding, type KnownItem, type ScanCoverage, type ScanChildren, type ScanFileCoverage, type ScanKnownSummary, type ScanReport, type ScanTierInfo } from "@0/engine/shared";
import { labelBusinessContext, type BusinessContext } from "./business-context.js";
import { compareFindingsByBusinessContext } from "@0/engine/shared";
import { failureJson } from "./scan-failure.js";
import { tagCustomFindings } from "./scan-rules.js";
import type { ScopeDeclaration } from "./scan-steering.js";

export const SCAN_REPORT_SCHEMA_VERSION = 1;

const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type ScanSeverity = typeof SEVERITIES[number];
const rank = (severity: string): number => { const index = (SEVERITIES as readonly string[]).indexOf(severity); return index < 0 ? SEVERITIES.length : index; };

/**
 * What a scan used, in the report's `usage` member. Costs and tokens add up what the threads reported; a thread that
 * reported none is counted in `threads.unmeasured` and `costComplete` / `tokensComplete` turn false, so a missing
 * number is never read as zero and a total is never withheld because one thread was silent.
 */
export interface ScanUsage {
  costUsd: number;
  costComplete: boolean;
  inputTokens: number;
  outputTokens: number;
  tokensComplete: boolean;
  model: string;
  /** What the scan could spend (`budgetUsd`) and what it has spent in all its runs (a resumed scan adds to its earlier spend). */
  spentUsd: number | null;
  threads: { total: number; unmeasured: number };
  /** Batches whose units were all reviewed, of all the batches of the scan; an unbatched scan is one batch. */
  batches: { reviewed: number; total: number };
}

export interface ScanOutcome {
  sourceReview?: ScanReport["sourceReview"];
  /** A label that is the same on every machine: a git URL without credentials, or the folder's name. Never an absolute path. */
  target: string;
  /** Explicit operator declarations, used for work ordering only. */
  businessContext?: BusinessContext;
  /** The repository its per-repository rules were matched against. */
  businessRepository?: string;
  /** Where the scanned code was on this machine (the folder, and its real path); finding paths are made relative to it. */
  roots?: readonly string[];
  threadId: string;
  startedAt: string;
  completedAt: string;
  budgetUsd: number;
  costUsd?: number;
  /** Separate, per-invocation accounting for batch triage. */
  triage?: {
    status: "completed" | "failed" | "unconfirmed";
    budgetUsd: number;
    reportedSpendUsd: number | null;
    reportedCalls: number | null;
    model?: string;
  };
  /** Sum of actual reported input/output usage for this invocation, absent if any thread lacks usage. */
  tokens?: number;
  /** What the scan used, measured the same way for one thread and for batches (see `ScanUsage`). */
  usage?: ScanUsage;
  /** The thread stopped at its cost ceiling; the findings are partial. */
  budgetExhausted: boolean;
  /** The scan hit --timeout and was cancelled; the findings are partial. */
  timedOut?: boolean;
  /** SIGINT or SIGTERM ended the scan; the findings are partial. */
  interrupted?: boolean;
  /** --allow-partial: a scan that stopped early exits by its findings, and its report says "partial". */
  allowPartial?: boolean;
  /** A PR has no reviewable selection and its complete diff could not be established. */
  emptyPrSelection?: true;
  /** The thread failed or its answer was not backed by its checks. */
  failed: boolean;
  error?: string;
  /** Why the scan failed or stopped early, in plain words (cause and a short message without secrets). */
  failure?: { cause: string; message: string };
  /** PRAGMA quick_check of the scan database at the end of the run (osecDB.checkIntegrity()). Recorded in report.json; a failed check is reported, never fatal. */
  databaseIntegrity?: { ok: boolean; check: "quick_check"; message?: string };
  /** The thread's closing summary: coverage and what was not reached. */
  summary?: string;
  /** Set when more than one pass ran: how many were asked for, finished with a report, and could not finish. */
  passes?: { requested: number; completed: number; failed: number };
  /** Set when the scan ran in batches: what was and was not reviewed. */
  coverage?: ScanCoverage;
  /** Set when the scan ran as one thread: which source files it opened. */
  fileCoverage?: ScanFileCoverage;
  /** Set when a scan recorded nothing and did not open every source file: what it did not open. The report shows it as a warning. */
  shallowReview?: string;
  /** Set when the chosen skill kept a folder that would have been batched in one thread: batching and the batch coverage report were off. */
  unbatched?: string;
  /** The pattern scanners that ran before the model (their ids), for the evaluation sheet. */
  prepassTools?: readonly string[];
  /** Helper threads the scan thread (or its batch threads) started with spawn_agent. */
  children?: ScanChildren;
  /** Every pass's thread, first to last. */
  threadIds?: readonly string[];
  /** The tier map's decision for this scan, when a tier map applied. */
  tier?: ScanTierInfo;
  /** `--fail-on-skip`: a scan the tier skipped exits 1. */
  failOnSkip?: boolean;
  /** `--known`: what other tools already reported. Findings are labelled against it; `onlyNew` leaves the matched ones out. */
  known?: { items: readonly KnownItem[]; tools: readonly string[]; onlyNew?: boolean };
  savedKnownSummary?: ScanKnownSummary;
  retainedPolicyFailure?: true;
  /** `--scope` or `--repo-scope`: the declared scope. Findings it names out of scope are labelled, listed apart and left out of the counts and the exit code. */
  scope?: ScopeDeclaration;
  /** `--suppressions` or `--suppressions-ref`: committed accepted risks. Findings an active entry covers are labelled accepted, kept in every report and left out of the counts and the exit code. */
  suppressions?: SuppressionDeclaration;
  /** `--scope-sarif suppress`: SARIF results labelled out of scope carry a suppression. */
  scopeSarifSuppress?: boolean;
  /** Pre-pass hits from rules the user supplied with --rules; findings at the same rule or place are tagged. */
  customLeads?: readonly { ruleId: string; path?: string; startLine?: number; endLine?: number }[];
}

/** A path inside the scanned folder, relative to it with forward slashes; undefined when it points outside. */
export function repoRelativePath(path: string, roots: readonly string[] = []): string | undefined {
  let value = path.trim().replace(/\\/g, "/");
  for (const root of roots) {
    const base = root.replace(/\\/g, "/").replace(/\/+$/, "");
    if (base && (value === base || value.startsWith(`${base}/`))) { value = value.slice(base.length).replace(/^\/+/, ""); break; }
  }
  value = value.replace(/^(\.\/)+/, "");
  if (!value || value.startsWith("/") || /^[A-Za-z]:\//.test(value) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) || value.split("/").includes("..")) return undefined;
  return value;
}

/** Where a finding is, as a key that does not depend on the model's wording or on the machine: the same place in unchanged code. */
export function locationKey(relativePath: string, startLine: number): string {
  return createHash("sha256").update(`${relativePath}:${startLine}`).digest("hex").slice(0, 24);
}

/**
 * The stored finding with its path relative to the scanned folder, the category as its rule id (the tool stores
 * "manual"), and a location-based fingerprint. The stored fingerprint hashes the title and the evidence text, which the
 * model words differently on every run, and the SARIF key would also carry the absolute checkout path.
 */
function reportFinding(finding: Finding, roots: readonly string[]): Finding {
  const annotation = finding.reviewAnnotation;
  const path = annotation ? repoRelativePath(annotation.path, roots) : undefined;
  const located = annotation && path ? { ...annotation, path } : undefined;
  // A finding stored before the category rules, or imported, is filed under the same rules as a new one.
  const cwe = [...(finding.evidence.analysis ?? "").slice(0, 400).matchAll(/cwe[-_/ :]*0*(\d{1,5})\b/gi)].map(m => `CWE-${m[1]}`);
  const classified = classifyFinding({ category: finding.category, title: finding.title, description: finding.description, cwe });
  const category = classified.category;
  const label = finding.categoryLabel ?? classified.unknownLabel ?? classified.refinedFrom;
  return {
    ...finding,
    category,
    ...(label && label !== category ? { categoryLabel: label } : {}),
    templateId: finding.templateId === "manual" ? category : finding.templateId,
    ...(located ? { reviewAnnotation: located, fingerprint: `loc:${locationKey(located.path, located.startLine)}` } : { reviewAnnotation: undefined }),
  };
}

/** A finding that more than one pass found, merged: how many of the passes did, and which other findings it absorbed. */
/** With a rescan, `foundInScans` lists the scans (of `scansTotal` in the chain) that found it and `rescanStatus` says whether an earlier scan already had it. */
export type MergedFinding = Finding & { foundInPasses?: number; mergedFindingIds?: string[]; foundInScans?: string[]; scansTotal?: number; rescanStatus?: "new" | "already-known" };

const ADVISORY_ID = /\b(?:GHSA(?:-[a-z0-9]{4}){3}|CVE-\d{4}-\d{4,})\b/gi;
const advisoryIds = (title: string): Set<string> => new Set(title.match(ADVISORY_ID)?.map(id => id.toUpperCase()) ?? []);
/** Findings that name different advisories are separate records, even on one manifest line. */
const namesDifferentAdvisories = (a: string, b: string): boolean => {
  const left = advisoryIds(a), right = advisoryIds(b);
  return left.size > 0 && right.size > 0 && ![...left].some(id => right.has(id));
};

interface Cluster { path: string | undefined; title: string; start: number; end: number; passes: Set<number>; best: Finding; members: { finding: Finding; pass: number; prepared?: PreparedFlaw }[] }

const weight = (finding: Finding): number => (SEVERITIES.length - rank(finding.severity)) * 1_000_000 + finding.description.length + finding.evidence.request.length + finding.evidence.response.length + (finding.evidence.analysis?.length ?? 0);

const asInput = (finding: Finding) => ({ title: finding.title, category: finding.category, description: finding.description, evidenceAnalysis: finding.evidence.analysis, evidenceText: `${finding.evidence.request}\n${finding.evidence.response}`, ...(finding.reviewAnnotation ? { location: finding.reviewAnnotation } : {}) });

/**
 * The findings of several passes (or batches) over the same code as one list. Two findings are one flaw only on the
 * rules of `sameFlaw` (same file, overlapping lines, same category and CWE, alike titles, no differing parameter or
 * place named): the place alone never merges two findings, and a different category or CWE never does. A finding with
 * no location merges only on an identical title from another pass. A dismissed finding (false positive, accepted risk,
 * suppressed) is never merged with another. The survivor is the most severe, most detailed version; it records how many
 * passes found it and the id and title of each finding it absorbed, so nothing disappears from a report.
 * `dedupe: false` (the `--no-dedupe` flag) merges nothing.
 *
 * Work is bounded: each finding is classified once and compared only with earlier findings of the same file and category.
 */
/** How many lines apart two reports of one flaw in an imported file may be cited and still merge. */
export const IMPORTED_SITE_LINES = 2;

/**
 * One flaw in a file that several batches import, reported by each of them: the same file and category, cited within
 * IMPORTED_SITE_LINES of each other, with at least one of the two cited through an import. Each batch words the title
 * its own way and counts lines from its own reading, so the title similarity of sameFlawPrepared misses most of them.
 */
function sameImportedSite(cluster: Cluster, finding: Finding, start: number, end: number): boolean {
  if (!isReportableFinding(finding) || finding.category === "policy-violation") return false;
  const imported = finding.reviewAnnotation?.viaImport === true;
  return cluster.members.some(member => isReportableFinding(member.finding) && member.finding.category === finding.category
    && (imported || member.finding.reviewAnnotation?.viaImport === true)
    && !namesDifferentAdvisories(member.finding.title, finding.title)
    && Math.abs((member.finding.reviewAnnotation?.startLine ?? 0) - start) <= IMPORTED_SITE_LINES
    && Math.abs((member.finding.reviewAnnotation?.endLine ?? member.finding.reviewAnnotation?.startLine ?? 0) - end) <= IMPORTED_SITE_LINES);
}

export function mergePasses(passes: readonly (readonly Finding[])[], roots: readonly string[] = [], options: { dedupe?: boolean } = {}): MergedFinding[] {
  const dedupe = options.dedupe !== false;
  const clusters: Cluster[] = [];
  // Findings with a location are compared only within one file and category.
  const buckets = new Map<string, Cluster[]>();
  const unplaced: Cluster[] = [];
  passes.forEach((findings, pass) => {
    for (const raw of findings) {
      const finding = reportFinding(raw, roots);
      const location = finding.reviewAnnotation;
      const start = location?.startLine ?? 0;
      const end = location?.endLine ?? start;
      const title = finding.title.trim().toLowerCase();
      const mergeable = dedupe && isReportableFinding(finding);
      let prepared: PreparedFlaw | undefined;
      let key = "";
      let candidates: Cluster[] = unplaced;
      if (location) {
        prepared = prepareFlaw(asInput(finding));
        key = `${location.path}\0${categoryFamily(prepared.category)}`;
        candidates = buckets.get(key) ?? [];
      }
      let match: Cluster | undefined;
      if (mergeable) {
        for (const cluster of candidates) {
          if (!location) { if (!cluster.path && !cluster.passes.has(pass) && cluster.title === title && cluster.members.every(member => isReportableFinding(member.finding))) { match = cluster; break; } continue; }
          if (sameImportedSite(cluster, finding, start, end)) { match = cluster; break; }
          if (cluster.start > end || cluster.end < start) continue;
          if (cluster.members.some(member => isReportableFinding(member.finding) && member.prepared !== undefined && (finding.category !== "policy-violation" || !finding.templateId.startsWith("policy:") || finding.templateId === member.finding.templateId) && !namesDifferentAdvisories(member.finding.title, finding.title) && sameFlawPrepared(member.prepared, prepared!))) { match = cluster; break; }
        }
      }
      if (match) {
        match.passes.add(pass);
        match.members.push({ finding, pass, ...(prepared ? { prepared } : {}) });
        match.start = Math.min(match.start, start);
        match.end = Math.max(match.end, end);
        if (weight(finding) > weight(match.best)) match.best = finding;
      } else {
        const cluster: Cluster = { path: location?.path, title, start, end, passes: new Set([pass]), best: finding, members: [{ finding, pass, ...(prepared ? { prepared } : {}) }] };
        clusters.push(cluster);
        if (location) { const list = buckets.get(key); if (list) list.push(cluster); else buckets.set(key, [cluster]); } else unplaced.push(cluster);
      }
    }
  });
  return clusters.map(cluster => {
    const absorbed = cluster.members.map(member => member.finding).filter(member => member.id !== cluster.best.id);
    return { ...cluster.best, ...(passes.length > 1 ? { foundInPasses: cluster.passes.size } : {}), ...(absorbed.length ? { mergedFindingIds: absorbed.map(item => item.id), mergedFrom: absorbed.map(item => ({ id: item.id, title: item.title })) } : {}) };
  });
}

/** The findings with their status against the known set, those already known left out with --only-new, and the counts of all of them. */
export function markKnown<T extends Finding>(outcome: ScanOutcome, findings: readonly T[]): { findings: T[]; summary?: ScanKnownSummary } {
  if (!outcome.known) return { findings: [...findings], summary: outcome.savedKnownSummary };
  const marked = classifyKnown(findings, outcome.known.items) as unknown as T[];
  const tally = { new: 0, alreadyKnown: 0, confirmedIndependently: 0 };
  for (const finding of marked) { if (finding.knownStatus === "new") tally.new++; else { tally.alreadyKnown++; if (finding.confirmedIndependently) tally.confirmedIndependently++; } }
  const kept = outcome.known.onlyNew ? marked.filter(finding => finding.knownStatus === "new") : marked;
  const hidden = marked.length - kept.length;
  return { findings: kept, summary: { tools: [...outcome.known.tools], total: outcome.known.items.length, findings: tally, ...(hidden ? { hidden } : {}) } };
}

/** The findings an active committed suppression covers, labelled accepted. Nothing is removed. */
export function applySuppressionsOf<T extends Finding>(outcome: ScanOutcome, findings: readonly T[]): T[] {
  const at = Date.parse(outcome.completedAt);
  return applySuppressions(outcome.suppressions, findings, Number.isFinite(at) ? at : Date.now());
}

/** The findings with the declared scope's label (in-scope or out-of-scope) where an entry names them. Nothing is removed. */
export function applyScope<T extends Finding>(outcome: ScanOutcome, findings: readonly T[]): T[] {
  if (!outcome.scope) return [...findings];
  const now = Date.parse(outcome.completedAt);
  const at = Number.isFinite(now) ? now : Date.now();
  const { entries, source } = outcome.scope;
  return findings.map(finding => labelWithScope(finding, entries, source, at));
}

const outOfScopeOf = (findings: readonly Finding[]): Finding[] => findings.filter(finding => finding.scope === "out-of-scope");
/** The findings the counts and the exit code use: the one counting definition (see `findingTotals`). */
const inScopeOf = (findings: readonly Finding[]): Finding[] => countedFindings(findings);
const scopeSummary = (outcome: ScanOutcome) => outcome.scope ? { source: outcome.scope.source, inScope: outcome.scope.inScopeVectors, outOfScope: outcome.scope.outOfScopeVectors, ...(outcome.scope.unmatched ? { unmatchedEntries: outcome.scope.unmatched } : {}) } : undefined;

const count = (findings: readonly Finding[], severity: ScanSeverity) => findings.filter(finding => finding.severity === severity).length;
export { totalsLine, type FindingTotals };
const compareRank = (a: Finding, b: Finding): number => rank(a.severity) - rank(b.severity) || a.title.localeCompare(b.title);
/** In scope first (declared in-scope vectors before the rest), then findings outside the declared scope; each part by severity. */
const byRank = (findings: readonly Finding[]): Finding[] => orderByScope(findings, (a, b) => compareFindingsByBusinessContext(a, b) || compareRank(a, b));

export function applyBusinessContext<T extends Finding>(outcome: ScanOutcome, findings: readonly T[]): T[] {
  return outcome.businessContext ? findings.map(finding => labelBusinessContext(finding, outcome.businessContext!, outcome.target, outcome.businessRepository)) : [...findings];
}

/** The stored findings as every output of this scan sees them: reported paths, tags, known set, scope and business context; not yet ordered. */
export function shapeFindings(outcome: ScanOutcome, stored: readonly Finding[]): { shaped: Finding[]; known: ReturnType<typeof markKnown> } {
  const known = markKnown(outcome, applySuppressionsOf(outcome, applyScope(outcome, tagCustomFindings(stored.map(finding => reportFinding(finding, outcome.roots ?? [])), outcome.customLeads))));
  return { shaped: applyBusinessContext(outcome, known.findings), known };
}

/** The totals every output of the scan states (scan JSON, summary line, export, SARIF, markdown, Code Insights, exit code). */
export function scanTotals(outcome: ScanOutcome, stored: readonly Finding[]): FindingTotals {
  return findingTotals(shapeFindings(outcome, stored).shaped);
}

/** The shared report type the exporter understands (md, sarif, html, pdf), with this scan's facts on top of the stored rows. */
export function toScanReport(outcome: ScanOutcome, stored: ScanReport): ScanReport {
  const total = outcome.passes?.requested ?? 1;
  const { shaped: shapedFindings, known } = shapeFindings(outcome, stored.findings);
  const findings = byRank(shapedFindings.map(shaped => {
    const found = (shaped as MergedFinding).foundInPasses;
    // Rescan fields stay on the finding (JSON + SARIF properties). Only multi-pass still appends a description note.
    const note = total > 1 && found ? `Found in ${found} of ${total} scan passes.` : undefined;
    return note ? { ...shaped, description: `${shaped.description}\n\n${note}` } : shaped;
  }));
  const totals = findingTotals(findings);
  const source = outcome.sourceReview;
  const sourceCoverageWarnings = !outcome.coverage && source?.runner === "pi" && source.reviewed < source.files
    ? [{ stage: "report" as const, message: `Pi attested to reviewing ${source.reviewed} of ${source.files} selected source files.` }]
    : [];
  return {
    ...stored,
    // A remote-style label makes the exporters write repo-relative paths (a folder label is read as a checkout location).
    target: /^[A-Za-z][A-Za-z0-9+.-]*:|^git@/.test(outcome.target) ? outcome.target : `source:${outcome.target}`,
    startedAt: outcome.startedAt,
    completedAt: outcome.completedAt,
    durationMs: Math.max(0, Date.parse(outcome.completedAt) - Date.parse(outcome.startedAt)),
    findings,
    // The headline counts are the findings inside the declared scope; the labelled ones are listed apart.
    summary: { totalAttacks: 0, totalFindings: totals.total, ...totals.bySeverity },
    totals,
    ...(outcome.scope ? { scopeInfo: { source: outcome.scope.source, inScopeVectors: outcome.scope.inScopeVectors, outOfScopeVectors: outcome.scope.outOfScopeVectors, ...(outcome.scope.unmatched ? { unmatched: outcome.scope.unmatched } : {}), ...(outcome.scopeSarifSuppress ? { sarifSuppress: true } : {}) } } : {}),
    scanStatus: scanStatus(outcome),
    ...(outcome.failure ? { scanFailure: failureJson(outcome.failure) } : {}),
    ...(outcome.coverage ? { coverage: outcome.coverage } : {}),
    ...(outcome.fileCoverage ? { fileCoverage: outcome.fileCoverage } : {}),
    ...(outcome.sourceReview ? { sourceReview: outcome.sourceReview } : {}),
    ...(outcome.children ? { children: outcome.children } : {}),
    ...(outcome.tier ? { tier: outcome.tier } : {}),
    ...(known.summary ? { known: known.summary } : {}),
    // The stored rows carry a note that the export was rebuilt from a legacy record; a scan is not one.
    warnings: [...sourceCoverageWarnings, ...(outcome.tier?.skipped ? [{ stage: "report" as const, message: `Skipped by tier ${outcome.tier.name}${outcome.tier.reason ? `: ${outcome.tier.reason}` : ""}. Nothing was scanned.` }] : []), ...(outcome.tier?.prepassOnly ? [{ stage: "report" as const, message: `Tier ${outcome.tier.name} is pre-pass only: the findings are scanner hits, not reviewed by a model.` }] : []), ...(outcome.coverage && !outcome.coverage.complete ? [{ stage: "report" as const, message: `Partial review: ${outcome.coverage.statement}.${outcome.coverage.resume ? ` ${outcome.coverage.stoppedBy ? `Stopped (${outcome.coverage.stopStatus ?? "partial"}) by ${outcome.coverage.stoppedBy}. ` : ""}Continue with: ${outcome.coverage.resume}` : ""}` }] : []),...(outcome.failure?.cause === "provider_refusal" && !outcome.coverage && !outcome.failed ? [{ stage: "report" as const, message: outcome.failure.message }] : []),...(outcome.databaseIntegrity && !outcome.databaseIntegrity.ok ? [{ stage: "report" as const, message: `Database integrity check failed at the end of the run${outcome.databaseIntegrity.message ? `: ${outcome.databaseIntegrity.message}` : ""}. Stored findings may be incomplete.` }] : []),...(outcome.shallowReview ? [{ stage: "report" as const, message: outcome.shallowReview }] : []),...(outcome.unbatched ? [{ stage: "report" as const, message: outcome.unbatched }] : []),...(outcome.passes && outcome.passes.failed > 0 ? [{ stage: "report" as const, message: `${outcome.passes.failed} of ${outcome.passes.requested} scan passes could not finish; the findings may be incomplete.` }] : [])].concat(outcome.budgetExhausted ? [{ stage: "report" as const, message: `Stopped at the $${outcome.budgetUsd} budget; findings are partial.` }] : outcome.timedOut ? [{ stage: "report" as const, message: "Stopped at the time limit; findings are partial." }] : []),
    executionSuccessful: !outcome.failed,
    ...(outcome.costUsd !== undefined ? { estimatedCostUsd: outcome.costUsd } : {}),
    ...(outcome.budgetExhausted ? { costCeilingExceeded: true, exitReason: "cost_ceiling_exceeded" as const } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
  };
}

/** Whether the scan stopped before it reviewed everything: the budget, the time limit or units not reached. */
export function isPartial(outcome: ScanOutcome): boolean {
  return outcome.budgetExhausted || outcome.timedOut === true || outcome.interrupted === true
    || outcome.emptyPrSelection === true
    || (outcome.sourceReview?.partialPr === true && (outcome.sourceReview.files === 0 || outcome.allowPartial === true))
    || (outcome.coverage !== undefined && !outcome.coverage.complete)
    || (outcome.sourceReview?.runner === "pi" && (outcome.sourceReview.reviewed < outcome.sourceReview.files || (outcome.passes?.failed ?? 0) > 0));
}

/** The `status` of the JSON report. With --allow-partial every early stop is "partial"; the reason stays in `coverage` and the summary. */
export function scanStatus(outcome: ScanOutcome): string {
  if (outcome.interrupted) return "interrupted";
  if (outcome.failed) return "failed";
  if (outcome.tier?.skipped) return "skipped";
  if (outcome.tier?.prepassOnly) return "prepass_only";
  if (outcome.allowPartial && isPartial(outcome)) return "partial";
  return outcome.budgetExhausted ? "budget_exhausted" : outcome.timedOut ? "timed_out" : outcome.coverage?.stopStatus === "ceiling_stop" ? "ceiling_stop" : isPartial(outcome) ? "partial" : "complete";
}

/** The cost members of the scan JSON, the same for batched and unbatched scans: documented in docs/src/content/docs/data-flow.md. */
function usageJson(outcome: ScanOutcome, usage: ScanUsage): Record<string, unknown> {
  return {
    // The total only when every thread reported its cost; otherwise null (never a partial sum presented as the cost).
    // `usage.costUsd` is then what the threads that did report add up to, a lower bound.
    // Never read null as zero: `costKnown` says whether it is a total, `costLowerBoundUsd` is what is certain to have been spent.
    costUsd: usage.costComplete ? usage.costUsd : null,
    costKnown: usage.costComplete,
    costLowerBoundUsd: usage.costUsd,
    model: usage.model,
    partial: isPartial(outcome),
    batches: usage.batches,
    spentUsd: usage.spentUsd,
    usage: { costUsd: usage.costUsd, costComplete: usage.costComplete, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.inputTokens + usage.outputTokens, tokensComplete: usage.tokensComplete, threads: usage.threads },
  };
}

/** The documented JSON contract of `0 scan --format json`. Field names are stable within a schemaVersion. */
export function scanJson(outcome: ScanOutcome, stored: readonly Finding[]): Record<string, unknown> {
  const { shaped, known } = shapeFindings(outcome, stored);
  const findings = byRank(shaped);
  const totals = findingTotals(findings);
  const outside = outOfScopeOf(findings);
  return {
    schemaVersion: SCAN_REPORT_SCHEMA_VERSION,
    target: outcome.target,
    threadId: outcome.threadId,
    startedAt: outcome.startedAt,
    completedAt: outcome.completedAt,
    budgetUsd: outcome.budgetUsd,
    ...(outcome.usage ? usageJson(outcome, outcome.usage) : outcome.costUsd !== undefined ? { costUsd: outcome.costUsd } : {}),
    ...(outcome.triage ? { triage: outcome.triage } : {}),
    // Input plus output tokens of every thread of the scan, helper threads included (the session charges their calls to it).
    ...(outcome.tokens !== undefined ? { tokens: outcome.tokens } : {}),
    ...(outcome.threadIds && outcome.threadIds.length > 1 ? { threadIds: outcome.threadIds } : {}),
    ...(outcome.passes && outcome.passes.requested > 1 ? { passes: outcome.passes } : {}),
    status: scanStatus(outcome),
    ...(outcome.failure ? { failure: failureJson(outcome.failure) } : {}),
    ...(outcome.databaseIntegrity ? { databaseIntegrity: outcome.databaseIntegrity } : {}),
    ...(outcome.coverage ? { coverage: outcome.coverage } : {}),
    ...(outcome.fileCoverage ? { fileCoverage: outcome.fileCoverage } : {}),
    ...(outcome.sourceReview ? { sourceReview: outcome.sourceReview } : {}),
    ...(outcome.children ? { children: outcome.children } : {}),
    ...(outcome.tier ? { tier: outcome.tier } : {}),
    ...(known.summary ? { known: known.summary } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.shallowReview || outcome.unbatched ? { warnings: [outcome.shallowReview, outcome.unbatched].filter((text): text is string => text !== undefined) } : {}),
    ...(outcome.summary ? { summary: outcome.summary } : {}),
    // Headline counts are the findings inside the declared scope. Out-of-scope findings are counted apart and still listed.
    // Counted findings that cite no file and line: SARIF leaves them out by default (`--sarif-unlocated`), Code Insights does not annotate them.
    unlocatedFindings: totals.unlocated,
    // The same numbers as `totals`, in the shape earlier versions wrote.
    counts: { total: totals.total, ...totals.bySeverity },
    // The one counting definition, stated the same way in every output: docs/src/content/docs/findings.md.
    totals,
    ...(outcome.scope ? { scope: scopeSummary(outcome), outOfScopeCounts: { total: outside.length, critical: count(outside, "critical"), high: count(outside, "high"), medium: count(outside, "medium"), low: count(outside, "low"), info: count(outside, "info") } } : {}),
    findings: findings.map(finding => ({
      id: finding.id,
      // A hash of the file and first cited line, so a flaw in the same place of unchanged code keeps it from scan to scan
      // (it does not depend on how the model worded the finding). Absent when the finding cites no location.
      ...(finding.fingerprint?.startsWith("loc:") ? { fingerprint: finding.fingerprint.slice(4) } : {}),
      title: finding.title,
      ...(finding.ruleSource ? { ruleSource: finding.ruleSource } : {}),
      ...(finding.knownStatus ? { knownStatus: finding.knownStatus } : {}),
      ...(finding.triageStatus === "accepted" || finding.triageStatus === "suppressed" ? { triage: { status: finding.triageStatus, ...(finding.triageNote ? { reason: finding.triageNote } : {}), ...(finding.triageApprover ? { approver: finding.triageApprover } : {}), ...(finding.triageExpiresAt ? { expiresAt: finding.triageExpiresAt } : {}) } } : {}),
      ...(finding.confirmedIndependently ? { confirmedIndependently: true } : {}),
      ...(finding.knownBy ? { knownBy: finding.knownBy } : {}),
      severity: finding.severity,
      category: finding.category,
      ...(finding.businessContext ? { businessContext: finding.businessContext } : {}),
      status: finding.status,
      ...(finding.scope ? { scope: finding.scope, ...(finding.scopeReason ? { scopeReason: finding.scopeReason } : {}), ...(finding.scopeSource ? { scopeSource: finding.scopeSource } : {}) } : {}),
      // With several passes: how many of them found this flaw. A flaw only one pass found is real but less certain.
      ...((finding as MergedFinding).foundInPasses !== undefined ? { foundInPasses: (finding as MergedFinding).foundInPasses } : {}),
      // With a rescan: which scans found it, out of how many, and whether an earlier scan already had it.
      ...(finding.foundInScans ? { foundInScans: finding.foundInScans, scansTotal: finding.scansTotal, rescanStatus: finding.rescanStatus } : {}),
      ...(isReportableFinding(finding) ? {} : { dismissed: true }),
      ...(finding.mergedFrom?.length ? { alsoReportedAs: finding.mergedFrom, mergedFindingIds: finding.mergedFrom.map(item => item.id) } : {}),
      description: finding.description || finding.evidence.analysis || "",
      ...(finding.reviewAnnotation ? { location: { path: finding.reviewAnnotation.path, startLine: finding.reviewAnnotation.startLine, ...(finding.reviewAnnotation.baseRevision ? { baseRevision: finding.reviewAnnotation.baseRevision } : {}), ...(finding.reviewAnnotation.endLine !== undefined ? { endLine: finding.reviewAnnotation.endLine } : {}) } } : {}),
      evidence: finding.evidence,
      ...(finding.confidence !== undefined ? { confidence: finding.confidence } : {}),
      ...(finding.cvssScore !== undefined ? { cvssScore: finding.cvssScore } : {}),
      ...(finding.cvssVector ? { cvssVector: finding.cvssVector } : {}),
      ...(finding.impactAssessment ? { impact: finding.impactAssessment } : {}),
      // `explanation` is plain-language advice and may appear without a replacement; `replacement` is code for the cited lines.
      ...((finding.reviewAnnotation?.suggestion && !finding.reviewAnnotation.baseRevision) || finding.reviewAnnotation?.fixExplanation ? { suggestedFix: {
        ...(finding.reviewAnnotation.suggestion && !finding.reviewAnnotation.baseRevision ? { replacement: finding.reviewAnnotation.suggestion } : {}),
        ...(finding.reviewAnnotation.fixExplanation ? { explanation: finding.reviewAnnotation.fixExplanation } : {}),
      } } : {}),
    })),
  };
}

/**
 * Exit code: 1 for a failed scan or a finding at or above the threshold, 3 for a scan that stopped before it reviewed
 * everything (budget, time limit, units not reached), else 0. With `allowPartial` a partial scan exits by its findings only.
 */
export function scanExitCode(outcome: ScanOutcome, findings: readonly Finding[], failOn: ScanSeverity | undefined): number {
  if (outcome.failed || outcome.retainedPolicyFailure) return 1;
  // A refusal in any pass or batch comes again: a failure, not a stop that --resume or --allow-partial can clear.
  if (outcome.failure?.cause === "provider_refusal") return 1;
  // A refused batch will be refused again, so it is a failure, not a "not finished" stop that --resume or --allow-partial can clear.
  if ((outcome.coverage?.refusedBatches ?? 0) > 0) return 1;
  if (outcome.tier?.skipped) return outcome.failOnSkip ? 1 : 0;
  // With --only-new, a finding that was already known does not fail the run.
  findings = markKnown(outcome, findings.map(finding => reportFinding(finding, outcome.roots ?? []))).findings;
  // A finding the declared scope names out of scope is listed in the report but does not fail the run.
  findings = inScopeOf(applySuppressionsOf(outcome, applyScope(outcome, findings)));
  if (failOn && findings.some(finding => rank(finding.severity) <= rank(failOn))) return 1;
  // Units not reviewed mean the review is partial, whatever stopped it.
  return isPartial(outcome) && !outcome.allowPartial ? 3 : 0;
}

export const emptyStoredReport = (startedAt: string): ScanReport => ({ target: "", scanDepth: "default", startedAt, completedAt: startedAt, durationMs: 0, summary: { totalAttacks: 0, totalFindings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 }, findings: [], warnings: [] } as unknown as ScanReport);
