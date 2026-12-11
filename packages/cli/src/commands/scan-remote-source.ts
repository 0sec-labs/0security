import type { KnownItem, PolicyEntry, PrePassLeads, SteeringFile } from "@0/engine/shared";
import { z } from "zod";
import { ConsoleRequestError, type ConsoleClient } from "../console-client.js";
import { emptyRemotePrCoverage, attachedPolicyEnvelopeFor, ATTACHED_POLICY_MATCH_CAPABILITY, ENGINE_BATCH_POLICY_CAPABILITY, ENGINE_BATCH_REPORT_POLICY_CAPABILITY, ATTACHED_BATCH_BUDGET_CAPABILITY, ATTACHED_BATCH_CAP_CAPABILITY, ATTACHED_BATCH_MEMBER_CAPABILITY, ENGINE_RULES_CAPABILITY, REMOTE_BATCH_CAPABILITY, REMOTE_BATCH_DIFF_CAPABILITY } from "../remote-batch-plan.js";
import { boundedPolicySchema } from "../scan-bounded-policy.js";
import { SOURCE_KNOWN_CAPABILITY, boundedKnownHints, knownIn } from "../scan-known.js";
import { boundedSteeringContext } from "../scan-bounded-context.js";
import type { RepositoryContextMode } from "../scan-pinned-context.js";
import { scopedPrepassLeads, type PinnedPrepassLead } from "../scan-pinned-prepass.js";
import { reviewScopeFiles } from "../scan-review.js";
import { includeDeletedPrFiles, pinPrDiff } from "../scan-pinned-pr-diff.js";
import { pinScanSource, resolvePinnedSourceDiff, type PinnedScanSource } from "../scan-pinned-source.js";
import { providerRetryFailure, scrubFailureText } from "../scan-failure.js";
import { coverageRounds, DEFAULT_RETRIES } from "../scan-batches.js";
import { sourceReviewPathsDigest } from "../source-review-selection.js";
import { emptyStoredReport } from "../scan-report.js";
import type { PassContext, PassResult } from "./scan.js";

const CAPABILITY = "source-review-v1";
const MIRRORED_REVISION_CHANGED = "The mirrored checkout or diff changed after planning. Start a new scan to review the current revisions.";
const PARTIAL_PR_CAPABILITY = "source-review-partial-pr-v1";
const COMMITTED_DIFF_CAPABILITY = "source-review-committed-diff-v1";
export const SOURCE_REVIEW_DEADLINE_CAPABILITY = "source-review-deadline-v1";
export const SOURCE_REVIEW_HOTSPOT_CAPABILITY = "source-review-hotspot-v1";
export const SOURCE_POLICY_HOTSPOT_CAPABILITY = "source-review-policy-hotspot-v1";
export const SOURCE_REVIEW_COVERAGE_CAPABILITY = "source-review-coverage-v1";
export const SOURCE_REVIEW_RETRY_CAPABILITY = "source-review-retry-v1";
type SourceSelection = { head: string; base?: string; paths: readonly string[]; deletedPaths?: readonly string[]; committedDiff?: true; partialPr?: true };
export const REMOTE_MULTIPASS_BUDGET_CAPABILITY = "source-review-remote-multipass-budget-v1";
export const REMOTE_MULTIPASS_CAPABILITY = "source-review-remote-multipass-v1";
export const REMOTE_REVISION_CAPABILITY = "source-review-remote-revision-v1";
export const REMOTE_WORKSPACE_CAPABILITY = "source-review-remote-workspace-v1";
export const PINNED_PR_DELETIONS_CAPABILITY = "source-review-pinned-pr-deletions-v1";
export const REMOTE_PR_DELETIONS_CAPABILITY = "source-review-remote-pr-deletions-v1";
export const REMOTE_DIFF_CAPABILITY = "source-review-remote-diff-v1";
export const REPOSITORY_CONTEXT_CAPABILITY = "source-review-repo-context-v1";
export const SOURCE_POLICY_CAPABILITY = "source-review-policy-v1";
export const SOURCE_CONTEXT_CAPABILITY = "source-review-context-v1";
export const REMOTE_PREPASS_CAPABILITY = "source-review-remote-prepass-v1";
export const REMOTE_SCANNERS_CAPABILITY = "source-review-remote-scanners-v1";
export const PINNED_PREPASS_CAPABILITY = "source-review-pinned-prepass-v1";
export const SCANNER_LEADS_CAPABILITY = "source-review-scanner-leads-v1";
const REMOTE_FILES_CAPABILITY = "source-review-remote-files-v1";
export const REMOTE_PARTIAL_PR_CAPABILITY = "source-review-remote-partial-pr-v1";
type RemoteDiff = { ref: string; pr: boolean };
interface RemoteWorkspaceSelection { multipassId?: string; multipassBudgetUsd?: number; expectedRevision?: { head: string; base?: string }; diff?: RemoteDiff; allowPartial?: boolean; paths?: readonly string[]; prepass?: boolean; repositoryContext?: RepositoryContextMode }
interface SourceRequestOptions { multipass?: { id: string; budgetUsd: number }; centralPolicyDigest?: string; enginePolicyDigest?: string; engineReportPolicy?: PassContext["engineReportPolicy"]; attachedPolicyEnvelope?: string; signal?: AbortSignal; retryOnce?: boolean; coverageFollowups?: number; hotspotFollowUp?: boolean; onDefinitiveIneligible?: () => void; remoteBatch?: boolean; attachedBatchMember?: boolean; attachedBatchId?: string; remoteBatchPr?: boolean; remoteBatchPrepass?: boolean; pinnedPrepass?: boolean; remoteScanners?: string[]; engineRules?: true | string; scannerLeads?: { tools: string[]; leads: PinnedPrepassLead[] }; inferenceCapUsd?: number; selection?: SourceSelection; remoteWorkspace?: RemoteWorkspaceSelection; repositoryContext?: RepositoryContextMode; context?: readonly SteeringFile[]; policies?: readonly PolicyEntry[]; known?: readonly KnownItem[] }

