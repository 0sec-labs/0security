import { UsageError } from "./output.js";
import { parseScannerList, riskyFunctionsInSource, type RiskyFunction } from "@0/engine/shared";
import { createHash } from "node:crypto";
import { knownIn, knownReviewSettings, type KnownSet } from "../scan-known.js";
import { boundedSteeringContext } from "../scan-bounded-context.js";
import { boundedPolicySchema } from "../scan-bounded-policy.js";
import { readWorkbenchPrDiff, readWorkbenchSource, workbenchSourceRevision } from "../workbench-pinned-source.js";
import { rulePackDigests, tagCustomFindings } from "../scan-rules.js";
import { scopedPrepassLeads, withPinnedPrepassSource } from "../scan-pinned-prepass.js";
import { buildInventory, type Batch } from "@0/engine";
import { reviewScopeFiles } from "../scan-review.js";
import { inventoryOptions, matcherFlags } from "../inventory-options.js";
import { DEFAULT_BATCH_SIZE, shouldBatch } from "../scan-batched.js";
import type { KnownItem, PrePassLeads, ScanReport } from "@0/engine/shared";
import { DEFAULT_BATCH_TIMEOUT_SECONDS, directorySnapshotKey, LedgerCoordinator, type PinnedSourceClaim, type PinnedSourceReceipt } from "@0/engine/storage";
import type { BatchExecutionSetup } from "./scan-remote-batch-run.js";
import type { BatchOutcome } from "../scan-batches.js";
import type { Interrupt } from "../scan-interrupt.js";
import { assertLocalEngineAvailable } from "../local-engine.js";
import { consoleExecutionProfile } from "../console-execution.js";
import { canReviewDeletedPrPaths, includeDeletedPrFiles, pinPrDiff, reviewableDeletedPrPaths } from "../scan-pinned-pr-diff.js";
import { fitsPinnedInferenceSource, isGitSubdirectory, MAX_PINNED_SINGLE_FILE_BYTES, pinnedCommitFileSizes, pinnedPermissionOnlyPaths, pinScanSource, pinDirectorySource, pinWorktreeSource, resolvePinnedSourceDiff, worktreeSnapshotMatches, type ReviewSource } from "../scan-pinned-source.js";
import { emptyStoredReport, toScanReport } from "../scan-report.js";
import type { Steering } from "../scan-steering.js";
import { continuePiSourceCoverage, followUpPiHotspots, recoverPiSourceScan, type PiSourceScanResult } from "./scan-pi-source.js";
import { relatedBatchSource } from "../scan-related-source.js";
import { coverageRounds, fileCoverageOf } from "../scan-batches.js";
import { unitEvidence, unitRecord, unitResultRows } from "../scan-unit-results.js";
import { settlePinnedBatchReport } from "./scan-pi-batch-receipt.js";
import { attachedBatchInference } from "./scan-pi-attached-batch.js";
import type { PassContext, PassResult, ScanDeps, ScanOptions } from "./scan.js";

function eligiblePinnedBatches(options: ScanOptions, steering: Steering, eligible: boolean): boolean {
  if (!eligible || (!["scan", "review", ...(options.diff ? ["pr-diff-review"] : [])].includes(options.skill) && !(options.skill === "policy-check" && boundedPolicySchema.safeParse(steering.policies).success))
    || (options.rules?.length && !rulePackDigests(options.rules))
    || options.rerunRefused || options.fallbackModel
    || (options.centralGuard && (!options.centralPiAdmission || ((options.computer || options.engineUrl) && !options.centralPolicyDigest)))) return false;
  if (!(options.engineUrl || options.computer) && consoleExecutionProfile() !== "local") return false;
  try { assertLocalEngineAvailable(options.dbPath); return true; } catch { return false; }
}

