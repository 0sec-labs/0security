import { applyEngineSourcePolicy, attachedSourceBatchKey } from "./console-source-central-policy.js";
import { isCanonicalResponsesRoute, isQualifiedAzureChatRoute, isQualifiedAzureEntraChatRoute, isQualifiedOpenAiChatRoute } from "./canonical-responses-route.js";
import { boundedKnownSchema, knownIn } from "../scan-known.js";
import { MAX_COVERAGE_ROUNDS } from "../scan-batches.js";
import { attachedBatchId, attachedPolicyEnvelopeSchema, engineReportPolicy, engineRulesDigest } from "../remote-batch-plan.js";
import { checkRulesScanners, rulePackDigests } from "../scan-rules.js";
import { DEFAULT_SCANNERS, SCANNERS } from "@0/engine/shared";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { buildInventory, runtimeFromPrivateWorkerBinding } from "@0/engine";
import { homeStateDir } from "@0/engine/shared";
import { engineCentralPolicyRequested } from "../central-policy/config.js";
import { DEFAULT_BATCH_SIZE, shouldBatch } from "../scan-batched.js";
import { boundedPolicySchema } from "../scan-bounded-policy.js";
import { boundedContextSchema, boundedSteeringContext } from "../scan-bounded-context.js";
import { loadTierMap } from "../scan-tiers.js";
import { loadSettings } from "../state/settings.js";
import { z } from "zod";
import { runBoundedPiText } from "../commands/bounded-pi-text.js";
import { runPiSourceScan } from "../commands/scan-pi-source.js";
import { consoleExecutionProfile } from "../console-execution.js";
import { MAX_PINNED_SOURCE_FILES, pinScanSource, resolvePinnedSourceDiff, type PinnedScanSource } from "../scan-pinned-source.js";
import { readPinnedRepoContext, type RepositoryContextMode } from "../scan-pinned-context.js";
import { runPinnedPrepass } from "../scan-pinned-prepass.js";
import { includeDeletedPrFiles, pinPrDiff, type PinnedPrDiff } from "../scan-pinned-pr-diff.js";
import { reviewScopeFiles } from "../scan-review.js";
import { ConsoleGatewayError, type ConsoleGatewayOptions, type ManagedSession } from "./console-gateway-types.js";

const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const pathList = z.array(z.string().min(1).max(256)).min(1).max(MAX_PINNED_SOURCE_FILES)
  .refine(paths => new Set(paths).size === paths.length, "Duplicate review paths");
