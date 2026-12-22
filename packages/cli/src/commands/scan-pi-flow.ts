import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { riskyFunctionsInSource, type RiskyFunction, type PrePassLeads, type ScanReport } from "@0/engine/shared";
import { CoverageLedger, LedgerCoordinator, directorySnapshotKey, osecDB, resolveOsecDbPath, type PinnedSourceClaim, type PinnedSourceReceipt } from "@0/engine/storage";
import { consoleExecutionProfile } from "../console-execution.js";
import { rulePackDigests, tagCustomFindings } from "../scan-rules.js";
import { matcherFlags } from "../inventory-options.js";
import { assertLocalEngineAvailable } from "../local-engine.js";
import { trapInterrupts } from "../scan-interrupt.js";
import { boundedPolicySchema } from "../scan-bounded-policy.js";
import { knownIn } from "../scan-known.js";
import { boundedSteeringContext } from "../scan-bounded-context.js";
import { readWorkbenchPrDiff, readWorkbenchSource, workbenchEmptyPrRevision, workbenchSourceRevision } from "../workbench-pinned-source.js";
import { scopedPrepassLeads, withPinnedPrepassSource } from "../scan-pinned-prepass.js";
import { emptyPinnedPrCoverage, includeDeletedPrFiles, pinPrDiff, reviewableDeletedPrPaths } from "../scan-pinned-pr-diff.js";
import { pinScanSource, pinDirectorySource, pinWorktreeSource, resolvePinnedSourceDiff, type PinnedScanSource } from "../scan-pinned-source.js";
import { emptyStoredReport, mergePasses, scanExitCode, shapeFindings, toScanReport, type ScanOutcome } from "../scan-report.js";
import { reviewScopeFiles } from "../scan-review.js";
import type { Steering } from "../scan-steering.js";
import { UsageError } from "./output.js";
import { retainedScanSnapshot } from "../web/report-artifacts.js";
import { isStandalonePiReviewKey, STANDALONE_PI_REVIEW_KEY } from "../scan-batched.js";
import { coverageRounds, DEFAULT_RETRIES } from "../scan-batches.js";
import { continuePiSourceCoverage, followUpPiHotspots, recoverPiSourceScan, retryPiSourceScan } from "./scan-pi-source.js";
import { inPool, MAX_PARALLEL_PASSES } from "../scan-pool.js";
import { scrubFailureText } from "../scan-failure.js";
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
  const revision = workbench ?? (local && { head: local.head, base: local.base, partialPr: local.paths.length > 0, omittedPaths: local.paths });
  const missingHeadSelection = pr && (!revision || revision.partialPr);
  const summary = missingHeadSelection
    ? `No head-side files were selected from ${diff}, so nothing was scanned.`
    : `No files differ from ${diff}, so nothing was scanned.`;
  const omitted = revision?.omittedPaths;
  err(missingHeadSelection ? summary : `no files differ from ${diff}; nothing to scan`);
  return {
    target: resolved.reportTarget, roots: resolved.roots, threadId: "none", startedAt, completedAt: startedAt,
    budgetUsd, budgetExhausted: false, failed: false, summary,
    ...(missingHeadSelection && !revision ? { emptyPrSelection: true } : {}),
    ...(omitted?.length ? { fileCoverage: emptyPinnedPrCoverage(omitted) } : {}),
    ...(revision ? { costUsd: 0, sourceReview: { runner: "pi", head: revision.head, base: revision.base,
      files: 0, reviewed: 0, ...(revision.partialPr ? { partialPr: true } : {}) } } : {}),
  };
}

interface PiSourceReview {
  fallbackReason?: string;
  review?: { outcome: ScanOutcome; merged: ReturnType<typeof mergePasses>; report: ScanReport };
  prePass?: { result: PrePassLeads | undefined };
  interruptExitCode?: number;
}