async function captureWorktreeBatch(folder: string, scope: readonly string[] | undefined, options: ScanOptions, directory: boolean): Promise<ReviewSource | undefined> {
  if (options.diff || options.engineUrl || options.computer || options.batches === "off") return;
  const inventory = buildInventory(folder, inventoryOptions(scope, matcherFlags(options)));
  const files = scope ?? [...new Set(inventory.units.flatMap(unit => unit.files ?? [unit.path]))];
  const source = await pinWorktreeSource(folder, files, "batch") ?? (directory ? await pinDirectorySource(folder, files, "batch") : undefined);
  if (!source) return;
  if (options.batches === "on" || options.resume !== undefined || options.rescan !== undefined
    || shouldBatch(inventory, Number(options.batchSize ?? DEFAULT_BATCH_SIZE)) || !fitsPinnedInferenceSource(source.files)) return source;
}

export async function assertWorktreeBatchUnchanged(folder: string, source: ReviewSource, stage = "batch planning"): Promise<void> {
  if (!await worktreeSnapshotMatches(folder, source)) {
    throw new UsageError(`The selected worktree files changed during ${stage}. Retry the scan.`);
  }
}

export async function runWorktreeBatchPrepass(
  folder: string, source: ReviewSource, repoIgnores: boolean, run: (folder: string) => Promise<PrePassLeads | undefined>,
): Promise<PrePassLeads | undefined> {
  if (!repoIgnores) return withPinnedPrepassSource(source, run);
  const result = await run(folder);
  await assertWorktreeBatchUnchanged(folder, source, "the repository-configured prepass");
  return result;
}

async function localPinnedBatchDiff(folder: string, options: ScanOptions, scope: readonly string[] | undefined, allowUnrelatedChanges = false) {
  if (!options.diff || !scope) return;
  const diff = await resolvePinnedSourceDiff(folder, options.diff, { allChanges: options.skill === "pr-diff-review", allowUnrelatedChanges });
  const changed = new Set(diff?.paths);
  if (!diff || scope.some(path => !changed.has(path))) return;
  const partial = options.allowPartial && options.skill === "pr-diff-review" && !options.matchers && !options.repoMatchers;
  const permissionOnly = partial ? await pinnedPermissionOnlyPaths(folder, diff.base, diff.head).catch(() => undefined) : undefined;
  if (partial && !permissionOnly) return;
  const selected = new Set(partial ? reviewScopeFiles(folder, scope).filter(path => !permissionOnly?.has(path)) : scope);
  let deletedPaths = diff.paths.filter(path => !selected.has(path));
  if (!deletedPaths.length) return { ...diff, deletedPaths, omittedPaths: [], sizes: undefined };
  if (options.skill !== "pr-diff-review" || options.matchers || options.repoMatchers
    || options.batches === "off") return;
  const removed = await resolvePinnedSourceDiff(folder, diff.base, { onlyDeletions: true, allowUnrelatedChanges });
  if (removed?.head !== diff.head || removed.base !== diff.base) return;
  const removedPaths = new Set(removed.paths);
  if (partial) {
    const classified = await reviewableDeletedPrPaths(folder, diff.base, deletedPaths.filter(path => removedPaths.has(path))).catch(() => undefined);
    if (!classified) return;
    deletedPaths = classified;
  } else if (deletedPaths.some(path => !removedPaths.has(path)) || !await canReviewDeletedPrPaths(folder, diff.base, deletedPaths)) return;
  const planned = new Set([...selected, ...deletedPaths]);
  if (!planned.size) return;
  const omittedPaths = diff.paths.filter(path => !planned.has(path));
  const sizes = await Promise.all([
    pinnedCommitFileSizes(folder, diff.head, selected), pinnedCommitFileSizes(folder, diff.base, new Set(deletedPaths)),
  ]).then(parts => new Map(parts.flatMap(part => [...part]))).catch(() => undefined);
  if (sizes?.size !== planned.size || [...sizes.values()].some(size => size > MAX_PINNED_SINGLE_FILE_BYTES)) return;
  return { ...diff, deletedPaths, omittedPaths, sizes };
}

