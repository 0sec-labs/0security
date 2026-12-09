import { centralPolicyRequested } from "../central-policy/config.js";
import { realpathSync } from "node:fs";
import { buildInventory, inventorySummaryText, planBatches } from "@0/engine";
import { DEFAULT_SCANNERS, hasKnownPricing, modelProvider } from "@0/engine/shared";
import { checkRulesScanners } from "../scan-rules.js";
import { scanPinnedPrepass } from "../scan-pinned-prepass.js";
import { committedBatchFits, fitPinnedInventory, moduleShardOf, shouldBatch, splitPinnedBatches } from "../scan-batched.js";
import { cleanPinnedHead, MAX_PINNED_SOURCE_FILES, pinnedCommitFileSizes, readPinnedCommitText, resolvePinnedSourceDiff } from "../scan-pinned-source.js";
import { reviewScopeFiles } from "../scan-review.js";
import { remoteBatchPlan, remoteBatchPlanInput, remoteBatchTriageInput } from "../remote-batch-plan.js";
import { directTriageModel } from "../scan-triage-stage.js";
import { MAX_PINNED_TRIAGE_BYTES, triageUnits, type TriageLead } from "../scan-triage.js";
import { consoleExecutionProfile } from "../console-execution.js";
import { assertSelectionModelsEnabled } from "./operator-services.js";
import { assertRemoteReviewPolicy, boundedAttachedSourceRuntime, configuredEngineRulesDigest } from "./console-source-review.js";
import { ConsoleGatewayError, type ConsoleGatewayOptions, type ManagedSession } from "./console-gateway-types.js";

export async function planConsoleSourceBatches(managed: ManagedSession, input: unknown, options: ConsoleGatewayOptions) {
  const parsed = remoteBatchPlanInput.safeParse(input);
  if (!parsed.success) throw new ConsoleGatewayError("Invalid remote batch plan request.", 400);
  const { workspacePath, executionEpoch } = managed;
  const ready = () => managed.status === "ready" && managed.execution.workspacePath === workspacePath
    && managed.executionEpoch === executionEpoch && managed.execution.backend === "local"
    && managed.execution.status === "ready" && !managed.turn && !managed.configuration && !managed.pendingConfiguration;
  if (!workspacePath || !ready() || consoleExecutionProfile(options.homeDir) !== "local") {
    throw new ConsoleGatewayError("The engine workspace is not ready for a remote batch plan.", 409);
  }
  const standalonePolicy = centralPolicyRequested(process.env) && !parsed.data.sharedBatchBudget;
  if (standalonePolicy && parsed.data.mode !== "auto") {
    throw new ConsoleGatewayError("The engine's central policy requires a standalone review budget.", 403);
  }
  assertRemoteReviewPolicy(workspacePath, options);
  if (realpathSync.native(workspacePath) !== workspacePath) throw new ConsoleGatewayError("The engine workspace changed.", 409);
  const requestDiff = parsed.data.diff;
  const resolveDiff = () => requestDiff ? resolvePinnedSourceDiff(workspacePath, requestDiff.ref, {
    allChanges: requestDiff.pr, allowUnrelatedChanges: true,
  }) : undefined;
  const diff = await resolveDiff();
  if (requestDiff && !diff) throw new ConsoleGatewayError("The engine could not resolve the pinned batch diff.", 409);
  const head = diff?.head ?? await cleanPinnedHead(workspacePath);
  if (!head) throw new ConsoleGatewayError("A remote batch plan requires a clean Git checkout.", 409);
  if (diff && !diff.paths.length) return { mode: "single" as const };
  const files = diff?.paths ?? parsed.data.files;
  const reviewable = new Set(reviewScopeFiles(workspacePath, files));
  if (files?.some(file => !reviewable.has(file))) throw new ConsoleGatewayError("The engine could not review every path in the selected scope.", 403);
  const inventory = buildInventory(workspacePath, files ? { only: new Set(files) } : undefined);
  const batchSize = parsed.data.batchSize;
  const selected = new Set(inventory.units.flatMap(unit => unit.files ?? [unit.path]));
  let sizes: ReadonlyMap<string, number>;
  try {
    sizes = await pinnedCommitFileSizes(workspacePath, head, selected);
  } catch {
    throw new ConsoleGatewayError("The engine could not read the pinned batch source sizes.", 409);
  }
  const fits = committedBatchFits(sizes);
  const currentDiff = await resolveDiff();
  const sameRevision = diff ? currentDiff?.head === head && currentDiff.base === diff.base
    : head === await cleanPinnedHead(workspacePath);
  if (!sameRevision || !ready() || realpathSync.native(workspacePath) !== workspacePath) {
    throw new ConsoleGatewayError("The engine checkout changed during batch planning.", 409);
  }
  if (parsed.data.mode === "auto" && fits(inventory.units) && !shouldBatch(inventory, batchSize)) return { mode: "single" as const };
  if (standalonePolicy) {
    throw new ConsoleGatewayError("The selection requires batching, and the engine's central policy requires a standalone review budget.", 403);
  }
  let fitted: ReturnType<typeof fitPinnedInventory>;
  let batches: ReturnType<typeof planBatches>;
  try {
    fitted = fitPinnedInventory(inventory, fits);
    batches = splitPinnedBatches(planBatches(fitted.units, batchSize, { shardOf: moduleShardOf(workspacePath) }), fits);
  } catch {
    throw new ConsoleGatewayError("A source review unit exceeds the pinned Pi batch limits.", 409);
  }

  if (!batches.length || batches.some(batch => {
    const files = new Set(batch.units.flatMap(unit => unit.files ?? [unit.path]));
    return files.size > MAX_PINNED_SOURCE_FILES || [...files].some(path => !reviewable.has(path));
  })) throw new ConsoleGatewayError("The engine could not create a complete bounded plan for these source files.", 409);
  const plan = remoteBatchPlan.safeParse({ mode: "batched", head, ...(diff ? { base: diff.base } : {}), summary: inventorySummaryText(fitted.summary), batches, ...(parsed.data.engineRules ? { engineRulesDigest: configuredEngineRulesDigest(options.sourceReviewRules) } : {}) });
  if (!plan.success) throw new ConsoleGatewayError("The remote batch plan exceeds the supported inventory limit.", 409);
  return plan.data;
}