const requestSchema = z.object({
  version: z.literal(1),
  head: revision.optional(),
  base: revision.optional(),
  committedDiff: z.literal(true).optional(),
  partialPr: z.literal(true).optional(),
  deletedPaths: pathList.optional(),
  remoteWorkspace: z.literal(true).optional(),
  remoteMultipassId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  remoteMultipassBudgetUsd: z.number().finite().positive().optional(),
  remoteExpectedRevision: z.object({ head: revision, base: revision.optional() }).strict().optional(),
  remoteBatch: z.literal(true).optional(),
  attachedBatchMember: z.literal(true).optional(),
  attachedBatchId: attachedBatchId.optional(),
  remoteBatchPr: z.literal(true).optional(),
  remotePrepass: z.literal(true).optional(),
  engineRules: z.union([z.literal(true), engineRulesDigest]).optional(),
  remoteScanners: z.array(z.string().refine(id => SCANNERS.some(scanner => scanner.id === id))).min(1).max(SCANNERS.length)
    .refine(ids => new Set(ids).size === ids.length).optional(),
  scannerLeads: z.object({
    tools: z.array(z.string().refine(id => SCANNERS.some(scanner => scanner.id === id))).min(1).max(SCANNERS.length),
    leads: z.array(z.object({ path: z.string().max(256), line: z.number().int().positive(),
      rule: z.string().min(1).max(120), custom: z.literal(true).optional() }).strict()).max(60),
  }).strict().optional(),
  retryOnce: z.literal(true).optional(),
  hotspotFollowUp: z.literal(true).optional(),
  coverageFollowups: z.number().int().min(1).max(MAX_COVERAGE_ROUNDS).optional(),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
  centralPolicyDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  enginePolicyDigest: engineRulesDigest.optional(),
  engineReportPolicy: engineReportPolicy.optional(),
  attachedPolicyEnvelope: attachedPolicyEnvelopeSchema.optional(),
  inferenceCapUsd: z.number().finite().positive().max(1000).optional(),
  context: boundedContextSchema.optional(),
  known: boundedKnownSchema.optional(),
  repositoryContext: z.enum(["threat-model", "with-overview"]).optional(),
  policies: boundedPolicySchema.optional(),
  remoteDiff: z.object({
    ref: z.string().min(1).max(256).regex(/^[A-Za-z0-9_@.][A-Za-z0-9_@.\/^~{}+\-]*$/),
    pr: z.boolean(),
    includeDeletions: z.literal(true).optional(),
    allowPartial: z.literal(true).optional(),
  }).strict().optional(),
  remoteFiles: pathList.refine(paths => paths.every(path => !/[\\\x00-\x1f\x7f]/.test(path)
    && path.split("/").every(segment => segment && segment !== "." && segment !== "..") && !/^[A-Za-z]:/.test(path)), "Expected relative source paths").optional(),
  paths: pathList.optional(),
}).strict().refine(input => (input.head === undefined) === (input.paths === undefined), "Exact paths require a pinned head").refine(input => !input.base || input.head, "A base requires a pinned head")
  .refine(input => !input.committedDiff || (input.base && !input.remoteBatch), "A committed diff needs an exact standalone selection")
  .refine(input => !input.deletedPaths || (input.base && !input.committedDiff && !input.remoteWorkspace
    && (!input.remoteBatch || input.remoteBatchPr) && input.deletedPaths.every(path => input.paths?.includes(path))), "Base-side paths require a pinned PR selection")
  .refine(input => !input.partialPr || (input.base && !input.committedDiff && !input.remoteBatch && !input.remoteWorkspace), "A partial PR needs an explicit standalone PR selection")
  .refine(input => !input.remoteMultipassId || input.remoteMultipassBudgetUsd, "A shared review ID requires a multipass budget")
  .refine(input => !input.remoteMultipassBudgetUsd || input.remoteWorkspace || input.head, "Multipass requires a pinned source selection")
  .refine(input => !input.remoteExpectedRevision || (input.remoteWorkspace && Boolean(input.remoteDiff) === Boolean(input.remoteExpectedRevision.base)), "Expected revisions require an engine-owned selection")
  .refine(input => !(input.remoteWorkspace && input.head), "Remote workspace selection is engine-owned")
  .refine(input => !input.engineReportPolicy || (input.remoteBatch && input.enginePolicyDigest), "Engine report policy requires a bound remote batch")
  .refine(input => !input.remoteBatch || (input.head && !input.remoteWorkspace), "Remote batch requires an exact source selection")
  .refine(input => !input.attachedBatchMember || (input.head && !input.remoteWorkspace), "Attached batch member requires an exact source selection")
  .refine(input => !input.attachedBatchId || input.remoteBatch || input.attachedBatchMember, "A batch ID requires a pinned batch member")
  .refine(input => !input.retryOnce || !(input.remoteBatch || input.attachedBatchMember), "A batch retry is managed by the caller")
  .refine(input => !input.remoteBatchPr || (input.remoteBatch && input.base), "A batched PR needs pinned commits")
  .refine(input => !(input.remoteDiff || input.remoteFiles) || input.remoteWorkspace, "Remote selection requires an engine-owned workspace")
  .refine(input => !input.repositoryContext || input.remoteWorkspace || input.remoteBatch, "Repository context requires a remote workspace or batch")
  .refine(input => !input.engineRules || (input.remoteScanners && (input.remoteWorkspace ? input.engineRules === true : input.remoteBatch && typeof input.engineRules === "string")), "Engine rule packs require an engine-owned prepass")
  .refine(input => !input.remoteScanners || (input.remotePrepass && (input.remoteWorkspace || input.remoteBatch)), "Explicit scanners require an engine-owned prepass")
  .refine(input => !input.scannerLeads || (input.head && !input.remotePrepass), "Scanner leads require an exact source selection")
  .refine(input => input.inferenceCapUsd === undefined || input.head, "A request cap needs a pinned source selection")
  .refine(input => !input.remoteDiff?.allowPartial || input.remoteDiff.pr, "Partial coverage requires a PR review")
  .refine(input => !input.remoteDiff?.includeDeletions || input.remoteDiff.pr, "Base-side files require a PR review")
  .refine(input => !(input.remoteDiff && input.remoteFiles), "Choose a diff or explicit paths")
  .refine(input => !input.hotspotFollowUp || input.coverageFollowups, "Hotspot follow-up requires source review coverage rounds")
  .refine(input => !input.known || !input.policies, "Prior findings are supported on source reviews, not policy checks")
  .refine(input => !input.policies || !((input.base && !input.remoteBatch && !input.committedDiff) || input.remoteBatchPr || input.remoteDiff?.pr), "Policy check and PR review are distinct methods");

