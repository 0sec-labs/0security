import { recordedPiSourceReview } from "./recorded-pi-source.js";
import { importedSourceCitation } from "./imported-source-citation.js";
/**
 * `0 findings verify`: a second look at findings, one fresh thread each (or a few findings in one file).
 *
 * Experimental. The thread gets only the finding's own text, not the scan that produced it, reads the code itself and
 * answers true-positive, false-positive, fixed, uncertain or duplicate. The answer is stored next to the finding as an
 * advisory record: the finding's severity and status do not change. Only `--apply` acts on it, and only for a
 * false-positive verdict that cites a concrete control, that the thread is highly confident in, and whose claim matched
 * the code.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Option, type Command } from "commander";
import { attackerImpactSentence, firstCitation, MAX_VERIFY_FINDINGS_PER_PROMPT, parseVerdicts, verifyPrompt, type RootCause, type VerifyPromptFinding } from "@0/engine/shared";
import { editFinding, haFindingsReadPath } from "../ha-finding-edits.js";
import { CoverageLedger, listOsecRunDatabasePaths, osecDB, resolveOsecDbPath, RecipeError, validateReplayRecipe, type FindingLiveVerification, type FindingModelVerification, type ModelVerdictConfidence, type ModelVerdict } from "@0/engine/storage";
import { consoleTransportOptions, type ConsoleClient, type ConsoleTransportOptions } from "../console-client.js";
import { trapInterrupts } from "../scan-interrupt.js";
import { threadErrorText, threadRefusal } from "../scan-failure.js";
import type { ProviderRefusalRecord } from "@0/engine/shared";
import { resolveFindingId, shortFindingId } from "../finding-id.js";
import { connect, DEFAULT_SCAN_MODEL_HELP, scanModelField, scanModelLabel, defaultScanDeps, type ScanDeps } from "./scan.js";
import { configureThreadWorkspace, waitForThread } from "./scan-wait.js";
import { finishWithError, UsageError } from "./output.js";
import { VariantBudget, defaultVariantStore, DEFAULT_VARIANT_BUDGET_USD, huntVariants, type HuntResult, type VariantParent, type VariantStore } from "./variants.js";
import { parseTargetsFile, renderLiveReport, runLiveVerification, selectTarget, LiveUsageError, type LiveCandidate, type LiveReport, type LiveRunOptions } from "../live-verify.js";
import { isAdmittedSmolvmWorkbench, type ResolveHost } from "@0/engine";
import { checkoutMetric } from "../metric-checkout.js";
import { appendRunMetric, type RunMetric } from "../run-metrics.js";
import { applyWorkflowDefaults } from "../workflow-defaults.js";
import { asJson, finishedThread } from "./thread-output.js";
import { loadGlobalSettings } from "../state/settings.js";
import { resolveTriageModel, triageProviderNotice } from "../triage-model.js";
import { classifyVerifyClarity } from "../verify-clarity.js";
import { consoleExecutionProfile } from "../console-execution.js";
import { REMOTE_PI_POLICY_VERIFICATION_CAPABILITY, REMOTE_PI_VERIFICATION_CAPABILITY, REMOTE_PI_VERIFICATION_SESSION } from "../remote-pi-verification.js";
import { recoverAttachedVerification, verifyOnAttachedPi } from "./verify-remote-pi.js";
import { verifyOnPi, type PiVerificationOutcome } from "./verify-pi.js";
import { retainedVerificationPolicy } from "./verify-policy.js";

const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const SKIP_STATUS = new Set(["fixed", "false-positive"]);
const SKIP_TRIAGE = new Set(["suppressed"]);
export const MAX_VERIFY_CONCURRENCY = 3;
const BUDGET_SPENT = "the total budget is spent";
/** `--apply` does not suppress a finding at or above this severity: a person decides those. Set from the measurement in docs/design/benchmark.md. */
const APPLY_BLOCKED_SEVERITIES: ReadonlySet<string> = new Set<string>(["critical", "high"]);

export interface VerifyCandidate {
  id: string; dbPath: string; fingerprint: string; title: string; severity: string; category: string; tool: string | null; description: string;
  scanId: string; /** The batched scan (`scan-1a2b3c4d`, the id the report prints) whose threads stored this finding; `scanId` is the thread's. */ ledgerScan?: string; status: string; triage: string; timestamp: number;
  path?: string; startLine?: number; endLine?: number; impact?: string; recoveredImportCitation?: true; sourceFolder?: string; piSourceReview?: true; baseRevision?: string;
  verification?: FindingModelVerification;
  /** The replay recipe and last live verdict, when the finding has either. Separate from `verification`. */
  live?: FindingLiveVerification;
  /** The stored root cause, when the finding has one. */
  rootCause?: RootCause;
  /** Set when this finding is itself a variant of another: it is never the start of a hunt. */
  variantOf?: string;
}

export interface VerifyDeps extends Pick<ScanDeps, "open" | "err" | "sleep" | "startConsole" | "gitRemote"> {
  out(text: string): void;
  loadCandidates(dbPath: string | undefined): VerifyCandidate[];
  save(candidate: VerifyCandidate, record: FindingModelVerification): void | Promise<void>;
  /** Store a replay recipe and/or live verdict next to the finding (`--live`). Never touches the static verdict. */
  saveLive?(candidate: VerifyCandidate, patch: FindingLiveVerification): void | Promise<void>;
  /** Read a small text file (the targets file, a recipe). */
  readText?(path: string): string;
  /** Replaces DNS for the live target, for tests. */
  liveResolve?: ResolveHost;
  /** Replaces the scoped fetch for the live target, for tests. */
  liveTransport?: LiveRunOptions["transport"];
  env?: NodeJS.ProcessEnv;
  piVerify?(input: Parameters<typeof verifyOnPi>[0]): Promise<PiVerificationOutcome | undefined>;
  /** Replaces reading the operator triageModel setting from the settings file, for tests. */
  loadTriageSetting?(): string | undefined;
  /** Atomically retain the bounded verdict and apply family triage when source and finding still match. */
  saveAndSuppress?(candidate: VerifyCandidate, record: FindingModelVerification, note: string, sourceCurrent: () => boolean): string | undefined | Promise<string | undefined>;
  /** Is there a file or folder at this path inside the folder? Never follows the path out of it. */
  exists(folder: string, relative: string): boolean;
  now(): Date;
  /** Record one run in the metrics file (counts and ids only). Absent in tests, so they write nothing. */
  metrics?(record: Omit<RunMetric, "version" | "ci">): void;
  /** Where root causes and variants are stored. Absent in tests that do not hunt, so they write nothing. */
  variants?: VariantStore;
}

export interface VerifyOptions extends ConsoleTransportOptions {
  sourceFile?: string;
  centralPolicyDigest?: string; attachedPolicyEnvelope?: string; folder?: string; policy?: string; severity?: string; category?: string; tool?: string; scan?: string; limit?: string; force?: boolean; apply?: boolean; dryRun?: boolean;
  /** `--live`: replay recipes against this running preview instead of the code-only check. */
  live?: string; targets?: string; skipOwnershipProof?: boolean; allowProduction?: string; acknowledgeHost?: string; allowMutating?: string; recipe?: string;
  variants?: boolean; variantBudget?: string; budget: string; perFinding: string; concurrency: string; batch: string; maxConsecutiveFailures: string; timeout: string; model?: string; provider?: string; reasoning?: string;
  /** Small/triage model for a first pass; unclear cases escalate to `--model`. Flag wins over ZERO_TRIAGE_MODEL and the triageModel setting. */
  triageModel?: string; format?: string; signal?: AbortSignal; engineReceipt?: string;
}

export interface VerifyItem {
  finding: string; title: string; severity: string; result: "verified" | "failed" | "skipped" | "planned";
  sourceHead?: string; sourceDigest?: string; sourceScope?: FindingModelVerification["sourceScope"]; sourcePath?: string; sourceFolder?: string; policyDigest?: string;
  verdict?: ModelVerdict; confidence?: ModelVerdictConfidence; claimMatchesCode?: boolean; advisorySeverity?: string; reasoning?: string; duplicateOf?: string; control?: string; threadId?: string; costUsd?: number;
  applied?: boolean; applyRefused?: string; reason?: string; /** Set when the model provider refused this check: nothing was reviewed. */ refusal?: ProviderRefusalRecord; rootCause?: RootCause; variants?: HuntResult;
}