export async function selectPinnedBatchSource(
  folder: string, options: ScanOptions, scope: readonly string[] | undefined, changedCount: number | undefined,
  steering: Steering, deps: Pick<ScanDeps, "gitHead" | "runPiSourceScan">, eligible: boolean, allowAttachedDeletions?: () => Promise<boolean>,
) {
  const workbenchSource = workbenchSourceRevision(folder, options.diff);
  const allowUnrelatedDiffChanges = Boolean(changedCount && options.diff);
  const candidate = !workbenchSource && (changedCount === 0 || allowUnrelatedDiffChanges)
    ? await localPinnedBatchDiff(folder, options, scope, allowUnrelatedDiffChanges) : undefined;
  const needsAttachedDeletions = Boolean(candidate?.deletedPaths.length && (options.computer || options.engineUrl));
  const localDiff = !needsAttachedDeletions || (eligible && await allowAttachedDeletions?.()) ? candidate : undefined;
  const pinnedBase = workbenchSource?.base ?? localDiff?.base;
  const sourceHead = changedCount === 0 ? await deps.gitHead?.(folder)
    : options.diff && (options.computer || options.engineUrl) ? localDiff?.head : undefined;
  const pinnedBatchEligible = eligiblePinnedBatches(options, steering, eligible && Boolean((!options.diff || pinnedBase)
    && (deps.runPiSourceScan || options.engineUrl || options.computer)));
  const captureLocal = pinnedBatchEligible && !workbenchSource && !options.diff
    && !options.engineUrl && !options.computer && options.batches !== "off";
  const worktreeBatch = captureLocal && (changedCount !== 0 || await isGitSubdirectory(folder))
    ? await captureWorktreeBatch(folder, scope, options, changedCount === undefined) : undefined;
  const preferPinnedBatches = pinnedBatchEligible
    && Boolean(changedCount === 0 || workbenchSource || worktreeBatch || (allowUnrelatedDiffChanges && pinnedBase));
  return { workbenchSource, localDiff, pinnedBase, sourceHead, worktreeBatch, preferPinnedBatches };
}

export async function assertPinnedBatchDiffUnchanged(
  folder: string, options: ScanOptions, scope: readonly string[] | undefined, scan: Pick<BatchExecutionSetup["scan"], "gitHead" | "gitBase">,
): Promise<void> {
  const current = await localPinnedBatchDiff(folder, options, scope, true);
  if (current?.head !== scan.gitHead || current?.base !== scan.gitBase) {
    throw new UsageError("The selected diff changed during the prepass. Retry the scan.");
  }
}

export function pinnedBatchSettings(steering: Steering, options: ScanOptions, scope?: readonly string[], bindRuntime = false, source?: ReviewSource, known?: KnownSet, omittedPaths?: readonly string[]): string | undefined {
  const worktreeDigest = source?.worktreeDigest;
  const scannerSettings = options.scanner?.length || options.rules?.length || options.repoIgnores
    || options.prepassTimeout !== undefined || worktreeDigest ? {
    scanners: parseScannerList(options.scanner), rules: options.rules?.length ? rulePackDigests(options.rules) : undefined, prepass: options.prepass !== "off",
    timeout: options.prepassTimeout, repoIgnores: Boolean(options.repoIgnores),
  } : undefined;
  const hotspotRounds = options.hotspotFollowUp ? coverageRounds(options) : 0;
  if (!hotspotRounds && !steering.context.length && !steering.policies.length && !scope && !options.reasoning && !scannerSettings && !bindRuntime && !worktreeDigest && !known && !options.centralPolicyDigest) return;
  const settings = [
    boundedSteeringContext(steering.context), steering.policies,
    ...(options.centralPolicyDigest ? [{ centralPolicyDigest: options.centralPolicyDigest }] : []),
    ...(hotspotRounds ? [{ hotspotRounds }] : []),
    ...(scope ? [options.skill, [...scope].sort()] : worktreeDigest ? [options.skill] : []),
    ...(omittedPaths?.length ? [{ omittedPaths: [...omittedPaths].sort() }] : []),
    ...(options.reasoning ? [{ reasoning: options.reasoning }] : []),
    ...(scannerSettings ? [scannerSettings] : []),
    ...(worktreeDigest ? [{ worktreeDigest }] : []),
    ...(bindRuntime ? [{ provider: process.env.ZERO_WORKBENCH_PROVIDER, model: process.env.ZERO_WORKBENCH_PROVIDER_MODEL, prepass: options.prepass !== "off" }] : []),
    ...(known ? [{ known: knownReviewSettings(known, options.onlyNew === true) }] : []),
  ];
  const key = `local-steering:${createHash("sha256").update(JSON.stringify(settings)).digest("hex")}`;
  return worktreeDigest && !source?.head ? directorySnapshotKey(worktreeDigest, key) : key;
}