export function validateSourceReviewInput(input: unknown): z.infer<typeof requestSchema> {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw new ConsoleGatewayError("Invalid bounded source review request.", 400);
  return parsed.data;
}

export function attachedSelectionKey(request: ReturnType<typeof validateSourceReviewInput>): string | undefined {
  if (request.remoteExpectedRevision || request.remoteMultipassBudgetUsd) {
    const selection = attachedSelectionKey({ ...request, remoteExpectedRevision: undefined, remoteMultipassBudgetUsd: undefined, remoteMultipassId: undefined });
    return createHash("sha256").update(JSON.stringify([selection, request.remoteExpectedRevision, request.remoteMultipassBudgetUsd, request.remoteMultipassId])).digest("hex");
  }
  if (request.retryOnce || request.coverageFollowups || request.hotspotFollowUp || request.context || request.known || request.policies || request.repositoryContext || request.inferenceCapUsd !== undefined || request.scannerLeads || request.remoteScanners || request.engineRules) {
    const key = attachedSelectionKey({ ...request, retryOnce: undefined, coverageFollowups: undefined, hotspotFollowUp: undefined, context: undefined, known: undefined, policies: undefined, repositoryContext: undefined, inferenceCapUsd: undefined, scannerLeads: undefined, remoteScanners: undefined, engineRules: undefined });
    const selection = { key, retryOnce: request.retryOnce, coverageFollowups: request.coverageFollowups, hotspotFollowUp: request.hotspotFollowUp, head: request.head, base: request.base, paths: request.paths, context: request.context, known: request.known, policies: request.policies, repositoryContext: request.repositoryContext, inferenceCapUsd: request.inferenceCapUsd, scannerLeads: request.scannerLeads, remoteScanners: request.remoteScanners, engineRules: request.engineRules };
    return createHash("sha256").update(JSON.stringify(selection)).digest("hex");
  }
  if (request.enginePolicyDigest) {
    const selection = attachedSelectionKey({ ...request, enginePolicyDigest: undefined });
    return createHash("sha256").update(JSON.stringify([request.enginePolicyDigest, selection])).digest("hex");
  }
  if (request.centralPolicyDigest) {
    const selection = attachedSelectionKey({ ...request, centralPolicyDigest: undefined });
    return createHash("sha256").update(JSON.stringify([request.centralPolicyDigest, selection])).digest("hex");
  }
  if (request.attachedBatchId) {
    const selection = attachedSelectionKey({ ...request, attachedBatchId: undefined });
    return createHash("sha256").update(JSON.stringify([request.attachedBatchId, selection])).digest("hex");
  }
  if (request.deletedPaths) {
    const selection = attachedSelectionKey({ ...request, deletedPaths: undefined });
    return createHash("sha256").update(JSON.stringify([selection, request.head, request.base, [...request.paths!].sort(), [...request.deletedPaths].sort()])).digest("hex");
  }
  if (request.attachedBatchMember) return createHash("sha256").update(JSON.stringify({ attachedBatchMember: true, head: request.head, base: request.base, paths: [...request.paths!].sort() })).digest("hex");
  if (request.committedDiff) return "committed-diff-v1";
  if (request.partialPr) return "partial-pr-v1";
  if (request.remoteBatch) return createHash("sha256").update(JSON.stringify({ head: request.head, ...(request.base ? { base: request.base, pr: Boolean(request.remoteBatchPr) } : {}), paths: [...request.paths!].sort(), ...(request.remotePrepass ? { prepass: true } : {}) })).digest("hex");
  if (request.remoteFiles) {
    return createHash("sha256").update(JSON.stringify({ files: [...request.remoteFiles].sort(), prepass: Boolean(request.remotePrepass) })).digest("hex");
  }
  if (!request.remoteDiff && !request.remotePrepass) return;
  const selection = [request.remoteDiff?.ref, request.remoteDiff?.pr];
  if (request.remotePrepass) selection.push(true);
  if (request.remoteDiff?.includeDeletions) selection.push("base-side-deletions");
  if (request.remoteDiff?.allowPartial) selection.push("allow-partial");
  return createHash("sha256").update(JSON.stringify(selection)).digest("hex");
}

export interface SourceReviewPreflight {
  version: 1;
  head: string;
  base?: string;
  files: number;
  model: string;
  maximumCostUsd: number;
}