/** Attempt the bounded route before creating a console thread. A paid attempt always returns a report. */
export async function tryPiSourceReview(input: {
  options: ScanOptions; deps: Pick<ScanDeps, "runPiSourceScan" | "now">; resolved: ResolvedTarget;
  model?: string; budget: number; startedAt: string; extras: Partial<ScanOutcome>;
  scope?: string[]; steering: Steering; eligible: boolean; directoryEligible?: boolean; allowUnrelatedChanges?: boolean; workbenchEligible?: boolean; modelFreeOnly?: boolean; runPrePass: (folder: string, signal: AbortSignal) => Promise<PrePassLeads | undefined>;
}): Promise<PiSourceReview> {
  const { options, deps, resolved, model, budget: scanBudget, startedAt, extras, scope, steering } = input;
  const prReview = options.skill === "pr-diff-review";
  const isPolicyReview = options.skill === "policy-check" && steering.policies.length > 0;
  const policies = isPolicyReview ? boundedPolicySchema.safeParse(steering.policies).data : undefined;
  if (!deps.runPiSourceScan || !(options.skill === "scan" || options.skill === "review" || (prReview && options.diff) || policies)
    || options.engineUrl || options.engineTokenEnv || options.computer || options.computersConfig
    || options.resume || options.rescan || options.force || options.serveLedger
    || (options.centralGuard && !options.centralPiAdmission) || (options.known?.length && policies) || (steering.policies.length && !policies)
    || consoleExecutionProfile() !== "local") return {};

  if (!input.eligible && !input.workbenchEligible) return {};
  const allowUnrelatedChanges = input.allowUnrelatedChanges === true;
  try { assertLocalEngineAvailable(options.dbPath); } catch { return {}; }
  const files = reviewScopeFiles(resolved.folder, scope, matcherFlags(options));
  if (options.onlyFiles && scope?.length !== files.length) return {};
  const repoPrepass = options.prepass !== "off" && options.repoIgnores === true;
  const liveWorktreePrepass = allowUnrelatedChanges && !options.diff && repoPrepass;
  const pinCommitted = async (selected: string[]): Promise<PinnedScanSource | undefined> => {
    const allowDeleted = prReview && options.diff && !options.matchers && !options.repoMatchers;
    const snapshot = selected.length || !allowDeleted ? await pinScanSource(resolved.folder, selected, options.diff, { changedPaths: scope, allowUnrelatedChanges })
      : await resolvePinnedSourceDiff(resolved.folder, options.diff!, { onlyDeletions: true, allowUnrelatedChanges }).then(revision => revision?.paths.length
        ? { head: revision.head, base: revision.base, files: [] } : undefined);
    if (!snapshot || !allowDeleted) return snapshot;
    const withDeleted = await includeDeletedPrFiles(resolved.folder, options.diff!, snapshot, allowUnrelatedChanges, { allowPartial: options.allowPartial });
    return withDeleted.files.length ? withDeleted : undefined;
  };
  const committed = input.eligible && !liveWorktreePrepass ? await pinCommitted(files) : undefined;
  const manifestDeletions = input.workbenchEligible && prReview && !options.matchers && !options.repoMatchers
    ? workbenchSourceRevision(resolved.folder, options.diff)?.deletedPaths : undefined;
  const emptyPartial = (head: string, base: string, omittedPaths: readonly string[]): PiSourceReview => {
    const outcome: ScanOutcome = {
      ...extras, target: resolved.reportTarget, roots: resolved.roots, threadId: "none",
      startedAt, completedAt: startedAt, budgetUsd: scanBudget, budgetExhausted: false, failed: false,
      allowPartial: true, costUsd: 0, tokens: 0, summary: "The pinned PR has no files with citable source changes.",
      sourceReview: { runner: "pi", head, base, files: 0, reviewed: 0, partialPr: true },
      fileCoverage: emptyPinnedPrCoverage(omittedPaths),
    };
    return { review: { outcome, merged: [], report: toScanReport(outcome, emptyStoredReport(startedAt)) } };
  };
  if (!committed && input.eligible && prReview && options.allowPartial && options.diff && !files.length
    && !options.matchers && !options.repoMatchers) {
    const diff = await resolvePinnedSourceDiff(resolved.folder, options.diff, { allChanges: true, allowUnrelatedChanges });
    const removed = diff && await resolvePinnedSourceDiff(resolved.folder, diff.base, { onlyDeletions: true, allowUnrelatedChanges });
    if (diff?.paths.length && removed?.head === diff.head && removed.base === diff.base) {
      const reviewable = await reviewableDeletedPrPaths(resolved.folder, diff.base, removed.paths).catch(() => undefined);
      if (reviewable?.length === 0) return emptyPartial(diff.head, diff.base, diff.paths);
    }
  }
  const pinned = committed
    ?? (input.workbenchEligible && !liveWorktreePrepass ? readWorkbenchSource(resolved.folder, manifestDeletions?.length ? [...files, ...manifestDeletions] : files, options.diff) : undefined)
    ?? (!options.diff && input.eligible ? await pinWorktreeSource(resolved.folder, files) : undefined)
    ?? (input.eligible && input.directoryEligible ? await pinDirectorySource(resolved.folder, files) : undefined);
  if (!pinned) return prReview ? { fallbackReason: "the selected source could not be pinned to the PR head" } : {};
  const capturedFiles = pinned.files;
  let source = pinned;
  const snapshotDigest = source.head === undefined ? source.worktreeDigest : undefined;
  const sourceIdentity = snapshotDigest ? { snapshotDigest } : { gitHead: source.head };
  let partialPr = Boolean(prReview && committed && (options.matchers || options.repoMatchers)
    && scope && source.files.length < scope.length);
  let prDiff = prReview && source.head ? await pinPrDiff(resolved.folder, source, { allowSubset: partialPr })
    ?? readWorkbenchPrDiff(resolved.folder, source, options.diff!) : undefined;
  let omittedPrPaths = committed ? [] : [...(prDiff?.omittedPaths ?? [])];
  if (omittedPrPaths.length) partialPr = true;
  if (options.allowPartial && prReview && committed && options.diff && (!prDiff || partialPr)) {
    const diff = await resolvePinnedSourceDiff(resolved.folder, options.diff, { allChanges: true, allowUnrelatedChanges });
    if (diff && diff.head === source.head && diff.base === source.base) {
      prDiff ??= await pinPrDiff(resolved.folder, committed, { allowSubset: true, omitUncitable: true });
      if (prDiff?.omittedPaths?.length) {
        partialPr = true;
        omittedPrPaths = [...prDiff.omittedPaths];
        const reviewedPaths = new Set(prDiff.files.map(file => file.path));
        source = { ...source, files: source.files.filter(file => reviewedPaths.has(file.path)) };
      }
    }
  }
  if (prReview && !prDiff) return { fallbackReason: "the selected diff could not be pinned to supported head lines" };
  if (prDiff && !source.files.length) return emptyPartial(prDiff.head, prDiff.base, omittedPrPaths);
  if (input.modelFreeOnly) return {};
  const rules = options.rules?.length ? rulePackDigests(options.rules) : undefined;
  if (options.rules?.length && !rules) return {};
  const context = boundedSteeringContext(steering.context);
  const controller = new AbortController();
  const interrupt = trapInterrupts(undefined, () => controller.abort());
  const passes = Number(options.passes ?? "1");
  const timeoutMs = scanTimeout({ timeout: options.timeout, batches: 1 }).seconds * 1000;
  const deadlineForAllPasses = Date.now() + timeoutMs;
  const multiPassDeadline = passes > 1 ? deadlineForAllPasses : undefined;
  let prepared: ReturnType<typeof preparePrepass> | undefined;
  const groupScanIds: string[] = [];
  try {
    if (passes === 1) return await runPass(scanBudget);
    const attempts = await inPool<PiSourceReview & { passError?: unknown }>(passes, MAX_PARALLEL_PASSES, async (index) => {
      if (index > 0 && (controller.signal.aborted || Date.now() >= deadlineForAllPasses)) return {};
      try { return await runPass(scanBudget / passes); }
      catch (error) { return { passError: error }; }
    });
    const reviews = attempts.flatMap(attempt => attempt.review ? [attempt.review] : []);
    const prePass = attempts.find(attempt => attempt.prePass)?.prePass;
    const errors = attempts.filter(attempt => "passError" in attempt);
    const passError = errors[0]?.passError;
    if (!reviews.length) {
      if (errors.length) throw passError;
      return { prePass, fallbackReason: attempts.find(attempt => attempt.fallbackReason)?.fallbackReason };
    }
    const first = reviews[0]!;
    const outcomes = reviews.map(review => review.outcome);
    const measured = outcomes.reduce((totals, outcome) => {
      const usage = outcome.usage!;
      return { input: totals.input + usage.inputTokens, output: totals.output + usage.outputTokens,
        cost: totals.cost + usage.costUsd, unmeasured: totals.unmeasured + usage.threads.unmeasured };
    }, { input: 0, output: 0, cost: 0, unmeasured: 0 });
    // A pass can throw while saving its receipt, after the provider has already billed it.
    const unmeasured = measured.unmeasured + errors.length;
    const costComplete = unmeasured === 0;
    const tokensComplete = errors.length === 0 && outcomes.every(outcome => outcome.usage!.tokensComplete);
    const completed = outcomes.filter(outcome => outcome.usage!.batches.reviewed === 1).length;
    const merged = mergePasses(reviews.map(review => review.merged), resolved.roots, { dedupe: options.dedupe !== false });
    const covered = reviews.reduce((best, review) => (review.outcome.sourceReview?.reviewed ?? 0) > (best.outcome.sourceReview?.reviewed ?? 0) ? review : best);
    const outcome: ScanOutcome = {
      ...first.outcome, completedAt: deps.now().toISOString(), budgetUsd: scanBudget,
      threadIds: outcomes.map(pass => pass.threadId), passes: { requested: passes, completed, failed: passes - completed },
      costUsd: costComplete ? measured.cost : undefined, tokens: tokensComplete ? measured.input + measured.output : undefined,
      usage: { costUsd: measured.cost, costComplete, inputTokens: measured.input, outputTokens: measured.output,
        tokensComplete, model: first.outcome.usage!.model, spentUsd: costComplete ? measured.cost : null,
        threads: { total: outcomes.length + errors.length, unmeasured }, batches: { total: passes, reviewed: completed } },
      sourceReview: covered.outcome.sourceReview, fileCoverage: covered.outcome.fileCoverage,
      failed: completed === 0 && outcomes.every(pass => pass.failed), budgetExhausted: outcomes.some(pass => pass.budgetExhausted),
      interrupted: controller.signal.aborted, timedOut: outcomes.some(pass => pass.timedOut)
        || (completed < passes && Date.now() >= deadlineForAllPasses),
      error: outcomes.find(pass => pass.error)?.error ?? (passError === undefined ? undefined : scrubFailureText(passError instanceof Error ? passError.message : String(passError))),
      summary: `Completed ${completed} of ${passes} pinned Pi review passes.`,
    };
    const report = toScanReport(outcome, { ...emptyStoredReport(startedAt), findings: merged });
    retainSignedSeverityDecision(report, outcome, merged, options);
    if (groupScanIds.length) {
      const ledger = new CoverageLedger(options.dbPath);
      try {
        ledger.saveStandalonePiGroup(outcome.threadId, groupScanIds, {
          report, jsonFindings: shapeFindings(outcome, merged).shaped, threadIds: outcomes.map(pass => pass.threadId), passes: { requested: passes, completed, failed: passes - completed },
          model: outcome.usage!.model, spentUsd: outcome.usage!.spentUsd, timedOut: outcome.timedOut === true,
        });
      } finally { ledger.close(); }
    }
    return { review: { outcome, merged, report }, prePass, interruptExitCode: interrupt.exitCode() };
  } finally {
    interrupt.dispose();
  }

  async function preparePrepass() {
    const scan = (folder: string) => input.runPrePass(folder, controller.signal);
    const snapshotPrepass = (allowUnrelatedChanges || Boolean(source.worktreeDigest)) && !repoPrepass;
    const prePass = { result: snapshotPrepass ? await withPinnedPrepassSource(source, scan) : await scan(resolved.folder) };
    if (rules && !controller.signal.aborted && JSON.stringify(rules) !== JSON.stringify(rulePackDigests(options.rules))) {
      return { prePass: { result: undefined }, error: "The custom rules changed during the prepass. Pi review did not start." };
    }
    if (!snapshotPrepass && !controller.signal.aborted && (committed || source.worktreeDigest)) {
      const selected = reviewScopeFiles(resolved.folder, scope, matcherFlags(options));
      const current = committed ? await pinCommitted(selected) : snapshotDigest
        ? await pinDirectorySource(resolved.folder, selected) : await pinWorktreeSource(resolved.folder, selected);
      if (!current || current.head !== source.head || current.base !== source.base || current.worktreeDigest !== source.worktreeDigest
        || current.files.length !== capturedFiles.length || current.files.some((file, i) => file.path !== capturedFiles[i]?.path)) {
        return { prePass, error: repoPrepass ? "Selected source changed during the repository-configured prepass. Pi review did not start."
          : "Selected source changed during the prepass. Pi review did not start." };
      }
    }
    return { prePass };
  }

  async function runPass(budget: number): Promise<PiSourceReview> {
    let prePass: PiSourceReview["prePass"];
    let leads: ReturnType<typeof scopedPrepassLeads> | undefined;
    let result: Awaited<ReturnType<NonNullable<ScanDeps["runPiSourceScan"]>>>;
    let dispatched = false;
    let retried = false;
    let coverageUsed = 0;
    const coverageAllowed = coverageRounds(options);
    const attempt: { reservation?: { scanId: string; claim: PinnedSourceClaim } } = {};
    const hotspots = options.hotspotFollowUp && coverageAllowed > 0
      ? source.files.filter(file => !file.baseRevision).flatMap(file => riskyFunctionsInSource(file.path, file.content).slice(0, 3)) : [];
    const unitIds = source.files.map(file => file.path);
    const selectedPaths = new Set(unitIds);
    const folder = resolved.roots.at(-1) ?? resolved.folder;
    let interruptExitCode: number | undefined;
    let deadline = multiPassDeadline ?? Date.now() + timeoutMs;
    const centralPiAdmission = options.centralPiAdmission;
    const run = (remaining: number, beforeDispatch: (ceiling: number) => boolean, selection = { model, provider: options.provider }, paths?: ReadonlySet<string>, focus?: readonly RiskyFunction[], targeted = false) => deps.runPiSourceScan!({
      ...(paths && !targeted ? { coverageFollowup: true } : {}),
      ...(focus?.length ? { hotspots: focus } : {}),
      source: paths ? { ...source, files: source.files.filter(file => paths.has(file.path)) } : source,
      ...(options.reasoning ? { reasoning: options.reasoning } : {}),
      ...(prDiff ? { prDiff: paths ? { ...prDiff, files: prDiff.files.filter(file => paths.has(file.path)) } : prDiff } : {}),
      ...(context.length ? { context } : {}),
      ...(extras.known ? { known: knownIn(extras.known.items, paths ?? selectedPaths) } : {}),
      policies, environmentCredentialsOnly: options.centralEnvironmentCredentialsOnly,
      ...(centralPiAdmission ? { admitCentralProvider: (provider, actualModel) => centralPiAdmission(options, provider, actualModel) } : {}), ...(leads ? { leads: paths ? leads.filter(lead => paths.has(lead.path)) : leads } : {}),
      ...selection, budget: remaining, beforeDispatch, signal: controller.signal, timeoutMs: Math.max(1, deadline - Date.now()),
    });
    try {
      if (options.prepass !== "off") {
        const evidence = await (prepared ??= preparePrepass());
        prePass = evidence.prePass;
        if (evidence.error) result = { findings: [], reviewed: [], costUsd: 0, tokens: 0, error: evidence.error };
        if (!result && prePass.result) leads = scopedPrepassLeads(source, prePass.result);
        deadline = multiPassDeadline ?? Date.now() + timeoutMs;
      }
      if (!result && multiPassDeadline !== undefined && Date.now() >= deadline) {
        result = { findings: [], reviewed: [], costUsd: 0, tokens: 0, timedOut: true };
      }
      if (!result && !controller.signal.aborted) result = await run(budget, ceiling => {
        if (controller.signal.aborted || dispatched || !Number.isFinite(ceiling) || ceiling < 0 || ceiling > budget) return false;
        if (resolveOsecDbPath(options.dbPath) !== ":memory:") {
          assertLocalEngineAvailable(options.dbPath);
          const ledger = new CoverageLedger(options.dbPath);
          try {
            attempt.reservation = ledger.transaction(() => {
              const scan = ledger.createScan({ folder: resolved.folder, label: resolved.label, gitHead: source.head, gitBase: source.base,
                batchSize: unitIds.length, budgetUsd: budget, executionMode: "pinned-source", attachedSelectionKey: snapshotDigest ? directorySnapshotKey(snapshotDigest) : STANDALONE_PI_REVIEW_KEY },
                unitIds.map(path => ({ id: path, path, kind: "other", batch: 0 })));
              const claim = new LedgerCoordinator(ledger, { batchCeilingUsd: budget, minBatchBudgetUsd: 0 }).claimPinnedSource({
                scanId: scan.id, ...sourceIdentity, batch: 0, unitIds, minBudgetUsd: ceiling, maxBudgetUsd: budget, requirePinnedMode: true,
              });
              if (!claim) throw new Error("The standalone Pi scan could not reserve its budget.");
              ledger.addThread(scan.id, claim.runId);
              return { scanId: scan.id, claim };
            });
            if (passes > 1) groupScanIds.push(attempt.reservation.scanId);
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
      const unusable = result;
      if (dispatched && unusable && !policies?.length) {
        // A reply cut off at its output cap, or malformed, is reviewed again within the same reservation.
        const recovered = await recoverPiSourceScan({ first: unusable, source, deadline, signal: controller.signal,
          budget: attempt.reservation?.claim.budgetShareUsd ?? budget,
          run: (paths, remaining, beforeDispatch) => run(remaining, beforeDispatch,
            { model: unusable.model ?? model, provider: unusable.provider ?? options.provider }, paths, undefined, true),
        });
        if (recovered) result = recovered.result;
      }
      const initialCoverage = result;
      if (dispatched && initialCoverage?.coverageIncomplete && coverageAllowed > 0) {
        const continued = await continuePiSourceCoverage({ first: initialCoverage, source, limit: coverageAllowed, deadline, requireCompletePass: Boolean(policies?.length),
          signal: controller.signal, budget: attempt.reservation?.claim.budgetShareUsd ?? budget,
          run: (paths, remaining, beforeDispatch) => run(remaining, beforeDispatch,
            { model: initialCoverage.model ?? model, provider: initialCoverage.provider ?? options.provider }, paths,
            hotspots.length ? hotspots.filter(hotspot => paths.has(hotspot.file)) : undefined),
        });
        result = continued.result;
        coverageUsed = continued.rounds;
      }
      if (dispatched && coverageUsed === 0 && hotspots.length) {
        const paths = policies?.length ? selectedPaths : new Set(hotspots.map(hotspot => hotspot.file));
        const followUp = await followUpPiHotspots({ first: result, requireCompletePass: Boolean(policies?.length), budget: attempt.reservation?.claim.budgetShareUsd ?? budget,
          deadline, signal: controller.signal, run: (first, remaining, beforeDispatch) => run(remaining, beforeDispatch,
            { model: first.model ?? model, provider: first.provider ?? options.provider }, paths, hotspots, true),
        });
        if (followUp) { result = followUp; coverageUsed++; }
      }
    } catch (error) {
      if (!dispatched && !controller.signal.aborted) throw error;
    } finally {
      interruptExitCode = interrupt.exitCode();
    }
    const stopped = interruptExitCode !== undefined;
    if (!result && dispatched) result = { findings: [], reviewed: [], costUnknown: true, error: "Pi source review did not return a usage receipt." };
    if (!result && stopped) result = { findings: [], reviewed: [], costUsd: 0, tokens: 0, error: "Committed-source review cancelled before dispatch." };
    if (!result) {
      return {
        ...(allowUnrelatedChanges || source.worktreeDigest ? {} : { prePass }),
        ...(prReview ? { fallbackReason: "bounded Pi review could not start with the selected source and connection" } : {}),
      };
    }

    const held = attempt.reservation;
    const threadId = held?.claim.runId ?? randomUUID();
    const findings = stopped ? [] : tagCustomFindings(result.findings, prePass?.result?.leads.filter(lead => lead.ruleSource === "custom"));
    const reviewed = stopped ? [] : result.reviewed;
    const merged = mergePasses([findings], resolved.roots, { dedupe: options.dedupe !== false });
    const completedAt = deps.now().toISOString();
    const unopened = [...source.files.map(file => file.path).filter(path => !reviewed.includes(path)), ...omittedPrPaths];
    const sourceReceipt: NonNullable<ScanReport["sourceReview"]> = { runner: "pi", ...(result.model ? { model: result.model } : {}), ...(source.head ? { head: source.head } : {}), ...(partialPr ? { partialPr: true } : {}), ...(source.worktreeDigest ? { worktreeDigest: source.worktreeDigest } : {}), ...(source.base ? { base: source.base } : {}), files: source.files.length, reviewed: reviewed.length, ...(prePass?.result ? { prepass: { tools: prePass.result.tools, leads: leads?.length ?? 0, ...((allowUnrelatedChanges || source.worktreeDigest) && repoPrepass ? { input: "worktree" as const } : {}) } } : {}), ...(!stopped && result.policyVerdicts ? { policyVerdicts: result.policyVerdicts } : {}), ...(context.length ? { contextFiles: context.map(file => file.name) } : {}) };
    const reportedCost = result.costUsd;
    const cost = !result.costUnknown && reportedCost !== undefined && Number.isFinite(reportedCost) && reportedCost >= 0
      ? reportedCost : undefined;
    const measured = (!dispatched && cost === 0 && result.tokens === 0)
      || (result.inputTokens !== undefined && result.outputTokens !== undefined);
    const complete = !stopped && !result.error && reviewed.length === source.files.length;
    const settledReceipt: PinnedSourceReceipt | undefined = held && cost !== undefined && cost <= held.claim.budgetShareUsd ? {
      runId: threadId, scanId: held.scanId, batch: 0, leaseId: held.claim.leaseId, ...sourceIdentity,
      unitIds, costUsd: cost, reviewed: complete && cost > 0,
      ...(!complete ? { failureCause: stopped ? "cancelled" : result.timedOut ? "timeout" : result.budgetExhausted ? "budget" : "incomplete" } : {}),
    } : undefined;
    if (held && !settledReceipt) sourceReceipt.reservation = { scanId: held.scanId, reservedUsd: held.claim.budgetShareUsd };
    const summary = !dispatched && result.error ? result.error : prDiff && complete && !result.timedOut && !result.budgetExhausted
      ? `${findings.length === 0 ? "No security findings" : "Security review complete"} ${partialPr ? "in the selected PR files for" : "for"} head ${source.head} against base ${source.base}.`
      : `Pi reported reviewing ${reviewed.length} of ${source.files.length} ${source.worktreeDigest ? `files in the ${snapshotDigest ? "directory" : "worktree"} snapshot` : "committed source files"}.`;
    const meteredPartialReview = result.coverageIncomplete === true && settledReceipt !== undefined
      && !policies?.length && !options.centralGuard;
    const outcome: ScanOutcome = {
      ...extras, target: resolved.reportTarget, roots: resolved.roots, threadId, startedAt, completedAt, budgetUsd: budget,
      ...(prePass?.result ? { prepassTools: prePass.result.tools } : {}),
      sourceReview: sourceReceipt, failed: Boolean(result.error && !meteredPartialReview && !result.timedOut && !result.budgetExhausted && !stopped), budgetExhausted: result.budgetExhausted === true,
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
      fileCoverage: { inScope: source.files.length + omittedPrPaths.length, opened: reviewed.length, unopened, unopenedCount: unopened.length, rounds: { allowed: coverageAllowed, used: coverageUsed } },
    };
    const report = toScanReport(outcome, { ...emptyStoredReport(startedAt), findings: merged });
    retainSignedSeverityDecision(report, outcome, merged, options);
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
}

function retainSignedSeverityDecision(report: ScanReport, outcome: ScanOutcome, merged: ReturnType<typeof mergePasses>, options: ScanOptions): void {
  if (options.centralFailOn && scanExitCode(outcome, merged, options.centralFailOn) === 1) report.retainedPolicyFailure = true;
}

function attachedPiGroupKey(options: ScanOptions): string | undefined {
  if (!options.engineUrl && !options.computer) return;
  return createHash("sha256").update(JSON.stringify([options.engineUrl, options.computer, options.computersConfig])).digest("hex");
}

export function saveAttachedPiReview(
  resolved: ResolvedTarget, options: ScanOptions, outcome: ScanOutcome, merged: ReturnType<typeof mergePasses>, stored: ScanReport, err: ScanDeps["err"],
): void {
  const engineKey = attachedPiGroupKey(options);
  if (!engineKey || !outcome.usage || !outcome.sourceReview || outcome.threadId === "none"
    || (!outcome.passes && !outcome.usage.costComplete)
    || resolveOsecDbPath(options.dbPath) === ":memory:") return;
  try {
    const ledger = new CoverageLedger(options.dbPath);
    try {
      const report = toScanReport(outcome, stored);
      retainSignedSeverityDecision(report, outcome, merged, options);
      ledger.saveAttachedPiGroup(outcome.threadId, resolved.folder, engineKey, {
        report, jsonFindings: shapeFindings(outcome, merged).shaped,
        threadIds: [...(outcome.threadIds ?? [outcome.threadId])], passes: outcome.passes, model: outcome.usage.model,
        spentUsd: outcome.usage.spentUsd, timedOut: outcome.timedOut === true,
      });
    } finally { ledger.close(); }
  } catch { err("Could not save the attached Pi report locally. The engine receipts remain available."); }
}

/** Recover standalone receipts without revisiting source or asking a model to repeat the request. */
export function resumeStandalonePiReview(resolved: ResolvedTarget, options: ScanOptions): PiSourceReview["review"] {
  if (options.resume === undefined) return;
  const engineKey = attachedPiGroupKey(options);
  const ref = options.resume.trim();
  const latest = !ref || ref === "latest";
  const dbPath = resolveOsecDbPath(options.dbPath);
  if (!existsSync(dbPath)) return;
  const ledger = new CoverageLedger(dbPath);
  try {
    const scan = latest ? ledger.latestScan(resolved.folder) : engineKey ? undefined : ledger.getScan(ref) ?? ledger.scanOfThread(ref);
    const saved = engineKey ? ledger.attachedPiGroup(resolved.folder, engineKey, latest ? undefined : ref)
      : latest ? scan && ledger.standalonePiGroup(scan.id, resolved.folder, true) : ledger.standalonePiGroup(ref, resolved.folder, false);
    if (saved && (!engineKey || !latest || !scan || saved.group.report.startedAt > scan.createdAt)) {
      const { report, threadIds, passes, model, spentUsd, timedOut } = saved.group;
      const outcome: ScanOutcome = {
        target: resolved.reportTarget, roots: resolved.roots, threadId: saved.id, ...(passes ? { threadIds, passes } : {}),
        startedAt: report.startedAt, completedAt: report.completedAt, budgetUsd: Number(options.budget),
        costUsd: 0, tokens: 0, failed: report.scanStatus === "failed", interrupted: report.scanStatus === "interrupted",
        budgetExhausted: report.costCeilingExceeded === true, timedOut, allowPartial: options.allowPartial,
        sourceReview: report.sourceReview, fileCoverage: report.fileCoverage, error: report.error, savedKnownSummary: report.known,
        failure: report.scanFailure, retainedPolicyFailure: report.retainedPolicyFailure, summary: "Recovered the Pi review from its saved report.",
        usage: { costUsd: 0, costComplete: true, inputTokens: 0, outputTokens: 0, tokensComplete: true,
          spentUsd, model, threads: { total: 0, unmeasured: 0 }, batches: { total: passes?.requested ?? 1, reviewed: passes?.completed ?? Number(report.scanStatus === "complete") } },
      };
      return { outcome, merged: saved.group.jsonFindings ?? report.findings, report };
    }
    if (engineKey || !scan || !isStandalonePiReviewKey(scan.attachedSelectionKey)) return;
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
      interrupted: status === "interrupted", timedOut: status === "timed_out" || (status === "partial" && scan.status === "timed_out"),
      budgetExhausted: status === "budget_exhausted" || stored.costCeilingExceeded === true,
      allowPartial: options.allowPartial, sourceReview: stored.sourceReview, fileCoverage: stored.fileCoverage, error: stored.error,
      savedKnownSummary: stored.known, retainedPolicyFailure: stored.retainedPolicyFailure,
      summary: `Recovered standalone Pi scan ${scan.id} from its saved receipt.`,
      usage: { costUsd: 0, costComplete: true, inputTokens: 0, outputTokens: 0, tokensComplete: true,
        spentUsd, model: stored.benchmarkMeta?.model ?? options.model ?? "saved provider model",
        threads: { total: 0, unmeasured: 0 }, batches: { total: 1, reviewed: status === "complete" ? 1 : 0 } },
    };
    return { outcome, merged, report: { ...stored, findings: merged } };
  } finally { ledger.close(); }
}