const spentTriageSessions = new WeakSet<ManagedSession>();

/** Score only the units in a freshly admitted plan and read their source from its commit. */
export async function scoreConsoleSourceBatches(
  managed: ManagedSession, input: unknown, options: ConsoleGatewayOptions, signal?: AbortSignal,
) {
  const request = remoteBatchTriageInput.safeParse(input);
  if (!request.success) throw new ConsoleGatewayError("Invalid remote batch triage request.", 400);
  if (centralPolicyRequested(process.env)) {
    throw new ConsoleGatewayError("Remote triage is unavailable under the engine's central policy batch budget.", 403);
  }
  const { workspacePath, executionEpoch, runtime, costCeilingUsd } = managed;
  const identity = runtime?.connectionIdentity();
  const relayId = managed.modelRelayId;
  const { selection, head, base, unitIds, budgetUsd, min, skipHighRisk, prepass, model: selectedModel } = request.data;
  if (!workspacePath || !runtime || !identity || !costCeilingUsd || budgetUsd > Math.min(costCeilingUsd, options.sourceReviewCostCapUsd ?? costCeilingUsd)) {
    throw new ConsoleGatewayError("Remote batch triage requires a bounded workspace and model budget.", 403);
  }
  const plan = await planConsoleSourceBatches(managed, selection, options);
  if (plan.mode !== "batched" || plan.head !== head || plan.base !== base) {
    throw new ConsoleGatewayError("The pinned source changed before triage.", 409);
  }
  const scanners = prepass?.scanners ?? [...DEFAULT_SCANNERS];
  if (prepass?.scanners?.some(id => !(options.sourceReviewScanners ?? DEFAULT_SCANNERS).includes(id))) {
    throw new ConsoleGatewayError("The engine operator did not allow a requested static scanner.", 403);
  }
  const rules = prepass && selection.engineRules ? [...(options.sourceReviewRules ?? [])] : [];
  if (prepass && (prepass.engineRulesDigest !== plan.engineRulesDigest
      || (rules.length && configuredEngineRulesDigest(rules) !== prepass.engineRulesDigest))) {
    throw new ConsoleGatewayError("The engine custom rules changed since this batch was planned.", 409);
  }
  if (rules.length) {
    try { checkRulesScanners(scanners, "auto"); }
    catch { throw new ConsoleGatewayError("Select Semgrep or OpenGrep to use the engine's custom rule pack.", 403); }
  }
  const current = () => managed.status === "ready" && managed.runtime === runtime && runtime.connectionIdentity() === identity
    && managed.modelRelayId === relayId && (!managed.requiresModelRelay || Boolean(relayId))
    && managed.executionEpoch === executionEpoch
    && managed.costCeilingUsd === costCeilingUsd && managed.workspacePath === workspacePath && !managed.turn
    && !managed.configuration && !managed.pendingConfiguration && !signal?.aborted;
  const ids = unitIds ? new Set(unitIds) : undefined;
  const units = plan.batches.flatMap(batch => batch.units).filter(unit => !ids || ids.has(unit.id));
  if (ids && units.length !== ids.size) throw new ConsoleGatewayError("The triage units do not match the engine plan.", 409);
  if (!current() || managed.sourceReviewAbort || spentTriageSessions.has(managed)) throw new ConsoleGatewayError("This session cannot start another triage request.", 409);
  if (selectedModel) {
    const provider = runtime.resolvedProvider();
    const selectedProvider = modelProvider(selectedModel);
    if (!hasKnownPricing(selectedModel) || (selectedProvider !== provider
      && !(provider === "azure" && selectedProvider === "openai"))) {
      throw new ConsoleGatewayError("Choose a priced triage model on the engine's scan connection.", 409);
    }
    assertSelectionModelsEnabled({ providerId: provider, model: selectedModel });
  }
  const bounded = boundedAttachedSourceRuntime(managed, runtime, options, undefined, selectedModel);
  spentTriageSessions.add(managed);
  const modelName = bounded.resolvedModel();
  const deadline = Date.now() + 25_000;
  const cancellation = new AbortController();
  const timeLimit = AbortSignal.timeout(25_000);
  const callSignal = AbortSignal.any(signal ? [signal, cancellation.signal, timeLimit] : [cancellation.signal, timeLimit]);
  managed.sourceReviewAbort = cancellation;
  try {
    const readSource = (paths: readonly string[]) => {
      if (callSignal.aborted || !current() || realpathSync.native(workspacePath) !== workspacePath) {
        throw new Error("The engine workspace changed or triage was cancelled.");
      }
      return readPinnedCommitText(workspacePath, head, paths, MAX_PINNED_TRIAGE_BYTES);
    };
    const leads: TriageLead[] = [];
    if (prepass) {
      const incomplete = { ok: false as const, reason: "The engine could not complete the static prepass for triage", spentUsd: 0, calls: 0 };
      try {
        for (const batch of plan.batches) {
          const paths = [...new Set(batch.units.filter(unit => !ids || ids.has(unit.id)).flatMap(unit => unit.files ?? [unit.path]))];
          if (!paths.length) continue;
          const captured = await readSource(paths);
          if (captured.size !== paths.length || callSignal.aborted) return incomplete;
          const files = [...captured].map(([path, content]) => ({ path, content }));
          const result = await scanPinnedPrepass({ head, base, files }, callSignal, scanners, rules);
          if (!result || result.tools.length !== scanners.length || scanners.some(id => !result.tools.includes(id))) return incomplete;
          leads.push(...result.leads.filter(lead => lead.path !== undefined && captured.has(lead.path)));
        }
        if (prepass.engineRulesDigest && configuredEngineRulesDigest(rules) !== prepass.engineRulesDigest) return incomplete;
      } catch { return incomplete; }
    }
    const model = directTriageModel({}, modelName, deadline, async () => bounded, undefined, callSignal);
    const result = await triageUnits({
      units, folder: workspacePath, min, skipHighRisk,
      leads, model, modelName, budgetUsd, signal: callSignal, deadline, readSource,
    });
    if (!current()) throw new ConsoleGatewayError("The engine workspace changed during triage.", 409);
    return result;
  } finally {
    if (managed.sourceReviewAbort === cancellation) managed.sourceReviewAbort = undefined;
  }
}