export interface PinnedBatchRun {
  outcome: BatchOutcome;
  report: ScanReport;
  expected: readonly string[];
  unopened: readonly string[];
  usage: { inputTokens?: number; outputTokens?: number; costUsd?: number };
}

async function pinLocalBatchSource(
  folder: string, files: string[], head: string | undefined, base: string | undefined,
  protectedPaths?: readonly string[], deletedPaths?: readonly string[],
) {
  const options = { allowUnrelatedChanges: Boolean(protectedPaths), protectedPaths };
  if (!deletedPaths?.length || !head || !base) return pinScanSource(folder, files, base, options);
  const deleted = new Set(deletedPaths);
  const headFiles = files.filter(path => !deleted.has(path));
  const source = headFiles.length ? await pinScanSource(folder, headFiles, base, options) : { head, base, files: [] };
  return source && includeDeletedPrFiles(folder, base, source, options.allowUnrelatedChanges, { selection: files.filter(path => deleted.has(path)) });
}

/** The worker reserves only after runtime/pricing preflight, immediately before inference. */
export async function runPinnedSourceBatch(input: {
  setup: BatchExecutionSetup; batch: Batch; budget: number; files: string[]; options: ScanOptions;
  model?: string; modelLabel: string; reportTarget: string; roots: readonly string[]; deadline: number; batchTimeoutSeconds: number;
  interrupt?: Interrupt; remoteOnly?: boolean; deps: Pick<ScanDeps, "runPiSourceScan" | "now">;
  steering?: Steering; prePass?: PrePassLeads; known?: readonly KnownItem[]; worktreeSource?: ReviewSource; committedDiffScope?: readonly string[]; deletedPaths?: readonly string[];
  canReserve?: () => boolean; onReserved?: () => void;
}): Promise<PinnedBatchRun | undefined> {
  const { setup, batch, budget, files, options, model, deps } = input;
  if (!deps.runPiSourceScan || !files.length) return;
  const source: ReviewSource | undefined = input.worktreeSource
    ? { ...input.worktreeSource, files: input.worktreeSource.files.filter(file => files.includes(file.path)) }
    : input.remoteOnly && setup.scan.gitHead
    ? { head: setup.scan.gitHead, base: setup.scan.gitBase, files: files.map(path => ({ path, content: "", ...(setup.scan.gitBase && input.deletedPaths?.includes(path) ? { baseRevision: setup.scan.gitBase } : {}) })) }
    : await pinLocalBatchSource(setup.scan.folder, files, setup.scan.gitHead, setup.scan.gitBase, input.committedDiffScope, input.deletedPaths) ?? readWorkbenchSource(setup.scan.folder, files, options.diff, true);
  if (!source || source.files.length !== files.length || source.head !== setup.scan.gitHead || source.base !== setup.scan.gitBase || input.canReserve?.() === false) return;
  const localPr = !input.remoteOnly && !(options.computer || options.engineUrl) && options.skill === "pr-diff-review";
  const prDiff = localPr && source.head ? await pinPrDiff(setup.scan.folder, source, { allowSubset: true }) ?? readWorkbenchPrDiff(setup.scan.folder, source, options.diff!) : undefined;
  if (localPr && !prDiff) return;
  const sourceIdentity = source.head ? { gitHead: source.head } : { snapshotDigest: source.worktreeDigest };
  const leads = input.prePass ? scopedPrepassLeads(source, input.prePass) : undefined;
  const prior = input.known ? knownIn(input.known, new Set(files)) : undefined;
  const startedAt = deps.now().toISOString();
  const deadline = Math.min(input.deadline, Date.now() + input.batchTimeoutSeconds * 1000);
  const timeoutMs = deadline - Date.now();
  const empty = emptyStoredReport(startedAt);
  const blank = { report: empty, expected: files, unopened: files, usage: {} };
  if (timeoutMs <= 0 || input.interrupt?.requested()) return { ...blank, outcome: { durable: "not-dispatched", reviewed: false, failed: false, budgetExhausted: false, timedOut: timeoutMs <= 0, interrupted: input.interrupt?.requested() } };
  const coordinator = new LedgerCoordinator(setup.ledger, { batchCeilingUsd: budget });
  const controller = new AbortController();
  const watch = setInterval(() => { if (input.interrupt?.requested()) controller.abort(); }, 25);
  const coverageAllowed = input.remoteOnly || options.engineUrl || options.computer ? 0 : coverageRounds(options);
  const requireCompletePass = Boolean(input.steering?.policies.length);
  const hotspots = options.hotspotFollowUp && coverageAllowed > 0
    ? source.files.filter(file => !file.baseRevision).flatMap(file => riskyFunctionsInSource(file.path, file.content).slice(0, 3)) : [];
  let coverageUsed = 0;
  let claim: PinnedSourceClaim | null = null;
  let result: Awaited<ReturnType<NonNullable<ScanDeps["runPiSourceScan"]>>>;
  const centralPiAdmission = options.centralPiAdmission;
  // Files the batch imports, as read-only context from the same snapshot or commit: local findings reviews only.
  const related = !input.remoteOnly && !options.engineUrl && !options.computer && !prDiff && !input.steering?.policies.length
    ? await relatedBatchSource(setup.scan.folder, source, input.worktreeSource).catch(() => undefined) : undefined;
  const request: Parameters<NonNullable<ScanDeps["runPiSourceScan"]>>[0] = {
    source, ...(related?.length ? { related } : {}), model, budget, ...(options.reasoning ? { reasoning: options.reasoning } : {}), ...(prDiff ? { prDiff } : {}),
    ...(input.steering?.context.length ? { context: boundedSteeringContext(input.steering.context) } : {}),
    ...(input.steering?.policies.length ? { policies: input.steering.policies } : {}),
    environmentCredentialsOnly: options.centralEnvironmentCredentialsOnly,
    ...(centralPiAdmission ? { admitCentralProvider: (provider, actualModel) => centralPiAdmission(options, provider, actualModel) } : {}),
    ...(leads ? { leads } : {}), ...(prior ? { known: prior } : {}), timeoutMs, ...(options.provider ? { provider: options.provider } : {}), signal: controller.signal,
  };
  const runFollowUp = (first: PiSourceScanResult, paths: ReadonlySet<string>, remaining: number,
    beforeDispatch: (ceiling: number) => boolean, focus: readonly RiskyFunction[], coverageFollowup: boolean) => deps.runPiSourceScan!({
    ...request, coverageFollowup, model: first.model ?? model, provider: first.provider ?? options.provider,
    source: { ...source, files: source.files.filter(file => paths.has(file.path)) },
    ...(related?.length ? { related } : {}),
    ...(prDiff ? { prDiff: { ...prDiff, files: prDiff.files.filter(file => paths.has(file.path)) } } : {}),
    ...(leads ? { leads: leads.filter(lead => paths.has(lead.path)) } : {}),
    ...(prior ? { known: knownIn(prior, paths) } : {}),
    ...(focus.length ? { hotspots: focus } : {}),
    budget: remaining, timeoutMs: Math.max(1, deadline - Date.now()),
    beforeDispatch: ceiling => input.canReserve?.() !== false && !input.interrupt?.requested() && beforeDispatch(ceiling),
  });
  try {
    result = await deps.runPiSourceScan({
      ...request,
      beforeDispatch: (ceilingUsd, attachedReview) => {
        if (claim || input.canReserve?.() === false || input.interrupt?.requested() || Date.now() >= deadline) return false;
        claim = coordinator.claimPinnedSource({
          scanId: setup.scan.id, ...sourceIdentity, batch: batch.index, unitIds: batch.units.map(unit => unit.id),
          minBudgetUsd: ceilingUsd, maxBudgetUsd: budget, requirePinnedMode: true, attachedReview,
        });
        if (claim) input.onReserved?.();
        return options.engineUrl || options.computer ? claim?.budgetShareUsd ?? false : claim !== null;
      },
    });
    const reserved = claim as PinnedSourceClaim | null;
    // A reply cut off at its output cap, or malformed, is reviewed again within the same reservation instead of
    // leaving the whole batch unreviewed.
    const recovered = reserved && result && !requireCompletePass ? await recoverPiSourceScan({
      first: result, source, budget: reserved.budgetShareUsd, deadline, signal: controller.signal,
      run: (paths, remaining, beforeDispatch) => runFollowUp(result!, paths, remaining, beforeDispatch, [], false),
    }) : undefined;
    if (recovered) result = recovered.result;
    const first = result;
    if (reserved && first?.coverageIncomplete && coverageAllowed > 0 && !first.costUnknown) {
      const continued = await continuePiSourceCoverage({ first, source, limit: coverageAllowed, requireCompletePass,
        budget: reserved.budgetShareUsd, deadline, signal: controller.signal,
        run: (paths, remaining, beforeDispatch) => runFollowUp(first, paths, remaining, beforeDispatch,
          hotspots.filter(hotspot => paths.has(hotspot.file)), true),
      });
      result = continued.result;
      coverageUsed = continued.rounds;
    }
    if (reserved && coverageUsed === 0 && hotspots.length) {
      const paths = new Set(requireCompletePass ? files : hotspots.map(hotspot => hotspot.file));
      const followUp = await followUpPiHotspots({ first: result, requireCompletePass, budget: reserved.budgetShareUsd, deadline, signal: controller.signal,
        run: (review, remaining, beforeDispatch) => runFollowUp(review, paths, remaining, beforeDispatch, hotspots, false),
      });
      if (followUp) { result = followUp; coverageUsed++; }
    }

  } catch (error) {
    if (!claim) throw error;
    result = { findings: [], reviewed: [], costUnknown: true };
  } finally { clearInterval(watch); }

  const reserved = claim as PinnedSourceClaim | null;
  const interrupted = input.interrupt?.requested() === true;
  if (!reserved) {
    if (!result && !interrupted) return undefined;
    return { ...blank, outcome: {
      durable: "not-dispatched", reviewed: false, failed: !result?.budgetExhausted && !interrupted, budgetExhausted: result?.budgetExhausted === true,
      timedOut: result?.timedOut === true, interrupted,
      ...(result?.error ? { error: result.error } : {}),
    } };
  }
  const pending = (): PinnedBatchRun => ({ ...blank, outcome: {
    threadId: reserved.runId, durable: "pending", reviewed: false, failed: true, budgetExhausted: false, timedOut: false,
    interrupted, error: result?.error ?? "Committed-source batch usage is unresolved. Its reservation is held and cannot be replayed.",
  } });
  const cost = result?.costUsd;
  if (!result || result.costUnknown || cost === undefined || !Number.isFinite(cost) || cost < 0 || cost > reserved.budgetShareUsd) return pending();

  const reviewed = !interrupted && !result.error && result.reviewed.length === files.length && files.every(path => result.reviewed.includes(path));
  const unopened = interrupted ? files : files.filter(path => !result.reviewed.includes(path));
  const findings = reviewed ? tagCustomFindings(result.findings, input.prePass?.leads.filter(lead => lead.ruleSource === "custom")) : [];
  const timedOut = result.timedOut === true && Date.now() >= input.deadline;
  const batchTimedOut = result.timedOut === true && !timedOut;
  const failed = !reviewed && !interrupted && !result.budgetExhausted && !result.timedOut;
  const usage = { inputTokens: result.inputTokens, outputTokens: result.outputTokens, costUsd: cost };
  const outcome: BatchOutcome = {
    threadId: reserved.runId, durable: "settled", reviewed, failed, costUsd: cost, interrupted,
    budgetExhausted: result.budgetExhausted === true, timedOut, batchTimedOut,
    ...(result.error ? { error: result.error } : {}), ...(failed && result.failure ? { failure: result.failure } : {}),
    evidence: { ...unitEvidence({ stored: { findings }, done: { usage } }), records: findings },
  };
  const completedAt = deps.now().toISOString();
  const report = toScanReport({
    target: input.reportTarget, threadId: reserved.runId, startedAt, completedAt, budgetUsd: reserved.budgetShareUsd, costUsd: cost,
    failed, interrupted, budgetExhausted: outcome.budgetExhausted, timedOut: timedOut || batchTimedOut,
    sourceReview: { runner: "pi", ...(result.model ? { model: result.model } : {}), ...(source.head ? { head: source.head } : {}), ...("worktreeDigest" in source && source.worktreeDigest ? { worktreeDigest: source.worktreeDigest } : {}), ...(source.base ? { base: source.base } : {}), files: files.length, reviewed: files.length - unopened.length, ...(reviewed && result.policyVerdicts ? { policyVerdicts: result.policyVerdicts } : {}), ...(result.prepass || input.prePass ? { prepass: result.prepass ?? { tools: input.prePass!.tools, leads: leads?.length ?? 0, ...(input.worktreeSource && options.repoIgnores ? { input: "worktree" as const } : {}) } } : {}) },
    fileCoverage: { inScope: files.length, opened: files.length - unopened.length, unopened, unopenedCount: unopened.length, rounds: result.fileCoverage?.rounds ?? { allowed: coverageAllowed, used: coverageUsed } },
    ...(result.error ? { error: result.error } : {}),
  }, { ...empty, findings });
  const receipt: PinnedSourceReceipt = {
    runId: reserved.runId, leaseId: reserved.leaseId, scanId: setup.scan.id, batch: batch.index, ...sourceIdentity,
    unitIds: batch.units.map(unit => unit.id), costUsd: cost, reviewed,
    ...(!reviewed ? { failureCause: interrupted ? "cancelled" : timedOut || batchTimedOut ? "timeout" : outcome.budgetExhausted ? "budget" : outcome.failure?.cause ?? "incomplete" } : {}),
    unitResults: unitResultRows({ scanId: setup.scan.id, units: batch.units, outcome, record: unitRecord(result.model ?? input.modelLabel, options, input.roots), startedAt, finishedAt: completedAt }),
  };
  try {
    if (settlePinnedBatchReport(setup.ledger, options.dbPath, report, receipt, setup.scan.folder) === "pending") return pending();
  } catch { return pending(); }
  return { outcome, report, usage, expected: files, unopened };
}