export class EmptyRemoteSourceDiff extends ConsoleGatewayError {
  constructor(readonly head: string, readonly base: string, readonly omittedPaths: readonly string[] = []) {
    super("The remote diff has no reviewable committed source files.", 409);
  }
}

const notReady = () => new ConsoleGatewayError("This console session is not ready for a bounded source review.", 409);

interface ReviewAdmission extends Pick<ConsoleGatewayOptions, "remoteProviderRelays"> {
  homeDir?: string;
  signal?: AbortSignal;
  sourceReviewCostCapUsd?: number;
  sourceReviewTimeoutMs?: number;
  dbPath?: string;
  sourceReviewWorkspace?: string;
  sourceReviewScanners?: readonly string[];
  sourceReviewRules?: readonly string[];
}

function assertReviewWorkspace(workspace: string, root: string | undefined): void {
  if (root === undefined) return;
  try {
    const path = relative(realpathSync.native(root), realpathSync.native(workspace));
    if (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) return;
  } catch { /* Refuse a workspace whose authorization cannot be checked. */ }
  throw new ConsoleGatewayError("The scan workspace is outside the engine's configured review workspace.", 403);
}

export function assertRemoteReviewPolicy(workspacePath: string, options: ReviewAdmission): void {
  if (!options.sourceReviewWorkspace) throw new ConsoleGatewayError("Remote-only review requires an engine configured with --engine-workspace.", 403);
  assertReviewWorkspace(workspacePath, options.sourceReviewWorkspace);
  const settings = loadSettings(options.homeDir, workspacePath);
  if (loadTierMap(undefined, homeStateDir(options.homeDir)) || settings.findingsContext || settings.executedPocImage) {
    throw new ConsoleGatewayError("Remote-only bounded review is unavailable with the engine's configured scan policy or context.", 403);
  }
}

export function configuredEngineRulesDigest(rules: readonly string[] | undefined): string {
  const packs = rules?.length ? rulePackDigests(rules) : undefined;
  if (!packs?.length) throw new ConsoleGatewayError("This engine has no readable custom rule pack configured.", 403);
  return createHash("sha256").update(JSON.stringify(packs)).digest("hex");
}

type SourceReviewBinding = ReturnType<NonNullable<ManagedSession["runtime"]>["exportPrivateWorkerBinding"]>;

function isQualifiedSourceReviewRoute(binding: SourceReviewBinding): boolean {
  return isCanonicalResponsesRoute(binding.provider, binding) || isQualifiedAzureChatRoute(binding)
    || isQualifiedAzureEntraChatRoute(binding) || isQualifiedOpenAiChatRoute(binding)
    || (binding.provider === "anthropic" && binding.wireApi === "anthropic_messages"
      && binding.baseUrl.replace(/\/$/, "") === "https://api.anthropic.com");
}

