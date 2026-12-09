import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { PrePassLeads, ScanReport } from "@0/engine/shared";
import { CoverageLedger, LedgerCoordinator, osecDB, resolveOsecDbPath, type PinnedSourceClaim, type PinnedSourceReceipt } from "@0/engine/storage";
import { consoleExecutionProfile } from "../console-execution.js";
import { tagCustomFindings } from "../scan-rules.js";
import { matcherFlags } from "../inventory-options.js";
import { assertLocalEngineAvailable } from "../local-engine.js";
import { trapInterrupts } from "../scan-interrupt.js";
import { boundedPolicySchema } from "../scan-bounded-policy.js";
import { knownIn } from "../scan-known.js";
import { boundedSteeringContext } from "../scan-bounded-context.js";
import { readWorkbenchPrDiff, readWorkbenchSource, workbenchEmptyPrRevision } from "../workbench-pinned-source.js";
import { scopedPrepassLeads, withPinnedPrepassSource } from "../scan-pinned-prepass.js";
import { pinPrDiff } from "../scan-pinned-pr-diff.js";
import { pinScanSource, pinWorktreeSource, resolvePinnedSourceDiff } from "../scan-pinned-source.js";
import { emptyStoredReport, mergePasses, toScanReport, type ScanOutcome } from "../scan-report.js";
import { reviewScopeFiles } from "../scan-review.js";
import type { Steering } from "../scan-steering.js";
import { UsageError } from "./output.js";
import { retainedScanSnapshot } from "../web/report-artifacts.js";
import { STANDALONE_PI_REVIEW_KEY } from "../scan-batched.js";
import { coverageRounds, DEFAULT_RETRIES } from "../scan-batches.js";
import { continuePiSourceCoverage, retryPiSourceScan } from "./scan-pi-source.js";
import { scanTimeout } from "../scan-timeout.js";
import type { ResolvedTarget, ScanDeps, ScanOptions } from "./scan.js";

/** Preserve pinned PR coverage when Git's head-side selection is empty. */
export async function emptyDiffScanOutcome(
  resolved: ResolvedTarget, diff: string, skill: ScanOptions["skill"], startedAt: string, budgetUsd: number,
  err: ScanDeps["err"],
): Promise<ScanOutcome> {
  const pr = skill === "pr-diff-review";
  const workbench = pr && resolved.folder === "/workspace" ? workbenchEmptyPrRevision(resolved.folder, diff) : undefined;
  const local = pr && !workbench
    ? await resolvePinnedSourceDiff(resolved.folder, diff, { allChanges: true, allowUnrelatedChanges: true }) : undefined;
  const revision = workbench ?? (local && { head: local.head, base: local.base, partialPr: local.paths.length > 0 });
  const missingHeadSelection = pr && (!revision || revision.partialPr);
  const summary = missingHeadSelection
    ? `No head-side files were selected from ${diff}, so nothing was scanned.`
    : `No files differ from ${diff}, so nothing was scanned.`;
  err(missingHeadSelection ? summary : `no files differ from ${diff}; nothing to scan`);
  return {
    target: resolved.reportTarget, roots: resolved.roots, threadId: "none", startedAt, completedAt: startedAt,
    budgetUsd, budgetExhausted: false, failed: false, summary,
    ...(revision ? { costUsd: 0, sourceReview: { runner: "pi", head: revision.head, base: revision.base,
      files: 0, reviewed: 0, ...(revision.partialPr ? { partialPr: true } : {}) } } : {}),
  };
}

interface PiSourceReview {
  review?: { outcome: ScanOutcome; merged: ReturnType<typeof mergePasses>; report: ScanReport };
  prePass?: { result: PrePassLeads | undefined };
  interruptExitCode?: number;
}