export function remoteWorkspaceCapability(selection: RemoteWorkspaceSelection): string {
  if (selection.diff) return REMOTE_DIFF_CAPABILITY;
  return selection.paths ? REMOTE_FILES_CAPABILITY : REMOTE_WORKSPACE_CAPABILITY;
}
const sourceStatus = z.object({
  version: z.literal(1),
  state: z.enum(["ineligible", "running", "complete", "unresolved", "blocked", "empty"]),
  sessionId: z.string(),
  head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  base: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  files: z.number().int().min(1).max(40).optional(),
  reportId: z.uuid().optional(),
  partialPr: z.literal(true).optional(),
  fileCoverage: emptyRemotePrCoverage.optional(),
  pathsDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  failure: providerRetryFailure.optional().catch(undefined),
  opened: z.number().int().min(0).max(40).optional(),
  cancelled: z.boolean().optional(),
  authenticationRejected: z.literal(true).optional(),
  error: z.string().transform(message => message.slice(0, 2048)).optional(),
  timedOut: z.boolean().optional(),
  budgetExhausted: z.boolean().optional(),
  usage: z.object({
    inputTokens: z.number().nonnegative().int().safe().optional(),
    outputTokens: z.number().nonnegative().int().safe().optional(),
    costUsd: z.number().nonnegative().finite().optional(),
  }).optional(),
});
const envelope = z.object({ sourceReview: sourceStatus });
type SourceStatus = z.infer<typeof sourceStatus>;

export function attachedEmptyPrResult(startedAt: string, head: string, base: string, partialPr?: boolean,
  fileCoverage?: z.infer<typeof emptyRemotePrCoverage>): PassResult {
  return {
    threadId: "none",
    stored: { ...emptyStoredReport(startedAt), ...(partialPr && fileCoverage ? { fileCoverage } : {}),
      sourceReview: { runner: "pi", head, base, files: 0, reviewed: 0, ...(partialPr ? { partialPr: true } : {}) } },
    done: { session: {}, failed: false, claimBlocked: false, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      reply: partialPr ? "The engine found no reviewable files in the pinned PR." : "No committed source files changed on the engine." },
    costUsd: 0, budgetExhausted: false, timedOut: false, batchTimedOut: false, toolCalls: "",
    files: { expected: [], unopened: [], rounds: 0 }, children: [],
  };
}


export async function captureEmptyMirroredPr(
  folder: string, options: PassContext["options"], openClient: () => Promise<ConsoleClient>,
): Promise<PinnedScanSource | undefined> {
  const { diff } = options;
  if (!diff || options.skill !== "pr-diff-review" || !(options.engineUrl || options.computer)
    || options.matchers || options.repoMatchers || options.prepass === "only" || options.resume || options.rescan || options.force
    || options.batches === "on" || (options.centralGuard && !options.centralPolicyDigest)) return;
  const revision = await resolvePinnedSourceDiff(folder, diff, { allChanges: true, allowUnrelatedChanges: true });
  if (!revision?.paths.length) return;
  const source = await includeDeletedPrFiles(folder, revision.base, { head: revision.head, base: revision.base, files: [] }, true, { allowPartial: options.allowPartial });
  const partial = source.files.length !== revision.paths.length;
  if ((partial && !options.allowPartial) || !await pinPrDiff(folder, source, { allowSubset: partial })) return;
  const client = await openClient();
  if (await client.supportsCapability?.(PINNED_PR_DELETIONS_CAPABILITY)
      && (!partial || await client.supportsCapability?.(PARTIAL_PR_CAPABILITY))) return source;
}

