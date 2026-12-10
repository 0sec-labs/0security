import { riskyFunctionsInSource } from "@0/engine/shared";
import { knownIn } from "../scan-known.js";
import { attachedPinnedSourceScanId, CoverageLedger, LedgerCoordinator, osecDB, type PinnedSourceClaim, type PinnedSourceReceipt } from "@0/engine/storage";
import { z } from "zod";
import { continuePiSourceCoverage, followUpPiHotspots, retryPiSourceScan, runPiSourceScan } from "../commands/scan-pi-source.js";
import { providerRetryFailure } from "../scan-failure.js";
import { tagCustomFindings } from "../scan-rules.js";
import { sourceReviewPathsDigest } from "../source-review-selection.js";
import { emptyStoredReport, toScanReport } from "../scan-report.js";
import { emptyPinnedPrCoverage } from "../scan-pinned-pr-diff.js";
import { EmptyRemoteSourceDiff, attachedSelectionKey, prepareConsoleSourceReview, validateSourceReviewInput } from "./console-source-review.js";
import { ConsoleGatewayError, type GatewayHost, type ManagedSession } from "./console-gateway-types.js";

const version = z.object({ version: z.literal(1) }).strict();
const terminalSchema = z.object({
  usage: z.object({ inputTokens: z.number().int().nonnegative().optional(), outputTokens: z.number().int().nonnegative().optional(), costUsd: z.number().nonnegative() }),
  opened: z.number().int().nonnegative().optional(),
  cancelled: z.boolean(), timedOut: z.boolean(), budgetExhausted: z.boolean(), error: z.string().optional(), failure: providerRetryFailure.optional().catch(undefined),
});
type Terminal = z.infer<typeof terminalSchema>;

export type SourceReviewJob =
  | { version: 1; state: "ineligible"; sessionId: string }
  | { version: 1; state: "empty"; sessionId: string; head: string; base: string; partialPr?: true; fileCoverage?: ReturnType<typeof emptyPinnedPrCoverage> }
  | { version: 1; state: "blocked"; sessionId: string; error: string; timedOut?: true }
  | ({ version: 1; state: "running" | "unresolved"; sessionId: string; head: string; base?: string; files: number; pathsDigest?: string; opened: number }
    & { cancelled?: boolean; timedOut?: boolean; authenticationRejected?: true })
  | ({ version: 1; state: "complete"; sessionId: string; head: string; base?: string; files: number; pathsDigest?: string; opened: number; reportId: string } & Terminal);