/** Attempt the bounded route before creating a console thread. A paid attempt always returns a report. */
export async function tryPiSourceReview(input: {
  options: ScanOptions; deps: Pick<ScanDeps, "runPiSourceScan" | "now">; resolved: ResolvedTarget;
  model?: string; budget: number; startedAt: string; extras: Partial<ScanOutcome>;
  scope?: string[]; steering: Steering; eligible: boolean; allowUnrelatedChanges?: boolean; workbenchEligible?: boolean; runPrePass: (folder: string, signal: AbortSignal) => Promise<PrePassLeads | undefined>;
}): Promise<PiSourceReview> {
  const { options, deps, resolved, model, budget, startedAt, extras, scope, steering } = input;
  const prReview = options.skill === "pr-diff-review";
  const isPolicyReview = options.skill === "policy-check" && steering.policies.length > 0;
  const policies = isPolicyReview ? boundedPolicySchema.safeParse(steering.policies).data : undefined;
  if (!deps.runPiSourceScan || !(options.skill === "scan" || options.skill === "review" || (prReview && options.diff) || policies)
    || options.engineUrl || options.engineTokenEnv || options.computer || options.computersConfig
    || options.resume || options.rescan || options.force || options.serveLedger || (options.hotspotFollowUp && coverageRounds(options) > 0)
    || options.centralGuard || (options.known?.length && policies) || (steering.policies.length && !policies)
    || consoleExecutionProfile() !== "local") return {};

  if (!input.eligible && !input.workbenchEligible) return {};
  const allowUnrelatedChanges = input.allowUnrelatedChanges === true;
  try { assertLocalEngineAvailable(options.dbPath); } catch { return {}; }
  const files = reviewScopeFiles(resolved.folder, scope, matcherFlags(options));
  if (options.onlyFiles && scope?.length !== files.length) return {};
  const repoPrepass = options.prepass !== "off" && options.repoIgnores === true;
  const liveWorktreePrepass = allowUnrelatedChanges && !options.diff && repoPrepass;
  const pinCommitted = (selected: string[]) => pinScanSource(resolved.folder, selected, options.diff, { changedPaths: scope, allowUnrelatedChanges });
  const committed = input.eligible && !liveWorktreePrepass ? await pinCommitted(files) : undefined;
  const source = committed
    ?? (input.workbenchEligible && !liveWorktreePrepass ? readWorkbenchSource(resolved.folder, files, options.diff) : undefined)
    ?? (allowUnrelatedChanges && !options.diff && input.eligible ? await pinWorktreeSource(resolved.folder, files) : undefined);
  if (!source) return {};
  const partialPr = Boolean(prReview && committed && (options.matchers || options.repoMatchers)
    && scope && source.files.length < scope.length);
  const prDiff = prReview ? await pinPrDiff(resolved.folder, source, { allowSubset: partialPr })
    ?? readWorkbenchPrDiff(resolved.folder, source, options.diff!) : undefined;
  if (prReview && !prDiff) return {};
  let prePass: PiSourceReview["prePass"];

  const context = boundedSteeringContext(steering.context);
  let leads: ReturnType<typeof scopedPrepassLeads> | undefined;
  const controller = new AbortController();
  const interrupt = trapInterrupts(undefined, () => controller.abort());
  let result: Awaited<ReturnType<NonNullable<ScanDeps["runPiSourceScan"]>>>;
  let dispatched = false;
  let retried = false;
  let coverageUsed = 0;
  const coverageAllowed = coverageRounds(options);
  const attempt: { reservation?: { scanId: string; claim: PinnedSourceClaim } } = {};
  const unitIds = source.files.map(file => file.path);
  const selectedPaths = new Set(unitIds);
  const folder = resolved.roots.at(-1) ?? resolved.folder;
  let interruptExitCode: number | undefined;
  const timeoutMs = scanTimeout({ timeout: options.timeout, batches: 1 }).seconds * 1000;
  let deadline = Date.now() + timeoutMs;
  const run = (remaining: number, beforeDispatch: (ceiling: number) => boolean, selection = { model, provider: options.provider }, paths?: ReadonlySet<string>) => deps.runPiSourceScan!({
    ...(paths ? { coverageFollowup: true } : {}),
    source: paths ? { ...source, files: source.files.filter(file => paths.has(file.path)) } : source,
    ...(options.reasoning ? { reasoning: options.reasoning } : {}),
    ...(prDiff ? { prDiff: paths ? { ...prDiff, files: prDiff.files.filter(file => paths.has(file.path)) } : prDiff } : {}),
    ...(context.length ? { context } : {}),
    ...(extras.known ? { known: knownIn(extras.known.items, paths ?? selectedPaths) } : {}),
    policies, ...(leads ? { leads: paths ? leads.filter(lead => paths.has(lead.path)) : leads } : {}),
    ...selection, budget: remaining, beforeDispatch, signal: controller.signal, timeoutMs: Math.max(1, deadline - Date.now()),
  });
  try {
    if (options.prepass !== "off") {
      const scan = (folder: string) => input.runPrePass(folder, controller.signal);
      const snapshotPrepass = allowUnrelatedChanges && !repoPrepass;
      prePass = { result: snapshotPrepass ? await withPinnedPrepassSource(source, scan) : await scan(resolved.folder) };
      if (!snapshotPrepass && !controller.signal.aborted && (committed || liveWorktreePrepass)) {
        const selected = reviewScopeFiles(resolved.folder, scope, matcherFlags(options));
        const current = committed ? await pinCommitted(selected) : await pinWorktreeSource(resolved.folder, selected);
        if (current?.head !== source.head || current.base !== source.base || current.worktreeDigest !== source.worktreeDigest
          || current.files.length !== source.files.length || current.files.some((file, i) => file.path !== source.files[i]?.path)) {
          result = { findings: [], reviewed: [], costUsd: 0, tokens: 0,
            error: repoPrepass ? "Selected source changed during the repository-configured prepass. Pi review did not start."
              : "Selected source changed during the prepass. Pi review did not start." };
        }
      }
      if (!result && prePass.result) leads = scopedPrepassLeads(source, prePass.result);
      deadline = Date.now() + timeoutMs;
    }
    if (!result && !controller.signal.aborted) result = await run(budget, ceiling => {
      if (controller.signal.aborted || dispatched || !Number.isFinite(ceiling) || ceiling < 0 || ceiling > budget) return false;
      if (resolveOsecDbPath(options.dbPath) !== ":memory:") {
        assertLocalEngineAvailable(options.dbPath);
        const ledger = new CoverageLedger(options.dbPath);
        try {
          attempt.reservation = ledger.transaction(() => {
            const scan = ledger.createScan({ folder: resolved.folder, label: resolved.label, gitHead: source.head, gitBase: source.base,
              batchSize: unitIds.length, budgetUsd: budget, executionMode: "pinned-source", attachedSelectionKey: STANDALONE_PI_REVIEW_KEY },
              unitIds.map(path => ({ id: path, path, kind: "other", batch: 0 })));
            const claim = new LedgerCoordinator(ledger, { batchCeilingUsd: budget, minBatchBudgetUsd: 0 }).claimPinnedSource({
              scanId: scan.id, gitHead: source.head, batch: 0, unitIds, minBudgetUsd: ceiling, maxBudgetUsd: budget, requirePinnedMode: true,
            });
            if (!claim) throw new Error("The standalone Pi scan could not reserve its budget.");
            ledger.addThread(scan.id, claim.runId);
            return { scanId: scan.id, claim };
          });
        } finally { ledger.close(); }
      }
      dispatched = true;
      return true;
    });
    const first = result;
    if (dispatched && first && Number(options.retries ?? DEFAULT_RETRIES) > 0) {
      const next = await retryPiSourceScan({ first, deadline, signal: controller.signal,
        budget: attempt.reservation?.claim.budgetShareUsd ?? budget,
        run: (remaining, _timeoutMs, beforeDispatch) => run(remaining, beforeDispatch, { model: first.model ?? model, provider: first.provider ?? options.provider }),
      });
      if (next) {
        retried = true;
        result = next;
      }
    }
    const initialCoverage = result;
    if (dispatched && initialCoverage?.coverageIncomplete && coverageAllowed > 0) {
      const continued = await continuePiSourceCoverage({ first: initialCoverage, source, limit: coverageAllowed, deadline, requireCompletePass: Boolean(policies?.length),
        signal: controller.signal, budget: attempt.reservation?.claim.budgetShareUsd ?? budget,
        run: (paths, remaining, beforeDispatch) => run(remaining, beforeDispatch,
          { model: initialCoverage.model ?? model, provider: initialCoverage.provider ?? options.provider }, paths),
      });
      result = continued.result;
      coverageUsed = continued.rounds;
    }
  } catch (error) {
    if (!dispatched && !controller.signal.aborted) throw error;
  } finally {
    interruptExitCode = interrupt.exitCode();
    interrupt.dispose();
  }
  const stopped = interruptExitCode !== undefined;
  if (!result && dispatched) result = { findings: [], reviewed: [], costUnknown: true, error: "Pi source review did not return a usage receipt." };
  if (!result && stopped) result = { findings: [], reviewed: [], costUsd: 0, tokens: 0, error: "Committed-source review cancelled before dispatch." };
  if (!result) return allowUnrelatedChanges ? {} : { prePass };

  const held = attempt.reservation;
  const threadId = held?.claim.runId ?? randomUUID();
  const findings = stopped ? [] : tagCustomFindings(result.findings, prePass?.result?.leads.filter(lead => lead.ruleSource === "custom"));
  const reviewed = stopped ? [] : result.reviewed;
  const merged = mergePasses([findings], resolved.roots, { dedupe: options.dedupe !== false });
  const completedAt = deps.now().toISOString();
  const unopened = source.files.map(file => file.path).filter(path => !reviewed.includes(path));
  const sourceReceipt: NonNullable<ScanReport["sourceReview"]> = { runner: "pi", head: source.head, ...(partialPr ? { partialPr: true } : {}), ...(source.worktreeDigest ? { worktreeDigest: source.worktreeDigest } : {}), ...(source.base ? { base: source.base } : {}), files: source.files.length, reviewed: reviewed.length, ...(prePass?.result ? { prepass: { tools: prePass.result.tools, leads: leads?.length ?? 0, ...(allowUnrelatedChanges && repoPrepass ? { input: "worktree" as const } : {}) } } : {}), ...(!stopped && result.policyVerdicts ? { policyVerdicts: result.policyVerdicts } : {}), ...(context.length ? { contextFiles: context.map(file => file.name) } : {}) };
  const cost = result.costUnknown ? undefined : result.costUsd;
  const measured = (!dispatched && cost === 0 && result.tokens === 0)
    || (result.inputTokens !== undefined && result.outputTokens !== undefined);
  const complete = !stopped && !result.error && reviewed.length === files.length;
  const settledReceipt: PinnedSourceReceipt | undefined = held && cost !== undefined && cost <= held.claim.budgetShareUsd ? {
    runId: threadId, scanId: held.scanId, batch: 0, leaseId: held.claim.leaseId, gitHead: source.head,
    unitIds, costUsd: cost, reviewed: complete && cost > 0,
    ...(!complete ? { failureCause: stopped ? "cancelled" : result.timedOut ? "timeout" : result.budgetExhausted ? "budget" : "incomplete" } : {}),
  } : undefined;
  if (held && !settledReceipt) sourceReceipt.reservation = { scanId: held.scanId, reservedUsd: held.claim.budgetShareUsd };
  const summary = !dispatched && result.error ? result.error : prDiff && !result.error && !stopped
    ? `${findings.length === 0 ? "No security findings" : "Security review complete"} ${partialPr ? "in the selected PR files for" : "for"} head ${source.head} against base ${source.base}.`
    : `Pi reported reviewing ${reviewed.length} of ${source.files.length} ${source.worktreeDigest ? "files in the worktree snapshot" : "committed source files"}.`;
  const outcome: ScanOutcome = {
    ...extras, target: resolved.reportTarget, roots: resolved.roots, threadId, startedAt, completedAt, budgetUsd: budget,
    ...(prePass?.result ? { prepassTools: prePass.result.tools } : {}),
    sourceReview: sourceReceipt, failed: Boolean(result.error && !result.timedOut && !result.budgetExhausted && !stopped), budgetExhausted: result.budgetExhausted === true,
    ...(result.error ? { error: result.error } : {}), ...(cost !== undefined ? { costUsd: cost } : {}),
    usage: {
      costUsd: cost ?? 0, costComplete: cost !== undefined,
      inputTokens: result.inputTokens ?? 0, outputTokens: result.outputTokens ?? 0, tokensComplete: measured,
      model: result.model ?? model ?? options.model ?? "provider default", spentUsd: cost ?? null,
      threads: { total: 1, unmeasured: cost === undefined ? 1 : 0 },
      batches: { total: 1, reviewed: complete ? 1 : 0 },
    },
    ...(result.tokens !== undefined ? { tokens: result.tokens } : {}), ...(stopped ? { interrupted: true } : {}),
    ...(result.timedOut ? { timedOut: true } : {}), ...(options.allowPartial ? { allowPartial: true } : {}),
    summary: retried ? `${summary} Retried once after a metered provider failure.` : summary,
    fileCoverage: { inScope: source.files.length, opened: reviewed.length, unopened, unopenedCount: unopened.length, rounds: { allowed: coverageAllowed, used: coverageUsed } },
  };
  const report = toScanReport(outcome, { ...emptyStoredReport(startedAt), findings: merged });
  const db = new osecDB(options.dbPath);
  try {
    db.transaction(() => {
      db.createScan({ target: outcome.target, depth: "default", format: "json", runtime: "api" }, threadId);
      for (const finding of findings) db.saveFinding(threadId, finding);
      const knownFindings = report.known ? report.findings.map(({ id, knownStatus, knownBy, confirmedIndependently }) =>
        ({ id, knownStatus, knownBy, confirmedIndependently })) : undefined;
      db.completeScan(threadId, { source: "pi-committed-review", folder, ...(knownFindings ? { knownFindings } : {}), ...(settledReceipt ? { receipt: settledReceipt } : {}), customFindingIds: findings.filter(finding => finding.ruleSource === "custom").map(finding => finding.id), originalReport: { ...report, findings: [], benchmarkMeta: { ...report.benchmarkMeta, model: outcome.usage?.model } } });
    });
  } finally { db.close(); }
  if (held) {
    const ledger = new CoverageLedger(options.dbPath);
    try {
      if (settledReceipt) new LedgerCoordinator(ledger).reconcilePinnedSource(held.claim.leaseId);
      ledger.setStatus(held.scanId, stopped ? "interrupted" : complete ? "completed" : result.timedOut ? "timed_out" : result.budgetExhausted ? "budget_exhausted" : "failed");
    } finally { ledger.close(); }
  }
  return { review: { outcome, merged, report }, prePass, interruptExitCode };
}