export function eligibleAttachedSourceReview(ctx: PassContext, batch: boolean, hasLeads: boolean): boolean {
  const { options } = ctx;
  const localScanner = Boolean(options.scanner?.length || options.rules?.length);
  const customMatchers = Boolean(options.matchers || options.repoMatchers);
  const pinnedAttached = Boolean(ctx.attachedMultipassId && ctx.sourceHead);
  return Boolean((options.engineUrl || options.computer || ctx.sourceHead) && (ctx.total === 1 || pinnedAttached) && !batch && (!hasLeads || localScanner || (!options.repoIgnores && options.prepassTimeout === undefined))
    && (options.skill === "scan" || options.skill === "review" || (options.skill === "policy-check" && ctx.steering.policies.length) || (options.skill === "pr-diff-review" && options.diff))
    && (!(options.diff || options.onlyFiles || customMatchers) || Boolean(ctx.sourceHead && (ctx.scopeFiles.length || ctx.emptyMirroredPr) && ctx.scopeFiles.length <= 40))
    && !options.resume && !options.rescan
    && !options.force
    && !options.pocImage && !process.env.ZERO_POC_IMAGE?.trim()
    && (!localScanner || ctx.sourceHead)
    && (!options.centralGuard || options.centralPolicyDigest));
}

/** Zero omits the protocol field. Undefined means an explicit limit could not be honored. */
export async function attachedCoverageFollowups(client: Pick<ConsoleClient, "supportsCapability">, options: Pick<PassContext["options"], "coverageRounds" | "hotspotFollowUp">, policyReview: boolean): Promise<number | undefined> {
  const limit = coverageRounds(options);
  if (limit === 0) return 0;
  if (options.hotspotFollowUp && !await client.supportsCapability?.(policyReview
    ? SOURCE_POLICY_HOTSPOT_CAPABILITY : SOURCE_REVIEW_HOTSPOT_CAPABILITY)) return undefined;
  if (await client.supportsCapability?.(SOURCE_REVIEW_COVERAGE_CAPABILITY)) return limit;
  return options.coverageRounds === undefined ? 0 : undefined;
}