export interface VerifyReport {
  folder: string; dryRun: boolean; selected: number; verified: number; failed: number; skipped: number;
  counts: Record<ModelVerdict, number>; applied: number; costUsd: number | null; /** Threads with no cost receipt, counted in costUsd at their spend ceiling. */ unpricedThreads?: number; tokens?: number; stoppedReason?: string; items: VerifyItem[]; variantsCreated?: number;
}

/** The metrics record of one verify run, or undefined when no thread ran (a dry run, or nothing selected). */
export function verifyMetric(report: VerifyReport, options: Pick<VerifyOptions, "model" | "budget">, startedAt: number, endedAt: number): Omit<RunMetric, "version" | "ci"> | undefined {
  const verified = report.items.filter(item => item.result === "verified");
  const attempted = verified.length + report.failed;
  if (report.dryRun || attempted === 0) return undefined;
  return {
    at: new Date(startedAt).toISOString(), command: "verify", model: scanModelLabel(options), budgetUsd: Number(options.budget), costUsd: report.costUsd,
    durationSeconds: Math.max(0, Math.round((endedAt - startedAt) / 1000)), findingsAttempted: attempted, findingsProposed: verified.length, checksPassed: null, findingsConfirmed: verified.filter(item => item.verdict === "true-positive").length,
    tokens: report.tokens ?? null, status: report.stoppedReason === BUDGET_SPENT ? "budget" : report.failed > 0 || report.stoppedReason ? "failed" : "ok", findingIds: verified.map(item => item.finding),
  };
}

const parseNumber = (name: string, text: string, rule: (n: number) => boolean, expected: string): number => {
  const value = Number(text);
  if (!Number.isFinite(value) || !rule(value)) throw new UsageError(`${name} must be ${expected}.`);
  return value;
};

/**
 * Where verification looks for findings: the one database named, or the shared one and every scan's. On a server
 * replica's host, the read copy of the shared record, which holds every replica's; edits then go to the record.
 */
function databasePaths(dbPath: string | undefined): string[] {
  if (dbPath) return [resolveOsecDbPath(dbPath)];
  const shared = haFindingsReadPath(dbPath);
  if (shared) return [shared];
  return [...new Set([...listOsecRunDatabasePaths(), resolveOsecDbPath()])];
}

/** Thread id to the id of the batched scan that ran it, from the coverage ledger of one database. */
function ledgerScanOfThreads(path: string): Map<string, string> {
  const owner = new Map<string, string>();
  let ledger: CoverageLedger | undefined;
  try { ledger = new CoverageLedger(path); for (const scan of ledger.recentScans(500)) for (const thread of scan.threadIds) owner.set(thread, scan.id); }
  catch { /* no readable ledger: findings are still selectable by thread id */ }
  finally { ledger?.close(); }
  return owner;
}

function readCandidates(dbPath: string | undefined): VerifyCandidate[] {
  const out: VerifyCandidate[] = [];
  for (const path of databasePaths(dbPath)) {
    if (!existsSync(path)) continue;
    const ledgerOf = ledgerScanOfThreads(path);
    const db = new osecDB(path);
    const scanSummaries = new Map<string, string | null>();
    try {
      for (const row of db.listFindings({ limit: 5000 }) as unknown as Array<Record<string, unknown>>) {
        const id = String(row.id);
        const recorded = db.getFindingReviewFields(id).reviewAnnotation;
        if (typeof row.scanId === "string" && !scanSummaries.has(row.scanId)) {
          scanSummaries.set(row.scanId, db.getScan(row.scanId)?.summary ?? null);
        }
        const scanSummary = typeof row.scanId === "string" ? scanSummaries.get(row.scanId) : undefined;
        const annotation = recorded ?? importedSourceCitation(scanSummary, row.evidenceRequest, row.evidenceAnalysis);
        const source = recordedPiSourceReview(scanSummary);
        let impact: string | undefined;
        try { impact = row.impactAssessment ? attackerImpactSentence({ impactAssessment: JSON.parse(String(row.impactAssessment)), category: String(row.category) }) : undefined; } catch { /* unreadable assessment: no impact text */ }
        const verification = db.getFindingModelVerification(id);
        const rootCause = db.getFindingRootCause(id);
        const live = db.getFindingLiveVerification(id);
        out.push({
          id, dbPath: path, fingerprint: String(row.fingerprint ?? id), title: String(row.title), severity: String(row.severity), category: String(row.category),
          tool: typeof row.tool === "string" ? row.tool : null, description: String(row.description ?? ""), scanId: String(row.scanId), ...(ledgerOf.has(String(row.scanId)) ? { ledgerScan: ledgerOf.get(String(row.scanId))! } : {}), status: String(row.status),
          triage: String(row.triageStatus ?? "new"), timestamp: Number(row.timestamp ?? 0),
          ...(annotation && typeof annotation.path === "string" && annotation.path ? { path: annotation.path, ...(typeof annotation.startLine === "number" ? { startLine: annotation.startLine } : {}), ...("endLine" in annotation && typeof annotation.endLine === "number" ? { endLine: annotation.endLine } : {}) } : {}),
          ...(!recorded && annotation ? { recoveredImportCitation: true as const } : {}),
          ...(source ? { piSourceReview: true as const } : {}),
          ...(recorded?.baseRevision ? { baseRevision: recorded.baseRevision } : {}),
          ...(source?.folder && (source.relativePaths || !annotation?.path) ? { sourceFolder: source.folder } : {}),
          ...(impact ? { impact } : {}),
          ...(verification ? { verification } : {}),
          ...(rootCause ? { rootCause } : {}),
          ...(live ? { live } : {}),
          ...(typeof row.variantOf === "string" && row.variantOf ? { variantOf: row.variantOf } : {}),
        });
      }
    } finally { db.close(); }
  }
  return out;
}

export const defaultVerifyDeps: VerifyDeps = {
  open: defaultScanDeps.open, err: defaultScanDeps.err, sleep: defaultScanDeps.sleep, startConsole: defaultScanDeps.startConsole,
  out: text => process.stdout.write(`${text}\n`),
  loadCandidates: readCandidates,
  piVerify: input => consoleExecutionProfile() === "local" ? verifyOnPi({ ...input, allowDirectorySnapshot: true }) : Promise.resolve(undefined),
  async save(candidate, record) {
    await editFinding(candidate.dbPath, candidate.id, db => db.setFindingModelVerification(candidate.id, record));
  },
  async saveLive(candidate, patch) {
    await editFinding(candidate.dbPath, candidate.id, db => db.setFindingLiveVerification(candidate.id, patch));
  },
  readText: path => readFileSync(path, "utf8"),
  async saveAndSuppress(candidate, record, note, sourceCurrent) {
    const staleSource = "the verified source is no longer the clean current commit";
    const changedInTransaction = new Error(staleSource);
    try {
      return await editFinding(candidate.dbPath, candidate.id, db => db.transaction(() => {
        const current = db.getFinding(candidate.id);
        const annotation = current ? db.getFindingReviewFields(candidate.id).reviewAnnotation : undefined;
        if (!current || (current.fingerprint ?? current.id) !== candidate.fingerprint || current.severity !== candidate.severity
            || current.status !== candidate.status || (current.triageStatus ?? "new") !== candidate.triage
            || current.title !== candidate.title || current.category !== candidate.category || (current.description ?? "") !== candidate.description
            || (current.variantOf ?? undefined) !== candidate.variantOf || annotation?.path !== candidate.path
            || annotation?.startLine !== candidate.startLine || annotation?.endLine !== candidate.endLine
            || JSON.stringify(db.getFindingModelVerification(candidate.id)) !== JSON.stringify(candidate.verification)) {
          return "the finding changed during verification";
        }
        const family = current.fingerprint ? db.getRelatedFindings(current.fingerprint) : [];
        if (family.some(row => APPLY_BLOCKED_SEVERITIES.has(row.severity.toLowerCase()))) {
          db.setFindingModelVerification(candidate.id, record);
          return "the finding family contains a high or critical finding";
        }
        if (!sourceCurrent()) {
          db.setFindingModelVerification(candidate.id, record);
          return staleSource;
        }
        db.updateFindingTriage(candidate.id, "suppressed", note);
        db.setFindingModelVerification(candidate.id, { ...record, applied: true });
        if (!sourceCurrent()) throw changedInTransaction;
        return undefined;
      }), { family: true });
    } catch (error) {
      if (error !== changedInTransaction) throw error;
      return staleSource;
    }
  },
  exists(folder, relative) {
    const root = resolve(folder);
    const full = resolve(root, relative);
    if (full !== root && !full.startsWith(root + sep)) return false;
    // The real path must stay inside the folder too: a symlink must not make a file outside it count as the control.
    try {
      const real = realpathSync(full);
      const realRoot = realpathSync(root);
      return (real === realRoot || real.startsWith(realRoot + sep)) && statSync(real) !== undefined;
    } catch { return false; }
  },
  now: () => new Date(),
  metrics: record => appendRunMetric(record),
  variants: defaultVariantStore(),
};