/** Recover standalone receipts without revisiting source or asking a model to repeat the request. */
export function resumeStandalonePiReview(resolved: ResolvedTarget, options: ScanOptions): PiSourceReview["review"] {
  if (options.resume === undefined || options.engineUrl || options.computer) return;
  const dbPath = resolveOsecDbPath(options.dbPath);
  if (!existsSync(dbPath)) return;
  const ledger = new CoverageLedger(dbPath);
  try {
    const ref = options.resume.trim();
    const scan = !ref || ref === "latest" ? ledger.latestScan(resolved.folder) : ledger.getScan(ref) ?? ledger.scanOfThread(ref);
    if (scan?.attachedSelectionKey !== STANDALONE_PI_REVIEW_KEY) return;
    if (scan.folder !== resolved.folder) throw new UsageError(`Scan ${scan.id} belongs to a different checkout.`);
    const leases = ledger.activeLeases(scan.id);
    if (leases.length) {
      assertLocalEngineAvailable(dbPath);
      const coordinator = new LedgerCoordinator(ledger);
      for (const lease of leases) coordinator.reconcilePinnedSource(lease.leaseId);
    }
    if (ledger.activeLeases(scan.id).length) {
      throw new UsageError(`Scan ${scan.id} still has an unresolved usage receipt. Resume would replay a paid request.`);
    }
    const threadId = scan.threadIds[0];
    if (!threadId) throw new UsageError(`Scan ${scan.id} has no saved Pi review.`);
    const stored = retainedScanSnapshot(threadId, dbPath);
    const merged = mergePasses([stored.findings], resolved.roots, { dedupe: options.dedupe !== false });
    const spentUsd = ledger.getScan(scan.id)?.spentUsd ?? scan.spentUsd;
    const status = stored.scanStatus;
    const outcome: ScanOutcome = {
      target: resolved.reportTarget, roots: resolved.roots, threadId, startedAt: stored.startedAt, completedAt: stored.completedAt,
      budgetUsd: Number(options.budget), costUsd: 0, tokens: 0, failed: status === "failed",
      interrupted: status === "interrupted", timedOut: status === "timed_out", budgetExhausted: status === "budget_exhausted",
      allowPartial: options.allowPartial, sourceReview: stored.sourceReview, fileCoverage: stored.fileCoverage, error: stored.error,
      savedKnownSummary: stored.known,
      summary: `Recovered standalone Pi scan ${scan.id} from its saved receipt.`,
      usage: { costUsd: 0, costComplete: true, inputTokens: 0, outputTokens: 0, tokensComplete: true,
        spentUsd, model: stored.benchmarkMeta?.model ?? options.model ?? "saved provider model",
        threads: { total: 0, unmeasured: 0 }, batches: { total: 1, reviewed: status === "complete" ? 1 : 0 } },
    };
    return { outcome, merged, report: { ...stored, findings: merged } };
  } finally { ledger.close(); }
}