function readTerminal(dbPath: string | undefined, reportId: string): Terminal | undefined {
  const db = new osecDB(dbPath);
  try {
    const summary = db.getScan(reportId)?.summary;
    if (typeof summary !== "string") return undefined;
    const parsed = terminalSchema.safeParse(JSON.parse(summary)?.sourceReviewTerminal);
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
  finally { db.close(); }
}

export function hasAcceptedConsoleSourceReview(managed: ManagedSession, dbPath?: string): boolean {
  if (managed.sourceReviewAbort) return true;
  if (managed.costCeilingUsd === undefined && !managed.savedId) return false;
  const ledger = new CoverageLedger(dbPath);
  try { return ledger.getScan(attachedPinnedSourceScanId(managed.savedId ?? managed.id))?.executionMode === "pinned-source"; }
  finally { ledger.close(); }
}

type ReviewIdentity = Pick<ManagedSession, "id" | "savedId" | "sourceReviewAbort">;

function jobStatus(managed: ReviewIdentity, dbPath?: string,
  expected?: ReturnType<typeof validateSourceReviewInput>): SourceReviewJob | undefined {
  const sessionId = managed.id;
  const scanId = attachedPinnedSourceScanId(managed.savedId ?? sessionId);
  const ledger = new CoverageLedger(dbPath);
  try {
    let scan = ledger.getScan(scanId);
    if (!scan?.gitHead || scan.executionMode !== "pinned-source") return undefined;
    const active = ledger.activeLeases(scanId)[0];
    if (active?.pinnedRunId) {
      new LedgerCoordinator(ledger).reconcilePinnedSource(active.leaseId);
      scan = ledger.getScan(scanId)!;
    }
    const units = ledger.units(scanId);
    if (expected && attachedSelectionKey(expected) !== scan.attachedSelectionKey) {
      throw new ConsoleGatewayError("This session already accepted a different remote diff.", 409);
    }
    if (expected?.head && (expected.head !== scan.gitHead || expected.base !== scan.gitBase || expected.paths!.length !== units.length
      || units.some(unit => !expected.paths!.includes(unit.path)))) {
      throw new ConsoleGatewayError("This session already accepted a different committed source selection.", 409);
    }
    const base = { version: 1 as const, sessionId, head: scan.gitHead!, ...(scan.gitBase ? { base: scan.gitBase } : {}), files: units.length, pathsDigest: sourceReviewPathsDigest(units.map(unit => unit.path)),
      opened: units.filter(unit => unit.status === "reviewed").length };
    const reportId = scan.threadIds[0];
    const terminal = reportId && !ledger.activeLeases(scanId).length ? readTerminal(dbPath, reportId) : undefined;
    if (reportId && terminal) return { ...base, state: "complete", reportId, ...terminal, opened: terminal.opened ?? base.opened };
    return { ...base, state: managed.sourceReviewAbort ? "running" : "unresolved",
      ...(scan.status === "timed_out" ? { timedOut: true } : {}),
      ...(!managed.sourceReviewAbort && scan.status === "provider_auth_unresolved"
        ? { authenticationRejected: true as const } : {}),
      ...(scan.status === "interrupted" || managed.sourceReviewAbort?.signal.aborted ? { cancelled: true } : {}) };
  } finally { ledger.close(); }
}

type Prepared = Awaited<ReturnType<typeof prepareConsoleSourceReview>>;
class NoReviewReservation extends Error {}
class MultipassDeadlineElapsed extends Error {}

function reserve(dbPath: string | undefined, id: string, prepared: Prepared): { claim: PinnedSourceClaim; deadlineMs?: number } | null {
  const ledger = new CoverageLedger(dbPath);
  try {
    return ledger.transaction(() => {
      if (ledger.getScan(attachedPinnedSourceScanId(id))) return null;
      const files = prepared.source.files;
      const batch = prepared.batchBudget;
      const now = Date.now();
      const binding = batch?.multipassBinding
        ? ledger.bindAttachedMultipassBudget(batch.key, batch.multipassBinding, now, batch.multipassPolicyTimeoutMs)
        : undefined;
      if (batch?.multipassBinding && !binding) {
        throw new ConsoleGatewayError("The remote multipass budget is already bound to another selection or budget.", 403);
      }
      if (binding?.deadlineMs !== undefined && binding.deadlineMs <= now) throw new MultipassDeadlineElapsed();
      const budget = batch ? Math.min(prepared.budget, batch.capUsd - ledger.attachedBatchExposureUsd(batch.key)) : prepared.budget;
      if (budget < prepared.receipt.maximumCostUsd) throw new NoReviewReservation();
      const scan = ledger.createScan({ attachedSessionId: id, attachedSelectionKey: prepared.selectionKey, attachedBatchKey: batch?.key, folder: prepared.workspacePath, label: "Committed source review",
        gitHead: prepared.source.head, ...(prepared.source.base ? { gitBase: prepared.source.base } : {}), batchSize: files.length, budgetUsd: budget, executionMode: "pinned-source" },
      files.map(file => ({ id: file.path, kind: "other", path: file.path, batch: 0 })));
      const claim = new LedgerCoordinator(ledger, { batchCeilingUsd: budget }).claimPinnedSource({
        scanId: scan.id, gitHead: prepared.source.head, batch: 0, unitIds: files.map(file => file.path),
        minBudgetUsd: prepared.receipt.maximumCostUsd, maxBudgetUsd: budget, requirePinnedMode: true,
      });
      if (!claim) throw new NoReviewReservation();
      return { claim, deadlineMs: binding?.deadlineMs };
    });
  } finally { ledger.close(); }
}

async function execute(host: GatewayHost, managed: ManagedSession, prepared: Prepared, claim: PinnedSourceClaim, signal: AbortSignal): Promise<void> {
  const dbPath = host.options.dbPath;
  const id = attachedPinnedSourceScanId(managed.savedId ?? managed.id);
  const startedAt = host.now().toISOString();
  const ledger = new CoverageLedger(dbPath);
  try {
    const now = Date.now();
    const deadline = Math.min(now + prepared.timeoutMs, prepared.requestDeadline ?? Infinity);
    const timeoutMs = Math.max(1, deadline - now);
    const requireCompletePass = Boolean(prepared.policies?.length);
    const hotspots = prepared.hotspotFollowUp ? prepared.source.files.flatMap(file => riskyFunctionsInSource(file.path, file.content).slice(0, 3)) : [];
    const run = (budget: number, time: number, admit: (ceiling: number) => boolean, paths?: ReadonlySet<string>, targeted = false) => runPiSourceScan({
      ...(paths && !targeted ? { coverageFollowup: true } : {}),
      ...(paths && hotspots.length ? { hotspots: hotspots.filter(hotspot => paths.has(hotspot.file)) } : {}),
      source: paths ? { ...prepared.source, files: prepared.source.files.filter(file => paths.has(file.path)) } : prepared.source,
      ...(prepared.prDiff ? { prDiff: paths ? { ...prepared.prDiff, files: prepared.prDiff.files.filter(file => paths.has(file.path)) } : prepared.prDiff } : {}),
      model: prepared.receipt.model, provider: prepared.provider,
      leads: paths ? prepared.prepass?.leads.filter(lead => paths.has(lead.path)) : prepared.prepass?.leads,
      context: prepared.context, policies: prepared.policies,
      known: paths && prepared.known ? knownIn(prepared.known, paths) : prepared.known,
      budget, timeoutMs: time, signal,
      beforeDispatch: ceiling => !signal.aborted && Date.now() < deadline && Number.isFinite(ceiling) && ceiling >= 0
        && (paths !== undefined || ceiling <= prepared.receipt.maximumCostUsd) && admit(ceiling),
    }, prepared.run);
    const budget = claim.budgetShareUsd;
    const first = await run(budget, timeoutMs, ceiling => ceiling <= budget);
    const continued = prepared.retryOnce && first ? await retryPiSourceScan({ first, budget, deadline, signal, run }) : undefined;
    const initial = continued ?? first;
    const limit = prepared.coverageFollowups ?? 0;
    const coverage = initial?.coverageIncomplete && limit > 0 ? await continuePiSourceCoverage({
      first: initial, source: prepared.source, budget, deadline, limit, signal, requireCompletePass,
      run: (paths, remaining, admit) => run(remaining, Math.max(1, deadline - Date.now()), admit, paths),
    }) : undefined;
    const coverageResult = coverage?.result ?? initial;
    const targeted = !coverage?.rounds && hotspots.length ? await followUpPiHotspots({
      first: coverageResult, budget, deadline, signal, requireCompletePass,
      run: (_first, remaining, admit) => run(remaining, Math.max(1, deadline - Date.now()), admit, new Set(requireCompletePass ? prepared.source.files.map(file => file.path) : hotspots.map(hotspot => hotspot.file)), true),
    }) : undefined;
    const result = targeted ?? coverageResult;
    const cost = result?.costUsd;
    if (!result || result.costUnknown || cost === undefined || !Number.isFinite(cost) || cost < 0 || cost > claim.budgetShareUsd) {
      if (signal.aborted) ledger.setStatus(id, "interrupted");
      else if (result?.timedOut) ledger.setStatus(id, "timed_out");
      else if (result?.failure?.cause === "provider_auth") ledger.setStatus(id, "provider_auth_unresolved");
      return; // The reservation remains held. No outcome can authorize another request.
    }
    const cancelled = signal.aborted;
    const files = prepared.source.files.map(file => file.path);
    const unopened = cancelled ? files : files.filter(path => !result.reviewed.includes(path));
    const omitted = prepared.partialPr ? prepared.prDiff?.omittedPaths ?? [] : [];
    const covered = !cancelled && !result.error && cost > 0 && result.reviewed.length === files.length && files.every(path => result.reviewed.includes(path));
    const customLeads = prepared.prepass?.leads.filter(lead => lead.custom).map(lead =>
      ({ ruleId: lead.rule, path: lead.path, startLine: lead.line }));
    const partial = prepared.retainPartialCoverage && result.coverageIncomplete === true && !cancelled;
    const findings = covered || partial ? tagCustomFindings(result.findings, customLeads) : [];
    const completedAt = host.now().toISOString();
    const failure = !prepared.retryOnce && !covered && !cancelled && !result.timedOut && !result.budgetExhausted
      ? providerRetryFailure.safeParse(result.failure).data : undefined;
    const terminal: Terminal = { usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens, costUsd: cost },
      opened: files.length - unopened.length, cancelled, timedOut: result.timedOut === true, budgetExhausted: result.budgetExhausted === true,
      ...(result.error ? { error: result.error } : {}), ...(failure ? { failure } : {}) };
    const receipt: PinnedSourceReceipt = { runId: claim.runId, leaseId: claim.leaseId, scanId: id, batch: 0,
      gitHead: prepared.source.head, unitIds: files, costUsd: cost, reviewed: covered,
      ...(!covered ? { failureCause: cancelled ? "cancelled" : terminal.timedOut ? "timeout" : terminal.budgetExhausted ? "budget" : failure?.cause ?? "incomplete" } : {}),
    };
    const target = `source:${prepared.workspacePath}`;
    const report = toScanReport({ target, threadId: claim.runId, startedAt, completedAt,
      budgetUsd: claim.budgetShareUsd, costUsd: cost, tokens: result.tokens,
      failed: !covered && !partial && !cancelled && !terminal.timedOut && !terminal.budgetExhausted,
      interrupted: cancelled, timedOut: terminal.timedOut, budgetExhausted: terminal.budgetExhausted,
      ...(terminal.error ? { error: terminal.error } : {}),
      sourceReview: { runner: "pi", model: result.model ?? prepared.receipt.model, head: prepared.source.head, ...(prepared.partialPr ? { partialPr: true } : {}), ...(prepared.source.base ? { base: prepared.source.base } : {}), files: files.length, reviewed: files.length - unopened.length,
        ...(covered && result.policyVerdicts ? { policyVerdicts: result.policyVerdicts } : {}),
        ...(prepared.repositoryContext ? { repositoryContext: prepared.repositoryContext } : {}),
        ...(prepared.context?.length ? { contextFiles: prepared.context.map(file => file.name) } : {}),
        ...(prepared.prepass ? { prepass: { tools: prepared.prepass.tools, leads: prepared.prepass.leads.length } } : {}) },
      fileCoverage: { inScope: files.length + omitted.length, opened: files.length - unopened.length, unopened: [...unopened, ...omitted],
        unopenedCount: unopened.length + omitted.length, rounds: { allowed: limit, used: targeted ? 1 : coverage?.rounds ?? 0 } },
    }, { ...emptyStoredReport(startedAt), findings });
    const db = new osecDB(dbPath);
    try {
      db.transaction(() => {
        db.createScan({ target, depth: "default", format: "json", runtime: "api" }, claim.runId);
        for (const finding of findings) db.saveFinding(claim.runId, finding);
        db.completeScan(claim.runId, { source: "pi-committed-batch", folder: prepared.workspacePath, receipt, sourceReviewTerminal: terminal,
          customFindingIds: findings.filter(finding => finding.ruleSource === "custom").map(finding => finding.id),
          originalReport: { ...report, findings: [] } });
      });
    } finally { db.close(); }
    new LedgerCoordinator(ledger).reconcilePinnedSource(claim.leaseId);
    managed.usage = { inputTokens: result.inputTokens ?? 0, outputTokens: result.outputTokens ?? 0, costUsd: cost,
      costUnavailable: false, costKind: "estimated" };
  } finally { ledger.close(); }
}