/** Fence the whole invocation: compatibility can run only before the first bounded dispatch. */
export function pinnedBatchRunner(
  setup: BatchExecutionSetup, modelField: (options: ScanOptions) => { model?: string }, modelLabel: (options: ScanOptions) => string,
) {
  let dispatched = false;
  let ordinaryStarted = false;
  let unresolved = false;
  const checking = new Set<Promise<void>>();
  const blocked = (error: string) => ({ outcome: {
    durable: "not-dispatched" as const, reviewed: false, budgetExhausted: false, timedOut: false, failed: true, error,
  } });
  return {
    async run(ctx: PassContext, batch: Batch, budget: number, files: string[], fileCount: number, prePass: PrePassLeads | undefined):
      Promise<{ outcome: BatchOutcome; pass?: PassResult } | undefined> {
      if (ordinaryStarted) return;
      if (unresolved) return blocked("An earlier committed-source reservation is unresolved.");
      const attached = Boolean(ctx.options.computer || ctx.options.engineUrl);
      const mirroredScanner = attached && !ctx.remoteOnly && Boolean(ctx.options.scanner?.length || ctx.options.rules?.length);
      const scannerReady = mirroredScanner ? Boolean(ctx.prePass || ctx.options.prepass === "off")
        : Boolean(!prePass || setup.scan.gitBase || !attached);
      if (scannerReady && files.length === fileCount) {
        let done!: () => void;
        const preflight = new Promise<void>(resolve => { done = resolve; });
        checking.add(preflight);
        const ready = () => { checking.delete(preflight); done(); };
        let pinned: PinnedBatchRun | undefined;
        try {
          pinned = await runPinnedSourceBatch({
            setup, batch, budget, files, options: ctx.options, steering: ctx.steering, prePass, known: ctx.known, worktreeSource: ctx.worktreeSource,
            committedDiffScope: setup.scan.gitBase && !ctx.remoteOnly && ctx.scope ? [...ctx.scope, ...(ctx.omittedPrPaths ?? [])] : undefined, deletedPaths: ctx.deletedPaths, model: modelField(ctx.options).model,
            modelLabel: modelLabel(ctx.options), reportTarget: ctx.resolved.reportTarget, roots: ctx.resolved.roots, deadline: ctx.deadline,
            batchTimeoutSeconds: Number(ctx.options.batchTimeout ?? DEFAULT_BATCH_TIMEOUT_SECONDS), interrupt: ctx.interrupt, remoteOnly: ctx.remoteOnly,
            deps: ctx.options.computer || ctx.options.engineUrl ? { ...ctx.deps, runPiSourceScan: attachedBatchInference(ctx, setup.scan.id) } : ctx.deps,
            canReserve: () => !unresolved && !ordinaryStarted,
            onReserved: () => { dispatched = true; ready(); },
          });
          if (pinned?.outcome.durable === "pending") unresolved = true;
        } finally { ready(); }
        if (pinned) {
          const { outcome } = pinned;
          if (unresolved && outcome.durable === "not-dispatched") return blocked("An earlier committed-source reservation is unresolved.");
          const pass: PassResult | undefined = outcome.threadId ? {
            threadId: outcome.threadId, stored: pinned.report,
            done: { session: {}, usage: pinned.usage, failed: outcome.failed, claimBlocked: false, ...(outcome.error ? { error: outcome.error } : {}) },
            budgetExhausted: outcome.budgetExhausted, timedOut: outcome.timedOut, batchTimedOut: outcome.batchTimedOut === true,
            interrupted: outcome.interrupted, costUsd: outcome.costUsd, children: [], toolCalls: "",
            files: { expected: pinned.expected, unopened: pinned.unopened, rounds: pinned.report.fileCoverage?.rounds.used ?? 0 }, failure: outcome.failure,
          } : undefined;
          return { outcome, pass };
        }
      }
      // An ineligible worker must not downgrade while another has yet to reserve or decline.
      // Directory snapshots (no git HEAD) may fall back to the console path the same way committed
      // pins do when Pi declines before reserving. Dirty git worktree pins keep their fence: console
      // review would abandon the captured bytes.
      while (!dispatched && checking.size) await Promise.all([...checking]);
      if (ordinaryStarted) return;
      if (ctx.remoteOnly || ctx.worktreeSource?.head || workbenchSourceRevision(setup.scan.folder, ctx.options.diff) || dispatched || setup.resumed || !setup.ledger.disableUnusedPinnedSource(setup.scan.id)) {
        return blocked("The pending batch is ineligible for bounded source review and its scan has durable execution state.");
      }
      ordinaryStarted = true;
      return undefined;
    },
  };
}

