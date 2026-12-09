import { realpathSync } from "node:fs";
import { buildInventory, inventorySummaryText, planBatches, type InventoryUnit } from "@0/engine";
import { fitPinnedInventory, moduleShardOf, shouldBatch, splitPinnedBatches } from "../scan-batched.js";
import { cleanPinnedHead, MAX_PINNED_SOURCE_BYTES, MAX_PINNED_SOURCE_FILES, pinnedCommitFileSizes, resolvePinnedSourceDiff } from "../scan-pinned-source.js";
import { reviewScopeFiles } from "../scan-review.js";
import { remoteBatchPlan, remoteBatchPlanInput } from "../remote-batch-plan.js";
import { consoleExecutionProfile } from "../console-execution.js";
import { assertRemoteReviewPolicy, configuredEngineRulesDigest } from "./console-source-review.js";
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
  const fits = (units: readonly InventoryUnit[]) => {
    const paths = new Set(units.flatMap(unit => unit.files ?? [unit.path]));
    return paths.size <= MAX_PINNED_SOURCE_FILES
      && [...paths].reduce((sum, path) => sum + (sizes.get(path) ?? Infinity), 0) <= MAX_PINNED_SOURCE_BYTES;
  };
  const currentDiff = await resolveDiff();
  const sameRevision = diff ? currentDiff?.head === head && currentDiff.base === diff.base
    : head === await cleanPinnedHead(workspacePath);
  if (!sameRevision || !ready() || realpathSync.native(workspacePath) !== workspacePath) {
    throw new ConsoleGatewayError("The engine checkout changed during batch planning.", 409);
  }
  if (parsed.data.mode === "auto" && fits(inventory.units) && !shouldBatch(inventory, batchSize)) return { mode: "single" as const };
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