/** Clone the captured connection with request limits and automatic retries disabled. */
export function boundedConsoleSourceRuntime(runtime: NonNullable<ManagedSession["runtime"]>, model?: string, outputCap = 4096) {
  const identity = runtime.connectionIdentity();
  const reasoningEffort = runtime.reasoningConfiguration()?.effort;
  const cap = Math.min(runtime.outputTokenLimit ?? 0, outputCap);
  if (!Number.isSafeInteger(cap) || cap < 16) throw notReady();
  try {
    const binding = runtime.exportPrivateWorkerBinding();
    if (!isQualifiedSourceReviewRoute(binding) || binding.serverCompactionTokens !== undefined || binding.config.cyberAccessProgram !== undefined
      || binding.fallbackChain.length > 0 || binding.identity !== identity) throw notReady();
    binding.env = { ...binding.env, ZERO_MAX_COMPLETION_TOKENS: String(cap), ZERO_LLM_FALLBACK: "",
      ZERO_LLM_MAX_RETRIES: "0", ZERO_LLM_429_MAX_RETRIES: "0", ZERO_LLM_STREAM_MAX_ATTEMPTS: "1",
      ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1" };
    const switchModel = model !== undefined && model !== binding.model;
    if (switchModel) {
      binding.model = model;
      binding.config = { ...binding.config, model, agentModels: {} };
      delete binding.reasoningEffort;
    }
    const runtimeForReview = runtimeFromPrivateWorkerBinding(binding);
    const effectiveCap = runtimeForReview.outputTokenLimit ?? 0;
    if (!Number.isSafeInteger(effectiveCap) || effectiveCap < 16 || effectiveCap > cap) throw notReady();
    if (switchModel ? runtimeForReview.resolvedModel() !== model || !isQualifiedSourceReviewRoute(runtimeForReview.exportPrivateWorkerBinding())
      : runtimeForReview.reasoningConfiguration()?.effort !== reasoningEffort) throw notReady();
    return runtimeForReview;
  } catch { throw notReady(); }
}

export function boundedAttachedSourceRuntime(
  managed: ManagedSession, runtime: NonNullable<ManagedSession["runtime"]>,
  options: Pick<ConsoleGatewayOptions, "remoteProviderRelays">, outputCap = 4096, model?: string,
) {
  if (!managed.modelRelayId) return boundedConsoleSourceRuntime(runtime, model, outputCap);
  try {
    const bounded = options.remoteProviderRelays?.boundedRuntime(managed.modelRelayId, managed.id, runtime, outputCap, model);
    if (bounded) return bounded;
  } catch { throw notReady(); }
  throw notReady();
}

export async function prepareConsoleSourceReview(
  managed: ManagedSession,
  input: unknown,
  options: ReviewAdmission = {},
): Promise<{
  receipt: SourceReviewPreflight;
  retainPartialCoverage: boolean;
  source: PinnedScanSource;
  prDiff?: PinnedPrDiff;
  prepass?: Awaited<ReturnType<typeof runPinnedPrepass>>;
  context?: z.infer<typeof boundedContextSchema>;
  known?: z.infer<typeof boundedKnownSchema>;
  repositoryContext?: RepositoryContextMode;
  policies?: z.infer<typeof boundedPolicySchema>;
  run: typeof runBoundedPiText;
  ready(): boolean;
  workspacePath: string;
  budget: number;
  timeoutMs: number;
  requestDeadline?: number;
  provider: string;
  retryOnce?: true;
  coverageFollowups?: number;
  hotspotFollowUp?: true;
  selectionKey?: string;
  batchBudget?: { key: string; capUsd: number; multipassBinding?: string; multipassPolicyTimeoutMs?: number };
  partialPr?: true;
}> {
  const request = validateSourceReviewInput(input);
  const requestDeadline = request.timeoutMs === undefined ? undefined : Date.now() + request.timeoutMs;
  const remainingRequestTime = () => requestDeadline === undefined ? Infinity : requestDeadline - Date.now();
  const assertRequestTime = () => {
    if (remainingRequestTime() <= 0) throw new ConsoleGatewayError("The bounded source review deadline expired before reservation.", 403);
  };
  const requestSignal = request.timeoutMs === undefined ? options.signal
    : AbortSignal.any([AbortSignal.timeout(request.timeoutMs), ...(options.signal ? [options.signal] : [])]);
  const { head, base, remoteWorkspace, remoteDiff, remoteFiles, paths: requestedPaths } = request;
  const { workspacePath, runtime, session, costCeilingUsd, executionEpoch } = managed;
  const identity = runtime?.connectionIdentity();
  const relayId = managed.modelRelayId;
  const reasoningEffort = runtime?.reasoningConfiguration()?.effort;
  const ready = () => managed.status === "ready" && managed.execution.backend === "local" && managed.execution.status === "ready"
    && managed.execution.workspacePath === workspacePath && consoleExecutionProfile(options.homeDir) === "local"
    && !managed.turn && !managed.initialization && !managed.configuration && !managed.pendingConfiguration
    && !managed.pending.size && !managed.queued.length && !managed.forceStopBlocked && !managed.workflowDraining && !managed.workspaceError
    && managed.modelRelayId === relayId && (!managed.requiresModelRelay || Boolean(relayId)) && !managed.workflowId && !managed.skillId && !managed.verifier
    && !managed.analysisOnly && !managed.focusedFinding && ["audit", "review", "report"].includes(managed.role)
    && !managed.initialMessages.length && session?.messages.length === 0 && managed.session === session
    && !managed.lastOutcome && managed.usage.inputTokens === 0 && managed.usage.outputTokens === 0
    && managed.executionEpoch === executionEpoch && managed.workspacePath === workspacePath && managed.costCeilingUsd === costCeilingUsd
    && managed.runtime === runtime && managed.runtime?.connectionIdentity() === identity
    && managed.runtime?.reasoningConfiguration()?.effort === reasoningEffort;
  if (workspacePath) assertReviewWorkspace(workspacePath, options.sourceReviewWorkspace);
  const costCap = options.sourceReviewCostCapUsd;
  if (costCap !== undefined && costCeilingUsd !== undefined && Math.max(costCeilingUsd, request.remoteMultipassBudgetUsd ?? 0) > costCap) {
    throw new ConsoleGatewayError(`The requested scan budget is above this engine's $${costCap} review limit.`, 403);
  }
  if (!workspacePath || !runtime || !identity || !costCeilingUsd || !ready() || options.signal?.aborted) throw notReady();

  const requestedBudget = Math.min(costCeilingUsd, request.inferenceCapUsd ?? costCeilingUsd);
  if (request.remoteMultipassBudgetUsd && !request.remoteMultipassId && (request.centralPolicyDigest || engineCentralPolicyRequested(process.env))) {
    throw new ConsoleGatewayError("Remote multipass review requires a shared signed-policy budget.", 403);
  }
  if ((request.remoteBatch || request.attachedBatchMember) && engineCentralPolicyRequested(process.env) && !request.attachedBatchId) {
    throw new ConsoleGatewayError("The engine's central policy requires a standalone review budget.", 403);
  }
  if (remoteWorkspace || request.remoteBatch) assertRemoteReviewPolicy(workspacePath, options);
  if (remoteWorkspace) {
    if (!remoteDiff && !remoteFiles && shouldBatch(buildInventory(workspacePath), DEFAULT_BATCH_SIZE)) {
      throw new ConsoleGatewayError("This remote-only workspace requires batched review.", 403);
    }
  }

  if (request.remoteScanners?.some(id => !(options.sourceReviewScanners ?? DEFAULT_SCANNERS).includes(id))) {
    throw new ConsoleGatewayError("The engine operator did not allow a requested static scanner.", 403);
  }
  const diff = remoteDiff ? await resolvePinnedSourceDiff(workspacePath, remoteDiff.ref, { allowUnrelatedChanges: true }) : undefined;
  if (remoteDiff && !diff) throw new ConsoleGatewayError("The engine could not resolve a committed diff with unchanged selected files.", 403);
  const expected = request.remoteExpectedRevision;
  if (expected && diff && (diff.head !== expected.head || diff.base !== expected.base)) {
    throw new ConsoleGatewayError("The engine checkout does not match the expected remote source revision.", 403);
  }
  if (!ready() || options.signal?.aborted) throw notReady();
  const remoteScope = diff?.paths ?? remoteFiles;
  if (remoteScope?.length && shouldBatch(buildInventory(workspacePath, { only: new Set(remoteScope) }), DEFAULT_BATCH_SIZE)) {
    throw new ConsoleGatewayError("This remote-only selection requires batched review.", 403);
  }
  try { if (realpathSync.native(workspacePath) !== workspacePath) throw notReady(); }
  catch { throw notReady(); }
  const deletedPaths = request.deletedPaths;
  const deleted = new Set(deletedPaths);
  const selectedPaths = remoteFiles ?? requestedPaths?.filter(path => !deleted.has(path));
  const inventory = diff && !diff.paths.length ? [] : reviewScopeFiles(workspacePath, diff?.paths ?? selectedPaths);
  const paths = selectedPaths ?? inventory;
  if (paths.some(path => !inventory.includes(path))) {
    throw new ConsoleGatewayError("The engine could not review every path in the supplied file list.", 403);
  }
  const explicitDiff = base ? await resolvePinnedSourceDiff(workspacePath, base, { allowUnrelatedChanges: true }) : undefined;
  if (base && (!explicitDiff || explicitDiff.base !== base || explicitDiff.head !== head)) {
    throw new ConsoleGatewayError("The engine checkout does not match the requested pinned diff.", 403);
  }
  if (selectedPaths && explicitDiff && selectedPaths.some(path => !explicitDiff.paths.includes(path))) {
    throw new ConsoleGatewayError("The requested pinned diff does not cover the supplied file list.", 403);
  }
  const emptyHead = diff && (!diff.paths.length || (remoteDiff?.allowPartial && !paths.length));
  const headSource = emptyHead && (remoteDiff?.includeDeletions || remoteDiff?.allowPartial)
    ? { head: diff.head, base: diff.base, files: [] }
    : deletedPaths && !paths.length && head && base ? { head, base, files: [] }
    : await pinScanSource(workspacePath, paths, diff?.base ?? base, {
      changedPaths: diff?.paths ?? explicitDiff?.paths, allowUnrelatedChanges: Boolean(diff || explicitDiff),
    });
  let source = headSource && diff && remoteDiff?.includeDeletions
    ? await includeDeletedPrFiles(workspacePath, diff.base, headSource, true, { allowPartial: remoteDiff.allowPartial })
    : headSource && deletedPaths && base ? await includeDeletedPrFiles(workspacePath, base, headSource, true, { selection: deletedPaths }) : headSource;
  if (deletedPaths && source?.files.length !== requestedPaths?.length) throw notReady();
  if (emptyHead && !source?.files.length) {
    const full = remoteDiff?.pr ? await resolvePinnedSourceDiff(workspacePath, diff.base, { allChanges: true, allowUnrelatedChanges: true }) : undefined;
    if (remoteDiff?.pr && (!full || full.head !== diff.head || full.base !== diff.base || !ready() || options.signal?.aborted)) throw notReady();
    throw new EmptyRemoteSourceDiff(diff.head, diff.base, full?.paths);
  }
  if (expected && (source?.head !== expected.head || source.base !== expected.base)) {
    throw new ConsoleGatewayError("The engine checkout does not match the expected remote source revision.", 403);
  }
  const expectedHead = diff?.head ?? head;
  if (source && expectedHead !== undefined && source.head !== expectedHead) {
    throw new ConsoleGatewayError("The engine checkout does not match the requested pinned revision.", 403);
  }
  if (!source || !ready() || options.signal?.aborted) throw notReady();

  const requiresPatch = Boolean((base && !request.remoteBatch && !request.committedDiff) || request.remoteBatchPr || remoteDiff?.pr);
  const prDiff = requiresPatch ? await pinPrDiff(workspacePath, source, {
    allowSubset: request.remoteBatchPr || request.partialPr || remoteDiff?.allowPartial,
    omitUncitable: remoteDiff?.allowPartial,
  }) : undefined;
  if (requiresPatch && (!prDiff || (base && source.base !== base))) throw notReady();
  if (remoteDiff?.allowPartial && prDiff && prDiff.files.length !== source.files.length) {
    const full = await resolvePinnedSourceDiff(workspacePath, prDiff.base, { allChanges: true, allowUnrelatedChanges: true });
    if (!full || full.head !== prDiff.head || full.base !== prDiff.base || !ready() || options.signal?.aborted) throw notReady();
    if (!prDiff.files.length) throw new EmptyRemoteSourceDiff(prDiff.head, prDiff.base, full.paths);
    const citable = new Set(prDiff.files.map(file => file.path));
    source = { ...source, files: source.files.filter(file => citable.has(file.path)) };
  }

  const lines = new Map(source.files.map(file => [file.path, file.content.split("\n").length]));
  const known = request.known ? knownIn(request.known, new Set(lines.keys())) : undefined;
  if (request.scannerLeads?.leads.some(lead => lead.line > (lines.get(lead.path) ?? 0))) {
    throw new ConsoleGatewayError("A supplied scanner lead falls outside the pinned review source.", 403);
  }
  const runtimeForReview = boundedAttachedSourceRuntime(managed, runtime, options);
  const { budget, timeoutMs, scanCapUsd, scanTimeoutMs } = await applyEngineSourcePolicy({ workspacePath, runtime: runtimeForReview, options,
    skill: prDiff ? "pr-diff-review" : request.policies?.length ? "policy-check" : "scan",
    expectedPolicyDigest: request.centralPolicyDigest, enginePolicyDigest: request.enginePolicyDigest, engineReportPolicy: request.engineReportPolicy, enforceBatchReporting: request.remoteBatch, attachedPolicyEnvelope: request.attachedPolicyEnvelope, budget: requestedBudget, timeoutMs: Math.min(options.sourceReviewTimeoutMs ?? 120_000, request.timeoutMs ?? 120_000),
  });
  const batchBudget = request.attachedBatchId ? {
    key: attachedSourceBatchKey(workspacePath, source.head, source.base, request.attachedBatchId),
    capUsd: scanCapUsd ?? Infinity,
  } : request.remoteMultipassId ? {
    key: createHash("sha256").update(JSON.stringify(["remote-multipass", workspacePath, request.remoteMultipassId])).digest("hex"),
    capUsd: Math.min(request.remoteMultipassBudgetUsd!, scanCapUsd ?? Infinity),
    multipassPolicyTimeoutMs: scanTimeoutMs,
    multipassBinding: createHash("sha256").update(JSON.stringify([
      source.head, source.base, source.files.map(file => file.path).sort(), request.remoteMultipassBudgetUsd, request.centralPolicyDigest,
    ])).digest("hex"),
  } : undefined;
  assertRequestTime();
  if (!ready() || options.signal?.aborted) throw notReady();
  let repositoryFiles: Awaited<ReturnType<typeof readPinnedRepoContext>> = [];
  if (request.repositoryContext) {
    try { repositoryFiles = await readPinnedRepoContext(workspacePath, source.head, request.repositoryContext); }
    catch { throw new ConsoleGatewayError("The engine could not read committed repository context.", 403); }
  }
  const context = boundedSteeringContext([...(request.context ?? []), ...repositoryFiles]);
  const rules = request.engineRules ? [...(options.sourceReviewRules ?? [])] : [];
  const rulesDigest = request.engineRules ? configuredEngineRulesDigest(rules) : undefined;
  if (rulesDigest) {
    if (typeof request.engineRules === "string" && request.engineRules !== rulesDigest) {
      throw new ConsoleGatewayError("The engine custom rules changed since this batch was planned.", 403);
    }
    try { checkRulesScanners(request.remoteScanners, "auto"); }
    catch { throw new ConsoleGatewayError("Select Semgrep or OpenGrep to use the engine's custom rule pack.", 403); }
  }
  const prepass = request.remotePrepass
    ? await runPinnedPrepass(source, requestSignal, request.remoteScanners, rules).catch(error => {
      assertRequestTime();
      if (!rulesDigest || options.signal?.aborted) throw error;
      throw new ConsoleGatewayError("The engine could not run its configured custom rule pack.", 403);
    })
    : request.scannerLeads;
  if (rulesDigest && configuredEngineRulesDigest(rules) !== rulesDigest) {
    throw new ConsoleGatewayError("The engine custom rules changed during the prepass.", 403);
  }
  if (request.remoteScanners && JSON.stringify(prepass?.tools) !== JSON.stringify(request.remoteScanners)) {
    throw new ConsoleGatewayError("The selected engine could not run every requested static scanner.", 403);
  }
  if (!ready() || options.signal?.aborted) throw notReady();

  assertRequestTime();
  let maximumCostUsd: number | undefined;
  const model = runtimeForReview.resolvedModel();
  const provider = runtimeForReview.resolvedProvider();
  if (!provider) throw notReady();
  const run: typeof runBoundedPiText = request => runBoundedPiText({ ...request, reasoning: reasoningEffort }, () => runtimeForReview);
  const preflightResult = await runPiSourceScan({ source, ...(prDiff ? { prDiff } : {}), model, provider, leads: prepass?.leads, context, known, policies: request.policies, budget, timeoutMs: Math.max(1, Math.min(timeoutMs, 10_000, remainingRequestTime())),
    signal: requestSignal, beforeDispatch(ceiling) {
      if (Number.isFinite(ceiling) && ceiling > 0 && ceiling <= budget) maximumCostUsd = ceiling;
      return false; // Preflight never authorizes a model request.
    },
  }, run);
  if (!ready() || options.signal?.aborted) throw notReady();
  assertRequestTime();
  if (maximumCostUsd === undefined) {
    if (preflightResult?.budgetExhausted) {
      throw new ConsoleGatewayError(`The pinned source review does not fit its $${budget} model budget.`, 403);
    }
    throw notReady();
  }
  try {
    if (realpathSync.native(workspacePath) !== workspacePath) throw notReady();
  } catch { throw notReady(); }
  assertReviewWorkspace(workspacePath, options.sourceReviewWorkspace);
  const retainPartialCoverage = !request.remoteBatch && !request.attachedBatchMember
    && !request.policies?.length && !request.centralPolicyDigest && !request.enginePolicyDigest
    && !request.attachedPolicyEnvelope && !engineCentralPolicyRequested(process.env);
  return { receipt: { version: 1, head: source.head, ...(source.base ? { base: source.base } : {}), files: source.files.length, model, maximumCostUsd },
    source, ...(prDiff ? { prDiff } : {}), partialPr: request.partialPr || (remoteDiff?.allowPartial && prDiff?.omittedPaths?.length ? true : undefined), prepass, context, known, repositoryContext: request.repositoryContext, policies: request.policies, run, ready, workspacePath, budget, timeoutMs, requestDeadline, provider, retryOnce: request.retryOnce, coverageFollowups: request.coverageFollowups, hotspotFollowUp: request.hotspotFollowUp, selectionKey: attachedSelectionKey(request), batchBudget, retainPartialCoverage };
}

export async function preflightConsoleSourceReview(managed: ManagedSession, input: unknown,
  options?: ReviewAdmission): Promise<SourceReviewPreflight> {
  return (await prepareConsoleSourceReview(managed, input, options)).receipt;
}