/** Rebuild file coverage for resumed batches from the reports and their retained unit memberships. */
export function savedPinnedCoverage(
  reports: ReadonlyMap<string, ScanReport>,
  units: readonly { unitId: string; path: string; files?: readonly string[] }[],
  results: readonly { unitId: string; threadId?: string }[],
  allowed: number,
  plannedPaths?: readonly string[],
) {
  const pathsByUnit = new Map(units.map(unit => [unit.unitId, unit.files ?? [unit.path]]));
  const pathsByThread = new Map<string, Set<string>>();
  for (const { unitId, threadId } of results) {
    if (!threadId || !reports.has(threadId)) continue;
    const paths = pathsByThread.get(threadId) ?? new Set<string>();
    for (const path of pathsByUnit.get(unitId) ?? []) paths.add(path);
    pathsByThread.set(threadId, paths);
  }
  const passes = [...reports].flatMap(([id, report]) => {
    const expected = [...(pathsByThread.get(id) ?? [])];
    const coverage = report.fileCoverage;
    return coverage && coverage.inScope === expected.length
      ? [{ files: { expected, unopened: coverage.unopened, rounds: coverage.rounds.used } }] : [];
  });
  if (plannedPaths?.length) passes.push({ files: { expected: [...plannedPaths], unopened: [...plannedPaths], rounds: 0 } });
  return fileCoverageOf(passes, allowed);
}