export async function startConsoleSourceReview(host: GatewayHost, managed: ManagedSession, input: unknown, signal?: AbortSignal): Promise<SourceReviewJob> {
  const request = validateSourceReviewInput(input);
  const existing = jobStatus(managed, host.options.dbPath, request);
  if (existing) return existing;

  let prepared: Prepared;
  try { prepared = await prepareConsoleSourceReview(managed, input, { ...host.options, signal }); }
  catch (error) {
    const raced = jobStatus(managed, host.options.dbPath, request);
    if (raced) return raced;
    if (error instanceof EmptyRemoteSourceDiff) return { version: 1, state: "empty", sessionId: managed.id, head: error.head, base: error.base, ...(error.omittedPaths.length ? { partialPr: true, fileCoverage: emptyPinnedPrCoverage(error.omittedPaths) } : {}) };
    if (error instanceof ConsoleGatewayError && error.statusCode === 403) return { version: 1, state: "blocked", sessionId: managed.id, error: error.message };
    if (error instanceof ConsoleGatewayError && error.statusCode === 409) return { version: 1, state: "ineligible", sessionId: managed.id };
    throw error;
  }
  const ineligible = { version: 1 as const, state: "ineligible" as const, sessionId: managed.id };
  if (!prepared.ready() || signal?.aborted) return jobStatus(managed, host.options.dbPath, request) ?? ineligible;

  if (prepared.requestDeadline !== undefined && Date.now() >= prepared.requestDeadline) {
    return { version: 1, state: "blocked", sessionId: managed.id, error: "The bounded source review deadline expired before reservation." };
  }
  let reserved: ReturnType<typeof reserve>;
  try { reserved = reserve(host.options.dbPath, managed.savedId ?? managed.id, prepared); }
  catch (error) {
    if (error instanceof MultipassDeadlineElapsed) {
      return { version: 1, state: "blocked", sessionId: managed.id, timedOut: true, error: "The signed remote multipass deadline expired." };
    }
    if (error instanceof ConsoleGatewayError && error.statusCode === 403) {
      return { version: 1, state: "blocked", sessionId: managed.id, error: error.message };
    }
    if (!(error instanceof NoReviewReservation)) throw error;
    if (!Number.isFinite(prepared.batchBudget?.capUsd)) return ineligible;
    return { version: 1, state: "blocked", sessionId: managed.id, error: "The engine's central policy batch budget is exhausted or reserved." };
  }
  if (!reserved) return jobStatus(managed, host.options.dbPath, request)!;
  const { claim, deadlineMs } = reserved;
  if (deadlineMs !== undefined) prepared.requestDeadline = Math.min(prepared.requestDeadline ?? Infinity, deadlineMs);
  const abort = new AbortController();
  managed.sourceReviewAbort = abort;
  managed.abort = abort;
  managed.status = "working";
  managed.turn = Promise.resolve().then(() => execute(host, managed, prepared, claim, abort.signal)).catch(() => {
    // Recorded job and ledger ownership are the recovery boundary even on an unknown failure.
  }).finally(() => {
    managed.turn = null;
    managed.abort = null;
    managed.sourceReviewAbort = undefined;
    if (managed.status !== "closed") managed.status = "ready";
    host.emitSession(managed);
    host.save(managed);
  });
  host.emitSession(managed);
  return { version: 1, state: "running", sessionId: managed.id,
    head: prepared.receipt.head, ...(prepared.receipt.base ? { base: prepared.receipt.base } : {}), files: prepared.receipt.files, opened: 0 };
}

export function consoleSourceReviewStatus(host: GatewayHost, managed: ReviewIdentity, input: unknown, cancel = false): SourceReviewJob {
  if (!version.safeParse(input).success) throw new ConsoleGatewayError("Invalid bounded source review request.", 400);
  const status = jobStatus(managed, host.options.dbPath);
  if (!status) throw new ConsoleGatewayError("No bounded source review has been accepted.", 404);
  if (cancel && status.state === "running") {
    managed.sourceReviewAbort?.abort();
    return { ...status, cancelled: true };
  }
  return status;
}