const toParent = (c: VerifyCandidate, rootCause?: RootCause): VariantParent => ({
  id: c.id, dbPath: c.dbPath, scanId: c.scanId, title: c.title, category: c.category, severity: c.severity, description: c.description,
  ...(c.path ? { path: c.path } : {}), ...(c.startLine ? { startLine: c.startLine } : {}), ...(c.endLine ? { endLine: c.endLine } : {}),
  ...((rootCause ?? c.rootCause) ? { rootCause: (rootCause ?? c.rootCause)! } : {}),
});

const emptyCounts = (): Record<ModelVerdict, number> => ({ "true-positive": 0, "false-positive": 0, fixed: 0, uncertain: 0, duplicate: 0 });
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The first sentence of a reasoning, for a note. */
export function firstSentence(text: string, max = 200): string {
  const flat = oneLine(text);
  const end = /[.!?](?=\s|$)/.exec(flat);
  const sentence = end ? flat.slice(0, end.index + 1) : flat;
  return sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence;
}

/** Why `--apply` may not suppress this finding on this verdict, or undefined when it may. */
export function applyRefusal(candidate: Pick<VerifyCandidate, "severity"> & { variantOf?: string }, record: Pick<FindingModelVerification, "verdict" | "reasoning" | "control" | "confidence" | "claimMatchesCode">, folder: string, exists: VerifyDeps["exists"]): string | undefined {
  if (record.verdict !== "false-positive") return "the verdict is not false-positive";
  // A missing value counts as not high and not matching: only an explicit high confidence and an explicit match suppress.
  if (record.confidence !== "high") return `the confidence is ${record.confidence ?? "not given"}, not high`;
  if (record.claimMatchesCode !== true) return record.claimMatchesCode === false ? "the finding's claim does not match the code, which may be weak anyway" : "the thread did not say whether the claim matches the code";
  const control = firstCitation(record.control);
  if (!control) return "no control is cited at path:line";
  if (!firstCitation(record.reasoning)) return "the reasoning cites no path:line";
  if (!exists(folder, control.path)) return `the cited control ${control.path} is not in the folder`;
  // A hunt caps the severity of a variant it records, so the severity above says little about how serious the site may be.
  if (candidate.variantOf) return "the finding is a variant found by a hunt, whose severity is capped; a person decides that";
  if (APPLY_BLOCKED_SEVERITIES.has(candidate.severity.toLowerCase())) return `the finding is ${candidate.severity}; a person decides that`;
  return undefined;
}

function select(all: VerifyCandidate[], ids: string[], options: VerifyOptions): { run: VerifyCandidate[]; skipped: VerifyItem[] } {
  const skipped: VerifyItem[] = [];
  const base = (c: VerifyCandidate) => ({ finding: c.id, title: c.title, severity: c.severity });
  let pool: VerifyCandidate[];
  const explicit = ids.length > 0;
  if (explicit) {
    pool = [];
    for (const id of ids) {
      let row: VerifyCandidate | undefined;
      try { row = resolveFindingId(all, id); } catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
      if (!row) throw new UsageError(`Finding '${id}' not found.`);
      if (!pool.includes(row)) pool.push(row);
    }
  } else {
    const severities = options.severity ? options.severity.split(",").map(s => s.trim().toLowerCase()).filter(Boolean) : undefined;
    for (const s of severities ?? []) if (!(SEVERITIES as readonly string[]).includes(s)) throw new UsageError(`--severity must be one of ${SEVERITIES.join(", ")} (comma-separated for several).`);
    const tool = options.tool?.toLowerCase();
    const category = options.category?.toLowerCase();
    // The newest row of each fingerprint: a finding seen by several scans is checked once.
    const latest = new Map<string, VerifyCandidate>();
    for (const c of all) { const seen = latest.get(c.fingerprint); if (!seen || seen.timestamp < c.timestamp) latest.set(c.fingerprint, c); }
    pool = [...latest.values()].filter(c => (!severities || severities.includes(c.severity.toLowerCase())) && (!category || c.category.toLowerCase() === category)
      && (!tool || (c.tool ?? "").toLowerCase() === tool) && (!options.scan || c.scanId.startsWith(options.scan) || (c.ledgerScan ?? "").startsWith(options.scan)));
  }
  const run: VerifyCandidate[] = [];
  for (const c of pool.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || (a.path ?? "").localeCompare(b.path ?? "") || a.id.localeCompare(b.id))) {
    const reason = SKIP_STATUS.has(c.status) ? `already ${c.status}` : SKIP_TRIAGE.has(c.triage) ? "suppressed" : c.verification && !options.force ? `already verified (${c.verification.verdict}); use --force to check again` : undefined;
    if (reason) { if (explicit || c.verification) skipped.push({ ...base(c), result: "skipped", reason }); continue; }
    run.push(c);
  }
  return { run, skipped };
}

/** Findings in one file go to one thread, up to `size`; the rest go alone. */
export function groupFindings(findings: VerifyCandidate[], size: number): VerifyCandidate[][] {
  const groups: VerifyCandidate[][] = [];
  const open = new Map<string, VerifyCandidate[]>();
  for (const c of findings) {
    const key = c.path && size > 1 ? `${c.sourceFolder ?? ""}\0${Boolean(c.piSourceReview)}\0${c.path}` : undefined;
    const group = key ? open.get(key) : undefined;
    if (group && group.length < size) { group.push(c); continue; }
    const fresh = [c];
    groups.push(fresh);
    if (key) open.set(key, fresh);
  }
  return groups;
}

interface ThreadOutcome extends PiVerificationOutcome { id?: string }

function incompleteVerification(thread: ThreadOutcome): string | undefined {
  if (thread.error) return threadErrorText(thread.error) ?? "Verification did not complete.";
  if (thread.timedOut) return "Verification timed out.";
  if (thread.budgetExhausted) return "Verification stopped at its budget.";
  if (thread.costUnknown) return "Verification usage is incomplete.";
  if (!thread.reply) return "the thread returned no answer";
}

function verificationClaims(group: VerifyCandidate[]): VerifyPromptFinding[] {
  return group.map(({ id, title, category, description, path, startLine, endLine, impact }) => ({
    id, title, category, description, path, startLine, endLine, impact,
  }));
}

function readVerdicts(thread: ThreadOutcome, group: VerifyCandidate[]) {
  const parsed = parseVerdicts(thread.reply, group.map(c => c.id));
  if (!thread.evidence) return parsed;
  const citesSource = (text?: string) => {
    const citation = firstCitation(text);
    if (!citation || citation.line < 1 || citation.line > (thread.evidence!.lines.get(citation.path) ?? 0)) return false;
    const ranges = thread.evidence!.excerpts?.get(citation.path);
    return !ranges || ranges.some(([start, end]) => citation.line >= start && citation.line <= end);
  };
  for (const [id, result] of parsed) {
    if (result.verdict !== "uncertain" && (!citesSource(result.reasoning)
        || (result.verdict === "false-positive" && !citesSource(result.control)))) {
      parsed.set(id, { finding: id, verdict: "uncertain", reasoning: "The verdict did not cite sufficient evidence in the pinned source." });
    }
  }
  return parsed;
}