export async function startAttachedSourcePass(client: ConsoleClient, id: string, ctx: PassContext, budget: number, prepass?: PrePassLeads): Promise<PassResult | undefined> {
  const coverageFollowups = await attachedCoverageFollowups(client, ctx.options, ctx.steering.policies.length > 0);
  if (coverageFollowups === undefined) return;
  const hotspotFollowUp = Boolean(ctx.options.hotspotFollowUp && coverageFollowups);
  const retries = Number(ctx.options.retries ?? DEFAULT_RETRIES);
  const retryOnce = retries > 0 && await client.supportsCapability?.(SOURCE_REVIEW_RETRY_CAPABILITY);
  if (ctx.options.retries !== undefined && retries > 0 && !retryOnce) return;
  const context = boundedSteeringContext(ctx.steering.context);
  const customMatchers = Boolean(ctx.options.matchers || ctx.options.repoMatchers);
  const selectionPaths = () => ctx.options.diff || ctx.options.onlyFiles || customMatchers
    ? ctx.scopeFiles : reviewScopeFiles(ctx.resolved.folder);
  const known = ctx.known && knownIn(ctx.known, new Set(selectionPaths()));
  const policies = ctx.steering.policies.length ? boundedPolicySchema.safeParse(ctx.steering.policies).data : undefined;
  if (ctx.steering.policies.length && !policies) return;
  const localScanner = Boolean(ctx.options.scanner?.length || ctx.options.rules?.length);
  const pr = ctx.options.skill === "pr-diff-review";
  const committedDiff = !pr && Boolean(ctx.options.diff) && await client.supportsCapability?.(COMMITTED_DIFF_CAPABILITY);
  const pinnedDiff = pr || committedDiff;
  const multipass = ctx.attachedMultipassId && await client.supportsCapability?.(REMOTE_MULTIPASS_BUDGET_CAPABILITY)
    ? { id: ctx.attachedMultipassId, budgetUsd: Number(ctx.options.budget) } : undefined;
  if (ctx.total > 1 && (!multipass && (!pr || ctx.options.centralPolicyDigest) || (ctx.options.diff && !pinnedDiff))) return;
  const allowUnrelatedChanges = pinnedDiff && Boolean(ctx.options.computer || ctx.options.engineUrl);
  const pinSelection = (paths: readonly string[]) => pinScanSource(ctx.resolved.folder, paths, pinnedDiff ? ctx.options.diff : undefined,
    { changedPaths: ctx.scope, allowUnrelatedChanges });
  const includeDeletions = pr && !customMatchers && await client.supportsCapability?.(PINNED_PR_DELETIONS_CAPABILITY);
  const captureSelection = async (paths: readonly string[]) => {
    if (ctx.emptyMirroredPr) return includeDeletions ? ctx.emptyMirroredPr : undefined;
    const pinned = await pinSelection(paths);
    if (!pinned?.base) return pinned;
    const source = includeDeletions
      ? await includeDeletedPrFiles(ctx.resolved.folder, pinned.base, pinned, allowUnrelatedChanges, { allowPartial: ctx.options.allowPartial }) : pinned;
    if (!pr || !ctx.options.allowPartial) return source;
    const patch = await pinPrDiff(ctx.resolved.folder, source, { allowSubset: true, omitUncitable: true });
    if (!patch?.files.length || patch.files.length === source.files.length) return source;
    const citable = new Set(patch.files.map(file => file.path));
    return { ...source, files: source.files.filter(file => citable.has(file.path)) };
  };
  const capturePlannedSelection = async (paths: readonly string[]) => {
    const source = await captureSelection(paths);
    if (allowUnrelatedChanges && ctx.sourceBase) {
      const current = source && !ctx.emptyMirroredPr ? source
        : await resolvePinnedSourceDiff(ctx.resolved.folder, ctx.options.diff!, { allowUnrelatedChanges: true });
      if (current?.head !== ctx.sourceHead || current?.base !== ctx.sourceBase) {
        throw new Error(MIRRORED_REVISION_CHANGED);
      }
    }
    return source;
  };
  const selectionForDiff = async (source: PinnedScanSource, paths: readonly string[]): Promise<SourceSelection> => {
    const partial = pr && ((customMatchers && source.files.length < new Set(ctx.scope).size)
      || (ctx.options.allowPartial && Boolean((await pinPrDiff(ctx.resolved.folder, source, { allowSubset: true }))?.omittedPaths?.length)));
    return {
      head: source.head, base: source.base, paths: source.files.length !== paths.length || partial ? source.files.map(file => file.path) : paths,
      ...(source.files.some(file => file.baseRevision) ? { deletedPaths: source.files.filter(file => file.baseRevision).map(file => file.path) } : {}),
      ...(committedDiff ? { committedDiff: true } : {}),
      ...(partial ? { partialPr: true } : {}),
    };
  };
  const pinnedPrepass = Boolean(!localScanner && prepass?.leads.length);
  if (localScanner || customMatchers) {
    if (localScanner && !prepass && ctx.options.prepass !== "off") return;
    const paths = selectionPaths();
    if (customMatchers && ctx.options.diff) {
      const changedPaths = new Set(ctx.scope);
      if (!pinnedDiff || paths.some(path => !changedPaths.has(path))) return;
    }
    const source = await capturePlannedSelection(paths);
    if (!source || source.head !== ctx.sourceHead || (pinnedDiff && !source.base)) return;
    return tryAttachedSourceReview(client, id, ctx, budget, { multipass, centralPolicyDigest: ctx.options.centralPolicyDigest, attachedPolicyEnvelope: ctx.options.attachedPolicyEnvelope, retryOnce, coverageFollowups, hotspotFollowUp, selection: await selectionForDiff(source, paths), context, policies, known: ctx.known && knownIn(ctx.known, new Set(source.files.map(file => file.path))), pinnedPrepass,
      ...(localScanner && prepass ? { scannerLeads: { tools: prepass.tools, leads: scopedPrepassLeads(source, prepass) } } : {}) });
  }
  if (multipass && !(ctx.options.diff || ctx.options.onlyFiles)) {
    const paths = selectionPaths();
    const source = await capturePlannedSelection(paths);
    if (!source || source.head !== ctx.sourceHead) return;
    return tryAttachedSourceReview(client, id, ctx, budget, { multipass, centralPolicyDigest: ctx.options.centralPolicyDigest,
      attachedPolicyEnvelope: ctx.options.attachedPolicyEnvelope, retryOnce, coverageFollowups, hotspotFollowUp,
      selection: { head: source.head, paths }, context, policies, known, pinnedPrepass });
  }
  if (!(ctx.options.diff || ctx.options.onlyFiles)) return tryAttachedSourceReview(client, id, ctx, budget, { multipass, centralPolicyDigest: ctx.options.centralPolicyDigest, attachedPolicyEnvelope: ctx.options.attachedPolicyEnvelope, retryOnce, coverageFollowups, hotspotFollowUp, context, policies, known, pinnedPrepass });
  const head = ctx.sourceHead;
  const currentHead = await ctx.deps.gitHead?.(ctx.resolved.folder);
  if (allowUnrelatedChanges && ctx.sourceBase && currentHead !== head) {
    throw new Error(MIRRORED_REVISION_CHANGED);
  }
  if (!head || head !== currentHead || (!allowUnrelatedChanges && (await ctx.deps.changedFiles(ctx.resolved.folder))?.size !== 0)) return;
  const requested = new Set(ctx.scope);
  if (ctx.scopeFiles.some(path => !requested.has(path))) return;
  if (pinnedDiff) {
    const source = await capturePlannedSelection(ctx.scopeFiles);
    if (source?.head !== head || !source.base) return;
    return tryAttachedSourceReview(client, id, ctx, budget, { multipass, centralPolicyDigest: ctx.options.centralPolicyDigest, attachedPolicyEnvelope: ctx.options.attachedPolicyEnvelope, retryOnce, coverageFollowups, hotspotFollowUp, selection: await selectionForDiff(source, ctx.scopeFiles), context, policies, known: ctx.known && knownIn(ctx.known, new Set(source.files.map(file => file.path))), pinnedPrepass });
  }
  return tryAttachedSourceReview(client, id, ctx, budget, { multipass, centralPolicyDigest: ctx.options.centralPolicyDigest, attachedPolicyEnvelope: ctx.options.attachedPolicyEnvelope, retryOnce, coverageFollowups, hotspotFollowUp, selection: { head, paths: ctx.scopeFiles }, context, policies, known, pinnedPrepass });
}