async function runThread(client: ConsoleClient, deps: VerifyDeps, folder: string, group: VerifyCandidate[], options: VerifyOptions, budget: number, modelOptions: Pick<VerifyOptions, "model" | "provider" | "reasoning"> = options): Promise<ThreadOutcome> {
  if (options.signal?.aborted) return { tokens: 0, costUsd: 0, error: "Verification cancelled." };
  const deadline = Date.now() + Number(options.timeout) * 1000;
  const title = group.length === 1 ? `Verify: ${group[0]!.title}` : `Verify ${group.length} findings in ${group[0]!.path}`;
  const created = asJson(asJson(await client.request("POST", "/api/console/sessions", { runtime: { ...scanModelField(modelOptions), ...(modelOptions.provider ? { providerId: modelOptions.provider } : {}), ...(modelOptions.reasoning ? { reasoningEffort: modelOptions.reasoning } : {}) }, title: title.slice(0, 120), costCeilingUsd: budget })).session);
  const id = String(created.id);
  const path = `/api/console/sessions/${encodeURIComponent(id)}`;
  if (!await configureThreadWorkspace(client, path, folder, deadline, options.signal)) {
    return options.signal?.aborted
      ? { tokens: 0, costUsd: 0, error: "Verification cancelled." }
      : { tokens: 0, costUsd: 0, timedOut: true, error: "Verification timed out during session setup." };
  }
  const prompt = verificationClaims(group);
  await client.request("POST", `${path}/messages`, { text: verifyPrompt(prompt) });
  const { snapshot, timedOut, interrupted, unsettled } = await waitForThread(client, deps, id, deadline, false, () => options.signal?.aborted === true);
  if (unsettled) return { id, timedOut, costUnknown: true,
    error: interrupted ? "Verification cancelled before usage settled." : "Verification timed out before usage settled." };
  const done = finishedThread(snapshot);
  const costUsd = done.usage.costUnavailable !== true && typeof done.usage.costUsd === "number" && Number.isFinite(done.usage.costUsd) && done.usage.costUsd >= 0 ? done.usage.costUsd : undefined;
  const tokens = typeof done.usage.inputTokens === "number" && typeof done.usage.outputTokens === "number" ? done.usage.inputTokens + done.usage.outputTokens : undefined;
  return { id, ...(interrupted && costUsd === undefined ? { costUnknown: true } : {}), ...(done.reply ? { reply: done.reply } : {}), ...(done.failed ? { error: done.error ?? "Verification did not complete." } : {}), ...(costUsd !== undefined ? { costUsd } : {}), ...(tokens !== undefined ? { tokens } : {}), budgetExhausted: asJson(done.session).costCeilingExceeded === true, timedOut };
}

const MAX_LIVE_FILE_BYTES = 256 * 1024;

/**
 * `--live`: no thread, no model. Replays the recipes of the selected findings against one listed target and stores a
 * live verdict apart from the static one.
 */
export async function runVerifyLive(ids: string[], options: VerifyOptions, deps: VerifyDeps): Promise<LiveReport> {
  if (options.sourceFile !== undefined) throw new UsageError("--source-file is for advisory source verification.");
  const conflicting = (["apply", "force", "dryRun"] as const).filter(name => options[name]);
  if (conflicting.length) throw new UsageError(`--live does not take ${conflicting.map(name => `--${name === "dryRun" ? "dry-run" : name}`).join(", ")}.`);
  if (!options.targets) throw new UsageError("--live needs --targets <file>: the file that lists the origins you may test.");
  if (options.computer || options.engineUrl) throw new UsageError("0security findings verify --live reads findings on this machine; run it against the local console.");
  const read = deps.readText ?? ((path: string) => readFileSync(path, "utf8"));
  const readLimited = (what: string, path: string): string => {
    let text: string;
    try { text = read(path); } catch (error) { throw new UsageError(`Could not read ${what} ${path}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); }
    if (Buffer.byteLength(text) > MAX_LIVE_FILE_BYTES) throw new UsageError(`${what} ${path} is larger than ${MAX_LIVE_FILE_BYTES / 1024} KiB.`);
    return text;
  };
  let target: ReturnType<typeof selectTarget>;
  let allowEnv: string[] = [];
  try { const file = parseTargetsFile(readLimited("the targets file", options.targets)); allowEnv = file.allowEnv; target = selectTarget(file.targets, options.live!, options.allowProduction); }
  catch (error) { throw error instanceof LiveUsageError ? new UsageError(error.message) : error; }

  let recipe: ReturnType<typeof validateReplayRecipe> | undefined;
  if (options.recipe) {
    if (ids.length !== 1) throw new UsageError("--recipe attaches a recipe to one finding: name exactly one finding.");
    let raw: unknown;
    try { raw = JSON.parse(readLimited("the recipe", options.recipe)); } catch (error) { if (error instanceof UsageError) throw error; throw new UsageError(`The recipe ${options.recipe} is not valid JSON.`); }
    try { recipe = validateReplayRecipe(raw); } catch (error) { throw error instanceof RecipeError ? new UsageError(error.message) : error; }
  }

  const { run } = select(deps.loadCandidates(options.dbPath), ids, { ...options, force: true });
  if (recipe) { run[0]!.live = { ...run[0]!.live, recipe }; await deps.saveLive?.(run[0]!, { recipe }); }
  const withRecipe = run.filter(c => c.live?.recipe);
  if (ids.length && withRecipe.length < run.length) throw new UsageError(`Finding ${shortFindingId(run.find(c => !c.live?.recipe)!.id)} has no replay recipe. Attach one with --recipe <file>.`);
  const limit = options.limit === undefined ? Infinity : parseNumber("--limit", options.limit, n => Number.isInteger(n) && n >= 1, "a whole number of at least 1");
  const chosen: LiveCandidate[] = withRecipe.slice(0, limit).map(c => ({ id: c.id, title: c.title, severity: c.severity, recipe: c.live!.recipe! }));
  const byId = new Map(withRecipe.map(c => [c.id, c]));
  try {
    return await runLiveVerification(chosen, {
      target, allowEnv, ...(options.skipOwnershipProof ? { skipOwnershipProof: true } : {}), ...(options.allowProduction !== undefined ? { allowProduction: options.allowProduction } : {}), ...(options.acknowledgeHost !== undefined ? { acknowledgeHost: options.acknowledgeHost } : {}), ...(options.allowMutating !== undefined ? { allowMutating: options.allowMutating } : {}), ...(deps.env ? { env: deps.env } : {}), ...(deps.liveResolve ? { resolve: deps.liveResolve } : {}), ...(deps.liveTransport ? { transport: deps.liveTransport } : {}),
      sleep: deps.sleep, now: deps.now,
      save: (candidate, record) => deps.saveLive?.(byId.get(candidate.id)!, { live: record }),
    });
  } catch (error) {
    throw error instanceof LiveUsageError ? new UsageError(error.message) : error;
  }
}

export async function runVerify(ids: string[], options: VerifyOptions, deps: VerifyDeps, preset?: { client: ConsoleClient }): Promise<VerifyReport> {
  const started = Date.now();
  if ((options.computer || options.engineUrl) && !options.dryRun) {
    const { applyCentralPolicyToAttachedVerification } = await import("../central-policy/apply.js");
    options = await applyCentralPolicyToAttachedVerification(options, deps.err, deps.env ?? process.env);
  }
  const { report, metricFolder } = await runVerifyFlow(ids, options, deps, preset);
  const record = verifyMetric(report, options, started, Date.now());
  if (record) deps.metrics?.({ ...record, ...await checkoutMetric(metricFolder, deps.gitRemote) });
  return report;
}

function sameVerificationFolder(folder: string, recorded: string): boolean {
  if (folder === recorded) return true;
  try { return realpathSync(folder) === realpathSync(recorded); }
  catch { return false; }
}

function verificationFolder(cwd: string, recorded: string | undefined): string {
  if (!recorded) return cwd;
  try {
    const source = realpathSync(recorded);
    const path = relative(realpathSync(cwd), source);
    return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path) ? cwd : source;
  } catch {
    return cwd;
  }
}

async function runVerifyFlow(ids: string[], options: VerifyOptions, deps: VerifyDeps, preset?: { client: ConsoleClient }): Promise<{ report: VerifyReport; metricFolder?: string }> {
  const concurrency = parseNumber("--concurrency", options.concurrency, n => Number.isInteger(n) && n >= 1 && n <= MAX_VERIFY_CONCURRENCY, `a whole number from 1 to ${MAX_VERIFY_CONCURRENCY}`);
  const total = parseNumber("--budget", options.budget, n => n > 0, "a positive number of USD");
  const variantCap = parseNumber("--variant-budget", options.variantBudget ?? String(DEFAULT_VARIANT_BUDGET_USD), n => n > 0, "a positive number of USD");
  const gate = new VariantBudget(total);
  const perFinding = parseNumber("--per-finding", options.perFinding, n => n > 0, "a positive number of USD");
  const batch = parseNumber("--batch", options.batch, n => Number.isInteger(n) && n >= 1 && n <= MAX_VERIFY_FINDINGS_PER_PROMPT, `a whole number from 1 to ${MAX_VERIFY_FINDINGS_PER_PROMPT}`);
  const maxConsecutive = parseNumber("--max-consecutive-failures", options.maxConsecutiveFailures, n => Number.isInteger(n) && n >= 1, "a whole number of at least 1");
  const limit = options.limit === undefined ? Infinity : parseNumber("--limit", options.limit, n => Number.isInteger(n) && n >= 1, "a whole number of at least 1");
  parseNumber("--timeout", options.timeout, n => n > 0, "a positive number of seconds");
  const attached = Boolean(options.computer || options.engineUrl);
  if (options.localModel && !attached) throw new UsageError("--local-model requires --computer or --engine-url.");
  if (attached && (!options.folder || !/^(?:\/|[A-Za-z]:[\\/])/.test(options.folder))) {
    throw new UsageError("Engine verification requires an absolute --folder on the engine.");
  }
  if (options.engineReceipt !== undefined && (!attached || !ids.length || ids.length > MAX_VERIFY_FINDINGS_PER_PROMPT
    || !REMOTE_PI_VERIFICATION_SESSION.safeParse(options.engineReceipt).success)) {
    throw new UsageError("Engine receipt recovery requires a valid session ID, an attached engine, and the original finding IDs.");
  }
  if (attached && options.apply) throw new UsageError("Engine verification supports advisory verdicts. Apply requires a local checkout.");
  const { run: selected, skipped } = select(deps.loadCandidates(options.dbPath), ids, options);
  const baseFolder = options.folder !== undefined ? (attached ? options.folder : resolve(options.folder)) : process.cwd();
  const inferFolder = !attached && options.folder === undefined && options.sourceFile === undefined;
  const candidateFolders = new Map<string, string>();
  for (const candidate of selected) {
    candidateFolders.set(candidate.id, inferFolder ? verificationFolder(baseFolder, candidate.sourceFolder) : baseFolder);
  }
  const folderFor = (candidate: VerifyCandidate) => candidateFolders.get(candidate.id) ?? baseFolder;
  const commonFolder = selected[0] ? folderFor(selected[0]) : baseFolder;
  const folder = selected.every(candidate => folderFor(candidate) === commonFolder) ? commonFolder : baseFolder;
  if (!attached && !deps.exists(folder, ".")) throw new UsageError(`The folder ${folder} does not exist. Pass the folder that was scanned with --folder.`);

  let selectedAll = selected;
  if (options.sourceFile !== undefined) {
    if (ids.length !== 1 || options.apply || preset) {
      throw new UsageError("--source-file requires one finding ID and advisory Pi verification.");
    }
    if (!options.sourceFile || /[:\\\u0000-\u001f\u007f]/u.test(options.sourceFile)
        || options.sourceFile.split("/").some(part => !part || part === "." || part === "..")) {
      throw new UsageError("--source-file requires a repository-relative source path.");
    }
    if (selected.some(candidate => candidate.path && !candidate.recoveredImportCitation)) {
      throw new UsageError("--source-file is for findings without a structured source citation.");
    }
    selectedAll = selected.map(candidate => ({ ...candidate, path: options.sourceFile, startLine: undefined, endLine: undefined }));
    options = { ...options, variants: false };
  }
  const items = new Map<string, VerifyItem>();
  const base = (c: VerifyCandidate) => ({ finding: c.id, title: c.title, severity: c.severity });
  const queue: VerifyCandidate[] = [];
  for (const c of selectedAll) {
    const candidateFolder = folderFor(c);
    if (c.baseRevision) {
      items.set(c.id, { ...base(c), result: "skipped", reason: "The source citation refers to a deleted file in the PR base." });
      continue;
    }
    if (!attached && !options.sourceFile && c.sourceFolder && !sameVerificationFolder(candidateFolder, c.sourceFolder)) {
      items.set(c.id, { ...base(c), result: "skipped", reason: "This finding uses paths relative to its saved Pi scan folder. Pass that directory with --folder." });
      continue;
    }
    if (!attached && c.path && !deps.exists(candidateFolder, c.path)) { items.set(c.id, { ...base(c), result: "skipped", reason: `${c.path} is not in ${candidateFolder}; pass the scanned folder with --folder` }); continue; }
    if (queue.length >= limit) { items.set(c.id, { ...base(c), result: "skipped", reason: "beyond --limit; the next run continues here" }); continue; }
    queue.push(c);
  }
  const policyFile = options.policy;
  if (policyFile !== undefined) {
    if (preset || options.apply) throw new UsageError("--policy requires advisory verification.");
    options = { ...options, variants: false };
  }
  const policies = new Map(policyFile === undefined ? [] : queue.map(candidate => [candidate.id, retainedVerificationPolicy(policyFile, candidate)]));
  const groups = options.engineReceipt && queue.length ? [queue] : groupFindings(queue, batch);

  let connection: ReturnType<typeof connect> | undefined;
  let stop: (() => void) | undefined;
  const getClient = async (): Promise<ConsoleClient> => {
    if (preset) return preset.client;
    const connected = await (connection ??= attached ? deps.open(options).then(client => ({ client, stop: undefined })) : connect(options, deps));
    stop = connected.stop;
    return connected.client;
  };
  const localPi = !preset && !attached ? deps.piVerify : undefined;
  const workbenchPi = !preset && !attached && isAdmittedSmolvmWorkbench();
  const requirePi = !preset && Boolean(workbenchPi || options.provider || options.reasoning || options.policy || options.sourceFile);
  if (!options.dryRun && !options.signal?.aborted && !localPi && !requirePi && !attached
      && groups.some(group => group.every(candidate => !candidate.piSourceReview && !candidate.sourceFolder))) await getClient();
  const runCheck = async (group: VerifyCandidate[], allowance: number, modelOptions: VerifyOptions): Promise<ThreadOutcome> => {
    const folder = folderFor(group[0]!);
    if (options.signal?.aborted) return { tokens: 0, costUsd: 0, error: "Verification cancelled." };
    const policyInput = policies.size ? group.map(candidate => policies.get(candidate.id)!.input) : undefined;
    if (attached) {
      const client = await getClient();
      if (!await client.supportsCapability?.(policyInput ? REMOTE_PI_POLICY_VERIFICATION_CAPABILITY : REMOTE_PI_VERIFICATION_CAPABILITY)) {
        return { tokens: 0, costUsd: 0, error: "The selected engine lacks bounded source verification support." };
      }
      if (options.engineReceipt) return recoverAttachedVerification({ client, sessionId: options.engineReceipt, folder,
        findings: verificationClaims(group), policies: policyInput, centralPolicyDigest: options.centralPolicyDigest, signal: options.signal });
      return verifyOnAttachedPi({ client, folder, findings: verificationClaims(group), policies: policyInput, centralPolicyDigest: options.centralPolicyDigest, attachedPolicyEnvelope: options.attachedPolicyEnvelope, budget: allowance,
        timeoutMs: Number(options.timeout) * 1000, signal: options.signal,
        ...scanModelField(modelOptions, deps.env), provider: modelOptions.provider, reasoning: modelOptions.reasoning });
    }
    const pi = await localPi?.({
      ...(policyInput ? { policies: policyInput } : {}),
      folder, ...scanModelField(modelOptions, deps.env), provider: modelOptions.provider, reasoning: modelOptions.reasoning, findings: verificationClaims(group), inferSource: Boolean(options.folder || group[0]?.sourceFolder), budget: allowance, timeoutMs: Number(options.timeout) * 1000, apply: options.apply, signal: options.signal,
    });
    if (pi) return pi;
    if (options.signal?.aborted) return { tokens: 0, costUsd: 0, error: "Verification cancelled." };
    if (workbenchPi || options.sourceFile || group.some(candidate => candidate.piSourceReview || candidate.sourceFolder)) {
      return { tokens: 0, costUsd: 0, error: "The selected source could not be pinned for bounded Pi verification. Check --folder or use --source-file for an uncited finding." };
    }
    if (requirePi) return { tokens: 0, costUsd: 0, error: "The selected provider or reasoning effort requires bounded Pi verification for this source." };
    return runThread(await getClient(), deps, folder, group, options, allowance, modelOptions);
  };

  let stoppedReason: string | undefined;
  let tokensKnown = true;
  let spent = 0, reserved = 0, next = 0, consecutive = 0, finished = 0, tokens = 0;
  const waiting: Array<() => void> = [];

  const triageSetting = (() => { try { return (deps.loadTriageSetting ?? (() => loadGlobalSettings().triageModel))(); } catch { return undefined; } })();
  const triageResolved = resolveTriageModel({ flag: options.triageModel, setting: triageSetting, env: deps.env ?? process.env });
  const fullLabel = scanModelLabel(options);
  const smallModel = triageResolved.kind === "chosen" ? triageResolved.model : undefined;
  const smallFirst = !options.engineReceipt && smallModel !== undefined && smallModel !== fullLabel;
  const smallOptions = smallFirst ? { ...options, model: smallModel } : options;
  const smallLabel = smallModel ?? fullLabel;
  if (smallFirst && !options.dryRun && groups.length) {
    const notice = triageProviderNotice({ smallModel: smallModel!, mainModel: options.model, env: deps.env ?? process.env, receives: "the finding text and the code the thread reads" });
    if (notice) deps.err(notice);
  }

  const record = async (c: VerifyCandidate, group: VerifyCandidate[], thread: ThreadOutcome, parsed: ReturnType<typeof parseVerdicts>, modelLabel: string): Promise<{ item: VerifyItem; failed: boolean }> => {
    const share = thread.costUsd !== undefined ? Number((thread.costUsd / group.length).toFixed(6)) : undefined;
    const got = parsed.get(c.id);
    let verdict: ModelVerdict; let reasoning: string; let failed = false;
    let duplicateOf: string | undefined; let control: string | undefined; let advisory: string | undefined; let confidence: FindingModelVerification["confidence"]; let claimMatchesCode: boolean | undefined;
    if (!got) {
      verdict = "uncertain"; reasoning = `no verdict returned${thread.budgetExhausted ? " (the thread stopped at its budget)" : thread.timedOut ? " (the thread timed out)" : ""}`; failed = true;
    } else {
      verdict = got.verdict; reasoning = got.reasoning; control = got.control; advisory = got.severity; confidence = got.confidence; claimMatchesCode = got.claimMatchesCode;
      if (verdict === "duplicate") {
        const target = got.duplicateOf ? group.find(other => other.id !== c.id && (other.id === got.duplicateOf || shortFindingId(other.id) === got.duplicateOf || other.id.startsWith(got.duplicateOf!))) : undefined;
        if (target) duplicateOf = target.id;
        else { verdict = "uncertain"; reasoning = `the thread called this a duplicate of a finding that is not in the same batch (${got.duplicateOf ?? "none named"}). ${reasoning}`; }
      }
    }
    const policyDigest = got && thread.evidence ? policies.get(c.id)?.policyDigest : undefined;
    const evidencePaths = thread.evidence?.lines;
    const sourcePath = c.path ? (evidencePaths?.has(c.path) ? c.path : undefined)
      : group.length === 1 && evidencePaths?.size === 1 ? evidencePaths.keys().next().value : undefined;
    const sourceRepositoryPath = sourcePath && thread.evidence?.repositoryPrefix !== undefined
      ? thread.evidence.repositoryPrefix + sourcePath : undefined;
    const source = thread.evidence ? { ...(sourcePath ? { sourcePath } : {}), ...(sourceRepositoryPath ? { sourceRepositoryPath } : {}), ...(thread.evidence.head ? { sourceHead: thread.evidence.head } : {}), ...(thread.evidence.sourceDigest ? { sourceDigest: thread.evidence.sourceDigest } : {}), ...(policyDigest ? { policyDigest } : {}),
      sourceScope: thread.evidence.applyCurrent ? "repository-source" as const
        : thread.evidence.excerpts?.size ? "finding-excerpts" as const : "finding-files" as const } : {};
    const stored: FindingModelVerification = {
      ...source,
      verdict, reasoning, verifiedAt: deps.now().toISOString(), model: thread.model ?? modelLabel,
      ...(duplicateOf ? { duplicateOf } : {}), ...(control ? { control } : {}), ...(advisory ? { advisorySeverity: advisory } : {}),
      ...(confidence ? { confidence } : {}), ...(claimMatchesCode !== undefined ? { claimMatchesCode } : {}),
      ...(thread.id ? { threadId: thread.id } : {}), ...(share !== undefined ? { costUsd: share } : {}),
    };
    let applied = false; let applyRefused: string | undefined;
    let storedTransactionally = false;
    if (options.apply && verdict === "false-positive") {
      applyRefused = c.recoveredImportCitation ? "automatic suppression requires a structured source citation" : applyRefusal(c, stored, folderFor(c), deps.exists);
      if (!applyRefused) {
        const sourceCurrent = thread.evidence?.applyCurrent;
        if (!sourceCurrent || !deps.saveAndSuppress) applyRefused = "verification had no complete pinned source for automatic suppression";
        else {
          applyRefused = await deps.saveAndSuppress(c, stored, `False positive (model-verified): ${firstSentence(reasoning)}`, sourceCurrent);
          applied = !applyRefused;
          storedTransactionally = true;
        }
      }
    }
    if (!storedTransactionally) await deps.save(c, stored);
    // The root cause of a real finding seeds the variant hunt; it is stored whether or not a hunt follows.
    const rootCause = verdict === "true-positive" ? got?.rootCause : undefined;
    if (rootCause && deps.variants) {
      try { await deps.variants.saveRootCause(toParent(c, rootCause), rootCause); c.rootCause = rootCause; }
      catch (error) { deps.err(`warning: could not store the root cause (${error instanceof Error ? error.message.split("\n")[0] : "unknown error"})`); }
    }
    return { failed, item: { ...base(c), result: "verified", verdict, reasoning, ...source, ...(folderFor(c) !== folder ? { sourceFolder: folderFor(c) } : {}), ...(confidence ? { confidence } : {}), ...(claimMatchesCode !== undefined ? { claimMatchesCode } : {}), ...(rootCause ? { rootCause } : {}), ...(advisory ? { advisorySeverity: advisory } : {}), ...(duplicateOf ? { duplicateOf } : {}), ...(control ? { control } : {}), ...(thread.id ? { threadId: thread.id } : {}), ...(share !== undefined ? { costUsd: share } : {}), ...(applied ? { applied } : {}), ...(applyRefused ? { applyRefused } : {}) } };
  };

  const charge = (thread: ThreadOutcome, allowance: number) => {
    gate.record(thread.costUsd, thread.costUnknown ? undefined : thread.tokens === 0 ? 0 : allowance); spent = gate.spent; tokens += thread.tokens ?? 0;
    if (thread.tokens === undefined) tokensKnown = false;
    if (!gate.known) stoppedReason = gate.stoppedReason;
  };

  const work = async () => {
    while (!options.dryRun) {
      if (options.signal?.aborted) { stoppedReason = "verification interrupted"; return; }
      const group = groups[next];
      if (!group || stoppedReason) return;
      const allowance = options.engineReceipt ? 0 : Math.min(perFinding * group.length, total - spent - reserved);
      if (!options.engineReceipt && allowance < 0.01) {
        if (reserved === 0) { stoppedReason ??= BUDGET_SPENT; return; }
        await new Promise<void>(resolveWait => waiting.push(resolveWait));
        continue;
      }
      next++; reserved += allowance;
      let thread: ThreadOutcome = {};
      let failure: string | undefined;
      try { thread = await runCheck(group, allowance, smallOptions); }
      catch (error) { failure = error instanceof Error ? error.message.split("\n")[0]! : String(error); }
      reserved -= allowance; charge(thread, allowance);
      if (options.signal?.aborted) failure = "Verification cancelled.";
      let failed = false;
      const incomplete = failure ?? incompleteVerification(thread);
      if (incomplete) {
        // The thread itself did not run to an answer: nothing is stored, so the next run tries again.
        failed = true;
        for (const c of group) items.set(c.id, { ...base(c), result: "failed", reason: incomplete, ...(!failure && threadRefusal(thread.error) ? { refusal: threadRefusal(thread.error)! } : {}), ...(thread.id ? { threadId: thread.id } : {}) });
      } else {
        const parsed = readVerdicts(thread, group);
        const escalate: VerifyCandidate[] = [];
        for (const c of group) {
          if (!smallFirst) {
            const outcome = await record(c, group, thread, parsed, fullLabel);
            items.set(c.id, outcome.item);
            if (outcome.failed) failed = true;
            continue;
          }
          const clarity = classifyVerifyClarity(parsed.get(c.id));
          if (clarity.clarity === "clear") {
            const outcome = await record(c, group, thread, parsed, smallLabel);
            items.set(c.id, outcome.item);
            if (outcome.failed) failed = true;
          } else {
            escalate.push(c);
          }
        }
        if (escalate.length && !stoppedReason) {
          const escalateAllowance = Math.min(perFinding * escalate.length, total - spent - reserved);
          if (escalateAllowance < 0.01) {
            // No budget left for the full model: keep the small-model reply as recorded uncertain/failed.
            for (const c of escalate) {
              const outcome = await record(c, escalate, thread, parsed, smallLabel);
              items.set(c.id, outcome.item);
              if (outcome.failed) failed = true;
            }
            if (reserved === 0 && total - spent < 0.01) stoppedReason ??= BUDGET_SPENT;
          } else {
            reserved += escalateAllowance;
            let fullThread: ThreadOutcome = {};
            let fullFailure: string | undefined;
            try { fullThread = await runCheck(escalate, escalateAllowance, options); }
            catch (error) { fullFailure = error instanceof Error ? error.message.split("\n")[0]! : String(error); }
            reserved -= escalateAllowance; charge(fullThread, escalateAllowance);
            if (options.signal?.aborted) fullFailure = "Verification cancelled.";
            const fullIncomplete = fullFailure ?? incompleteVerification(fullThread);
            if (fullIncomplete) {
              failed = true;
              for (const c of escalate) items.set(c.id, { ...base(c), result: "failed", reason: fullIncomplete, ...(!fullFailure && threadRefusal(fullThread.error) ? { refusal: threadRefusal(fullThread.error)! } : {}), ...(fullThread.id ? { threadId: fullThread.id } : {}) });
            } else {
              const fullParsed = readVerdicts(fullThread, escalate);
              for (const c of escalate) {
                const outcome = await record(c, escalate, fullThread, fullParsed, fullLabel);
                items.set(c.id, outcome.item);
                if (outcome.failed) failed = true;
              }
            }
          }
        }
      }
      if (failed) consecutive++; else consecutive = 0;
      if (!stoppedReason && consecutive >= maxConsecutive) stoppedReason = `${consecutive} checks in a row returned no verdict`;
      for (const wake of waiting.splice(0)) wake();
      finished++;
      deps.err(`${finished}/${groups.length} ${group.map(c => items.get(c.id)!.verdict ?? items.get(c.id)!.result).join(", ")}: ${group[0]!.title}${group.length > 1 ? ` (+${group.length - 1})` : ""}`);
    }
  };
  try {
    await Promise.all(Array.from({ length: concurrency }, work));
    // A real finding is the seed of a hunt for the same bug at other sites. The hunts run one after another after the checks.
    if (!attached && deps.variants && !options.signal?.aborted && !options.dryRun && options.variants !== false) {
      for (const group of groups) for (const c of group) {
        const item = items.get(c.id);
        if (options.signal?.aborted || item?.verdict !== "true-positive" || c.variantOf) continue;
        const allowance = gate.allowance(variantCap);
        if (allowance <= 0) {
          item.variants = { created: [], skipped: 0, error: gate.stoppedReason };
          deps.err(`variants skipped: ${gate.stoppedReason}`);
          continue;
        }
        const hunt = await huntVariants(await getClient(), { store: deps.variants, err: deps.err, sleep: deps.sleep }, folderFor(c), toParent(c, c.rootCause), {
          timeout: options.timeout, budget: String(allowance), signal: options.signal,
          ...scanModelField(options, deps.env), provider: options.provider, reasoning: options.reasoning,
        });
        item.variants = hunt;
        gate.record(hunt.costUsd, hunt.tokens === 0 ? 0 : allowance); spent = gate.spent;
        if (hunt.tokens === undefined) tokensKnown = false;
        else tokens += hunt.tokens;
        if (!gate.known) stoppedReason = gate.stoppedReason;
        deps.err(`variants of ${shortFindingId(c.id)}: ${hunt.error && !hunt.created.length ? `hunt failed (${hunt.error})` : `${hunt.created.length} recorded`}`);
      }
    }
  } finally { if (attached && connection) await connection.then(result => result.client.dispose(), () => undefined); stop?.(); }
  if (options.signal?.aborted) stoppedReason = "verification interrupted";

  for (const group of groups) for (const c of group) {
    if (items.has(c.id)) continue;
    items.set(c.id, { ...base(c), result: options.dryRun ? "planned" : "skipped", ...(options.dryRun ? {} : { reason: `not attempted: ${stoppedReason ?? "stopped"}` }) });
  }
  const ordered = [...selectedAll.map(c => items.get(c.id)!).filter(Boolean), ...skipped];
  const counts = emptyCounts();
  for (const item of ordered) if (item.verdict) counts[item.verdict]++;
  const report: VerifyReport = {
    folder, dryRun: Boolean(options.dryRun), selected: selectedAll.length,
    verified: ordered.filter(i => i.result === "verified").length, failed: ordered.filter(i => i.result === "failed").length,
    skipped: ordered.filter(i => i.result === "skipped").length, counts, applied: ordered.filter(i => i.applied).length,
    costUsd: gate.known ? Number(spent.toFixed(6)) : null, ...(gate.unpriced ? { unpricedThreads: gate.unpriced } : {}), ...(tokensKnown && tokens ? { tokens } : {}), ...(stoppedReason ? { stoppedReason } : {}), items: ordered,
    ...(ordered.some(i => i.variants) ? { variantsCreated: ordered.reduce((n, i) => n + (i.variants?.created.length ?? 0), 0) } : {}),
  };
  // The report folder can be a common parent of multiple checkouts. Never attribute their combined cost to it.
  const folders = new Set(queue.map(folderFor));
  return { report, metricFolder: !attached && folders.size === 1 ? folders.values().next().value : undefined };
}

export function renderVerifyReport(report: VerifyReport): string {
  const c = report.counts;
  const lines = [
    `${report.dryRun ? "Verification plan" : "Verification report"} for ${report.folder} (experimental, advisory)`,
    `Selected ${report.selected}, verified ${report.verified}, failed ${report.failed}, skipped ${report.skipped}`,
    `true-positive ${c["true-positive"]}, false-positive ${c["false-positive"]}, fixed ${c.fixed}, uncertain ${c.uncertain}, duplicate ${c.duplicate}${report.applied ? `, suppressed by --apply ${report.applied}` : ""}`,
    ...(report.applied ? [`${report.applied} finding${report.applied === 1 ? "" : "s"} rejected by verification (see \`0security findings list --rejected\`)`] : []),
    ...(report.variantsCreated !== undefined ? [`Variants recorded: ${report.variantsCreated} (see \`0security findings show\`)`] : []),
    `Cost ${report.costUsd === null ? "unavailable" : `$${report.costUsd.toFixed(4)}`}${report.unpricedThreads ? ` (upper bound: ${report.unpricedThreads} thread${report.unpricedThreads === 1 ? "" : "s"} returned no cost receipt and count at their spend ceiling)` : ""}${report.stoppedReason ? `, stopped: ${report.stoppedReason}` : ""}`,
  ];
  if (report.items.length) lines.push("");
  for (const i of report.items) {
    const label = i.verdict ?? i.result;
    const detail = [i.confidence ? `${i.confidence} confidence` : undefined, i.claimMatchesCode === false ? "claim does not match the code" : undefined, i.advisorySeverity && i.advisorySeverity !== i.severity ? `advisory severity ${i.advisorySeverity}` : undefined, i.applied ? "suppressed" : undefined, i.applyRefused ? `not suppressed: ${i.applyRefused}` : undefined, i.reason].filter(Boolean).join("; ");
    lines.push(`  ${label.padEnd(14)} ${i.severity.padEnd(8)} ${shortFindingId(i.finding)} ${i.title.slice(0, 70)}${detail ? `  [${detail}]` : ""}`);
  }
  return lines.join("\n");
}

export function registerVerifyCommand(program: Command, deps: VerifyDeps = defaultVerifyDeps): void {
  consoleTransportOptions(program.command("verify [finding...]")
    .description("Experimental: re-check findings with a fresh thread each and record a verdict next to them")
    .option("--policy <file>", "Original policy file matching retained Pi evidence (advisory check)")
    .option("--folder <dir>", "The folder that was scanned; the threads read the code there (default: the current directory)")
    .option("--severity <levels>", "Only these severities (critical, high, medium, low, info; comma-separated)")
    .option("--category <category>", "Only this category")
    .option("--tool <name>", "Only findings reported by this tool")
    .option("--scan <id>", "Only findings of this scan (id prefix)")
    .option("--limit <n>", "Check at most this many findings in this run; the next run continues with the rest")
    .option("--force", "Check findings again that already have a verdict")
    .option("--local-model", "Use a local Responses connection for bounded attached verification (OpenAI by default)")
    .option("--engine-receipt <session>", "Recover an attached verification for the original findings without a new model request")
    .option("--apply", "Suppress findings called false-positive with high confidence, a matching claim and a control at path:line (default: never change a status)")
    .option("--batch <n>", `Findings in one file that share a thread (1 to ${MAX_VERIFY_FINDINGS_PER_PROMPT})`, "1")
    .option("--concurrency <n>", `Threads at the same time (1 to ${MAX_VERIFY_CONCURRENCY})`, "1")
    .option("--budget <usd>", "Total spend for this run in USD; no new thread starts once it is used", "2")
    .option("--per-finding <usd>", "Spend cap for one finding, in USD", "0.3")
    .option("--max-consecutive-failures <n>", "Stop after this many checks in a row that return no verdict", "3")
    .option("--model <model>", `Model for the threads (default: ${DEFAULT_SCAN_MODEL_HELP})`)
    .option("--provider <id>", "Provider to use for code verification")
    .option("--reasoning <effort>", "Reasoning effort for code verification on a model that supports it")
    .option("--source-file <path>", "Select a repository-relative file for one uncited finding (advisory Pi verification)")
    .option("--triage-model <model>", "Optional small model tried first; unclear verdicts escalate to --model. Default: ZERO_TRIAGE_MODEL, else the triageModel setting; omit both to keep a single-model run")
    .option("--timeout <seconds>", "Maximum seconds to wait for one thread", "600")
    .option("--no-variants", "Do not hunt for the same bug at other sites after a true-positive verdict")
    .option("--variant-budget <usd>", "Spend cap for each variant hunt, in USD", String(DEFAULT_VARIANT_BUDGET_USD))
    .option("--live <url>", "Instead of the code check, replay each finding's recipe against this running preview (no model) and record a live verdict; needs --targets. GET, HEAD and OPTIONS run by default; POST, PUT, PATCH and DELETE need --allow-mutating")
    .option("--targets <file>", "With --live: the targets.yaml listing the origins you may test, each tagged preview, staging, local or production")
    .option("--allow-production <host>", "With --live: name a production target for this run by typing its exact host; production is refused otherwise")
    .option("--acknowledge-host <host>", "With --live: type the exact host being tested. A public host is refused without it, even when the targets file lists it; local and private hosts need no flag")
    .option("--allow-mutating <host>", "With --live: opt in to POST, PUT, PATCH or DELETE for this run by typing the exact host; only preview and local targets. A non-local host also needs a valid ownership proof (--skip-ownership-proof does not waive it). Recipes carry no request body, so these send an empty body. Off by default")
    .option("--skip-ownership-proof", "With --live: run against a public preview or staging host that has no proof entry in the targets file (weaker: nothing shows you control the host). Never waives the proof for production; local needs none")
    .option("--recipe <file>", "With --live and one finding: attach this JSON replay recipe to the finding first")
    .option("--dry-run", "List what would be checked and skipped; change nothing")
    .addOption(new Option("--format <format>", "Output: text or json").choices(["text", "json"])))
    .addHelpText("after", "\nA verdict is advice stored next to the finding: severity and status stay as they were. With --engine-url or --computer, pass an absolute --folder on the engine. Attached verification reads pinned cited files and records an advisory verdict in the client database. With --engine-receipt, pass the original finding IDs and engine folder to retrieve a retained result without another model call. Each engine request has a maximum of 25 seconds. Variant review requires a local checkout. With --apply, eligible clean committed source is verified by Pi. Suppression requires a false-positive verdict with high confidence, a claim that matches the code, and a control cited in that pinned source. The note appears in `0security findings show`. Running it again skips findings that already have a verdict. A true-positive verdict also records the finding's root cause and starts a hunt for variants (the same bug at other sites), stored as findings that link back with variantOf; --no-variants turns that off.\nWith --live, no model runs: each finding that has a replay recipe gets a baseline, an attack and a control request through the scoped fetch, limited by the request budget and rate limit of the listed target, and a separate live verdict (confirmed, not-reproduced, blocked) that never changes the code-based verdict, severity or status. The URL must match an origin in the targets file exactly; a public host also needs --acknowledge-host with the typed host for this run; production needs --allow-production with the typed host. Mutating methods (POST, PUT, PATCH, DELETE) are off by default and need --allow-mutating with the typed host on a preview or local target only. On a non-local host they also need a configured, valid ownership proof, which --skip-ownership-proof does not waive. A recipe has no request body, so they send an empty body. Each mutating request is recorded in the live record (time, method, host, path without query, status; never body or headers). A target may declare proof: { kind: well-known, tokenEnv: ZERO_LIVE_PROOF_<NAME> }; before any replay the harness fetches /.well-known/0security-live-verify.txt from the origin and requires its body to equal that token, otherwise every finding is blocked. A public preview or staging host needs a proof (or --skip-ownership-proof for this run) and production always does; local never. A header may read an environment variable (`$NAME`) only if its name starts with ZERO_LIVE_ or the targets file lists it under allowEnv.\nExit codes: 0 done, 1 a check returned no verdict or the run stopped on failures, 2 usage error, 3 the total budget ran out.")
    .action(async (findings: string[], options: VerifyOptions, command: Command) => {
      const json = options.format === "json";
      const err = (text: string) => process.stderr.write(`${text}\n`);
      try {
        if (options.live !== undefined) {
          if (options.policy !== undefined) throw new UsageError("--policy is only available for code verification.");
          if (options.engineReceipt !== undefined) throw new UsageError("Engine receipt recovery uses a saved source verification.");
          const live = await runVerifyLive(findings ?? [], applyWorkflowDefaults("verify", options, command), deps);
          deps.out(json ? JSON.stringify(live, null, 2) : renderLiveReport(live));
          process.exitCode = live.counts.blocked > 0 ? 1 : 0;
          return;
        }
        const controller = new AbortController();
        const interrupt = trapInterrupts(undefined, () => controller.abort());
        try {
          const defaults = applyWorkflowDefaults("verify", options, command);
          const report = await runVerify(findings ?? [], { ...defaults, signal: controller.signal }, { ...deps, err: json ? err : deps.err });
          deps.out(json ? JSON.stringify(report, null, 2) : renderVerifyReport(report));
          process.exitCode = interrupt.exitCode() ?? (report.stoppedReason === BUDGET_SPENT ? 3
            : report.failed > 0 || report.stoppedReason || report.items.some(i => i.result === "verified" && i.reasoning?.startsWith("no verdict returned")) ? 1 : 0);
        } finally { interrupt.dispose(); }
      } catch (error) { finishWithError(error, { err }, json); }
    });
}