/** No console message or replacement inference can follow an ambiguous start. */
export async function tryAttachedSourceReview(
  client: ConsoleClient, id: string, ctx: Pick<PassContext, "deadline" | "interrupt"> & { deps: Pick<PassContext["deps"], "now" | "sleep" | "loadReport"> }, budget: number, { multipass, signal: dispatchSignal, centralPolicyDigest, enginePolicyDigest, engineReportPolicy, attachedPolicyEnvelope, retryOnce, coverageFollowups, hotspotFollowUp, selection, remoteWorkspace, repositoryContext, context, policies, known, remoteBatch, attachedBatchMember, attachedBatchId, remoteBatchPr, remoteBatchPrepass, pinnedPrepass, remoteScanners, engineRules, scannerLeads, inferenceCapUsd, onDefinitiveIneligible }: SourceRequestOptions = {},
): Promise<PassResult | undefined> {
  const requiredCapabilities = [
    remoteBatch ? REMOTE_BATCH_CAPABILITY : remoteWorkspace ? remoteWorkspaceCapability(remoteWorkspace) : selection?.committedDiff ? COMMITTED_DIFF_CAPABILITY : selection?.base ? "source-review-pr-v1" : CAPABILITY,
    ...(centralPolicyDigest ? [ATTACHED_POLICY_MATCH_CAPABILITY] : []),
    ...(enginePolicyDigest ? [ENGINE_BATCH_POLICY_CAPABILITY] : []),
    ...(engineReportPolicy ? [ENGINE_BATCH_REPORT_POLICY_CAPABILITY] : []),
    ...(selection?.partialPr ? [PARTIAL_PR_CAPABILITY] : []),
    ...(selection?.deletedPaths ? [PINNED_PR_DELETIONS_CAPABILITY] : []),
    ...(attachedBatchMember ? [ATTACHED_BATCH_MEMBER_CAPABILITY] : []),
    ...(attachedBatchId ? [ATTACHED_BATCH_BUDGET_CAPABILITY] : []),
    ...(remoteBatch && selection?.base ? [REMOTE_BATCH_DIFF_CAPABILITY] : []),
    ...(engineRules ? [ENGINE_RULES_CAPABILITY] : []),
    ...(remoteScanners ? [REMOTE_SCANNERS_CAPABILITY] : []),
    ...(scannerLeads ? [SCANNER_LEADS_CAPABILITY] : []),
    ...(remoteBatchPrepass ? [REMOTE_PREPASS_CAPABILITY] : []),
    ...(pinnedPrepass ? [PINNED_PREPASS_CAPABILITY] : []),
    ...(context?.length ? [SOURCE_CONTEXT_CAPABILITY] : []),
    ...(known ? [SOURCE_KNOWN_CAPABILITY] : []),
    ...(policies?.length ? [SOURCE_POLICY_CAPABILITY] : []),
    ...(remoteWorkspace?.repositoryContext ? [REPOSITORY_CONTEXT_CAPABILITY] : []),
    ...(remoteWorkspace?.expectedRevision ? [REMOTE_REVISION_CAPABILITY] : []),
    ...(remoteWorkspace?.multipassBudgetUsd ? [REMOTE_MULTIPASS_CAPABILITY] : []),
    ...(multipass || remoteWorkspace?.multipassId ? [REMOTE_MULTIPASS_BUDGET_CAPABILITY] : []),
    ...(inferenceCapUsd !== undefined ? [ATTACHED_BATCH_CAP_CAPABILITY] : []),
  ];
  for (const capability of requiredCapabilities) {
    if (!await client.supportsCapability?.(capability)) {
      onDefinitiveIneligible?.();
      return;
    }
  }
  const forwardedPolicy = await attachedPolicyEnvelopeFor(client, attachedPolicyEnvelope);
  const enforceDeadline = await client.supportsCapability?.(SOURCE_REVIEW_DEADLINE_CAPABILITY);
  const startedAt = ctx.deps.now().toISOString();
  const root = `/api/console/sessions/${encodeURIComponent(id)}/source-review`;
  const isInterrupted = () => dispatchSignal?.aborted === true || ctx.interrupt?.requested() === true;
  const workspaceDiff = remoteWorkspace?.diff;
  const remoteDiff = workspaceDiff?.pr ? {
    ...workspaceDiff,
    ...(await client.supportsCapability?.(REMOTE_PR_DELETIONS_CAPABILITY) ? { includeDeletions: true } : {}),
    ...(remoteWorkspace?.allowPartial && await client.supportsCapability?.(REMOTE_PARTIAL_PR_CAPABILITY) ? { allowPartial: true } : {}),
  } : workspaceDiff;
  let startSent = false;
  const request = async (action: "start" | "status" | "cancel"): Promise<SourceStatus | undefined> => {
    const cancelling = action === "cancel";
    const remaining = Math.floor(ctx.deadline - Date.now());
    if (!cancelling && (remaining <= 0 || isInterrupted())) return undefined;
    const timeout = AbortSignal.timeout(cancelling ? 5_000 : Math.min(30_000, remaining));
    const interrupt = new AbortController();
    const watch = !cancelling && ctx.interrupt ? setInterval(() => {
      if (ctx.interrupt?.requested()) interrupt.abort();
    }, 25) : undefined;
    try {
      const signals = [timeout, ...(watch ? [interrupt.signal] : []), ...(!cancelling && dispatchSignal ? [dispatchSignal] : [])];
      const signal = signals.length === 1 ? timeout : AbortSignal.any(signals);
      if (action === "start") startSent = true;
      const parsed = envelope.safeParse(await client.request("POST", `${root}/${action}`, { version: 1, ...(action === "start" ? { ...selection, ...(multipass ? { remoteMultipassId: multipass.id, remoteMultipassBudgetUsd: multipass.budgetUsd } : {}), ...(centralPolicyDigest ? { centralPolicyDigest } : {}), ...(enginePolicyDigest ? { enginePolicyDigest } : {}), ...(engineReportPolicy ? { engineReportPolicy } : {}), ...(forwardedPolicy ? { attachedPolicyEnvelope: forwardedPolicy } : {}), ...(enforceDeadline ? { timeoutMs: Math.min(120_000, remaining) } : {}), ...(retryOnce ? { retryOnce: true } : {}), ...(coverageFollowups ? { coverageFollowups } : {}), ...(hotspotFollowUp ? { hotspotFollowUp: true } : {}), ...(remoteScanners ? { remoteScanners } : {}), ...(engineRules ? { engineRules } : {}), ...(scannerLeads ? { scannerLeads } : {}), ...(remoteBatch ? { remoteBatch: true } : {}), ...(attachedBatchMember ? { attachedBatchMember: true } : {}), ...(attachedBatchId ? { attachedBatchId } : {}), ...(remoteBatchPr ? { remoteBatchPr: true } : {}), ...(repositoryContext ? { repositoryContext } : {}), ...((remoteBatchPrepass || pinnedPrepass) ? { remotePrepass: true } : {}), ...(inferenceCapUsd !== undefined ? { inferenceCapUsd } : {}), ...(context?.length ? { context } : {}), ...(known ? { known: boundedKnownHints(known) } : {}), ...(policies?.length ? { policies } : {}), ...(remoteWorkspace ? { remoteWorkspace: true, ...(remoteWorkspace.multipassBudgetUsd ? { remoteMultipassBudgetUsd: remoteWorkspace.multipassBudgetUsd } : {}), ...(remoteWorkspace.multipassId ? { remoteMultipassId: remoteWorkspace.multipassId } : {}), ...(remoteWorkspace.expectedRevision ? { remoteExpectedRevision: remoteWorkspace.expectedRevision } : {}), ...(remoteDiff ? { remoteDiff } : {}), ...(remoteWorkspace.paths ? { remoteFiles: remoteWorkspace.paths } : {}), ...(remoteWorkspace.prepass ? { remotePrepass: true } : {}), ...(remoteWorkspace.repositoryContext ? { repositoryContext: remoteWorkspace.repositoryContext } : {}) } : {}) } : {}) }, signal));
      return parsed.success && parsed.data.sourceReview.sessionId === id ? parsed.data.sourceReview : undefined;
    } catch { return undefined; }
    finally { clearInterval(watch); }
  };
  let state = await request("start");
  if (!startSent) {
    return {
      threadId: id, stored: emptyStoredReport(startedAt),
      done: { session: {}, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, failed: false, claimBlocked: false },
      costUsd: 0, budgetExhausted: false, timedOut: ctx.deadline - Date.now() < 1, batchTimedOut: false, interrupted: isInterrupted(),
      toolCalls: "", files: { expected: [], unopened: [], rounds: 0 }, children: [],
    };
  }
  if (state?.state === "ineligible") { onDefinitiveIneligible?.(); return; }
  if (state?.state === "empty" && remoteWorkspace?.diff && state.head && state.base) {
    const partialPr = remoteWorkspace.diff.pr && state.partialPr;
    return attachedEmptyPrResult(startedAt, state.head, state.base, partialPr, state.fileCoverage);
  }
  let cancelled = false;
  let failures = 0;
  while (state?.state !== "complete" && state?.state !== "unresolved" && state?.state !== "blocked" && state?.state !== "empty") {
    if (isInterrupted() || Date.now() >= ctx.deadline) {
      state = await request("cancel");
      cancelled = true;
      break;
    }
    if (!state && ++failures >= 3) break;
    if (state) failures = 0;
    await ctx.deps.sleep(250);
    state = await request("status");
    if (state?.state === "ineligible") break;
  }
  // An ineligible status after an admitted start can mean the live session
  // disappeared. Only a read of its saved receipt can settle that attempt.
  if (!state || state.state === "ineligible") {
    try {
      if (await client.supportsCapability?.("source-review-recovery-v1")) {
        const saved = envelope.parse(await client.request("GET",
          `/api/console/saved/${encodeURIComponent(id)}/source-review/status`, undefined, AbortSignal.timeout(2000))).sourceReview;
        if (saved.sessionId === id && saved.state === "complete") state = saved;
      }
    } catch { /* An unavailable receipt never authorizes a replacement request. */ }
  }
  const operatorInterrupted = isInterrupted();
  const matchesExactPaths = !selection || (state?.head === selection.head && state.files === selection.paths.length
    && (state.base === undefined ? !(selection.committedDiff || selection.partialPr || selection.deletedPaths) : state.base === selection.base)
    && (state.pathsDigest === undefined ? !(selection.committedDiff || selection.partialPr || selection.deletedPaths) : state.pathsDigest === sourceReviewPathsDigest(selection.paths)));
  const expectedRevision = remoteWorkspace?.expectedRevision;
  const matchesSelection = matchesExactPaths && (!expectedRevision
    || (state?.head === expectedRevision.head && state.base === expectedRevision.base));
  const reportId = matchesSelection && state?.state === "complete" ? state.reportId : undefined;
  const report = reportId ? await ctx.deps.loadReport(client, reportId, AbortSignal.timeout(5_000)).catch(error => {
    if (error instanceof ConsoleRequestError && error.status < 500 && error.status !== 408 && error.status !== 429) return undefined;
    return ctx.deps.loadReport(client, reportId, AbortSignal.timeout(2000)).catch(() => undefined);
  }) : undefined;
  const timedOut = Boolean(state?.timedOut || report?.scanStatus === "timed_out" || (cancelled && !operatorInterrupted));
  const interrupted = operatorInterrupted || (state?.cancelled === true && !timedOut);
  const budgetExhausted = state?.budgetExhausted === true || report?.scanStatus === "budget_exhausted";
  const receipt = report?.sourceReview;
  const measured = state?.state === "blocked" ? { inputTokens: 0, outputTokens: 0, costUsd: 0 }
    : matchesSelection && state?.state === "complete" ? state.usage : undefined;
  const costUsd = measured?.costUsd;
  const verifiedReport = state?.state === "complete" && Boolean(report && receipt?.runner === "pi"
    && state.head !== undefined && state.head === receipt.head && state.files === receipt.files
    && (!remoteWorkspace?.repositoryContext || receipt.repositoryContext === remoteWorkspace.repositoryContext)
    && (!repositoryContext || receipt.repositoryContext === repositoryContext)
    && (!context?.length || context.every((file, index) => receipt.contextFiles?.[index] === file.name))
    && (!policies?.length || receipt.reviewed === 0 || (receipt.policyVerdicts?.length === policies.length
      && policies.every((policy, index) => receipt.policyVerdicts?.[index]?.id === policy.id)))
    && (!remoteWorkspace?.paths || (state.files === remoteWorkspace.paths.length && receipt.base === undefined))
    && (!remoteScanners || JSON.stringify(receipt.prepass?.tools) === JSON.stringify(remoteScanners))
    && (!scannerLeads || (receipt.prepass?.leads === scannerLeads.leads.length
      && JSON.stringify(receipt.prepass.tools) === JSON.stringify(scannerLeads.tools)))
    && (!(remoteWorkspace?.prepass || remoteBatchPrepass || pinnedPrepass) || receipt.prepass !== undefined)
    && (!remoteWorkspace?.diff || (state.base !== undefined && receipt.base === state.base))
    && (!remoteWorkspace?.expectedRevision || (receipt.head === remoteWorkspace.expectedRevision.head
      && receipt.base === remoteWorkspace.expectedRevision.base))
    && (!selection || (matchesSelection && receipt.base === selection.base && receipt.partialPr === selection.partialPr))
    && Number.isSafeInteger(receipt.reviewed) && receipt.reviewed >= 0 && receipt.reviewed <= receipt.files
    && (report.scanStatus !== "complete" || receipt.reviewed === receipt.files)
    && (state.opened === undefined || state.opened === receipt.reviewed)
    && costUsd !== undefined && costUsd <= budget);
  const partial = report?.scanStatus === "partial";
  const requiresCompleteCoverage = remoteBatch || attachedBatchMember || policies?.length
    || centralPolicyDigest || enginePolicyDigest || attachedPolicyEnvelope;
  const validPartial = partial && receipt && receipt.reviewed < receipt.files && !requiresCompleteCoverage;
  const failed = !verifiedReport || report?.scanStatus === "failed" || (partial && !validPartial);
  const error = state?.state === "blocked" && state.error ? state.error
    : state?.state === "unresolved" && state.authenticationRejected
      ? "The selected provider rejected authentication. The request has no settled usage receipt."
      : state?.state === "unresolved"
        ? `The attached source review in session ${id} has no settled usage receipt. Its reservation remains held. No replacement request was sent.`
        : failed && verifiedReport && state?.error
          ? `The attached source review did not finish: ${scrubFailureText(state.error)} No replacement request was sent.`
          : failed ? `The attached source review in session ${id} did not return a complete verified report. No replacement request was sent.` : undefined;
  const trustedCost = costUsd !== undefined && costUsd <= budget ? costUsd : undefined;
  const retryFailure = verifiedReport && failed && receipt?.reviewed === 0 && !interrupted && !timedOut && !budgetExhausted
    && selection && state?.pathsDigest === sourceReviewPathsDigest(selection.paths)
    && trustedCost !== undefined && trustedCost > 0 && (measured?.inputTokens ?? 0) > 0 && measured?.outputTokens !== undefined
    ? state.failure : undefined;
  return {
    ...(retryFailure ? { failure: { ...retryFailure, message: scrubFailureText(retryFailure.message) } } : {}),
    threadId: verifiedReport ? state!.reportId! : id,
    stored: verifiedReport ? report! : emptyStoredReport(startedAt),
    done: { session: {}, failed, claimBlocked: false,
      usage: { inputTokens: measured?.inputTokens, outputTokens: measured?.outputTokens, costUsd: trustedCost }, ...(error ? { error } : {}) },
    budgetExhausted, timedOut, batchTimedOut: false, interrupted,
    ...(trustedCost !== undefined ? { costUsd: trustedCost } : {}),
    toolCalls: "", files: { expected: [], unopened: [], rounds: 0 }, children: [],
  };
}
