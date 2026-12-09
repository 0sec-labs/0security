import { parseScannerList } from "@0/engine/shared";
import { createHash } from "node:crypto";
import { loadContextFiles, loadPolicyFiles } from "../scan-steering.js";
import { boundedPolicySchema } from "../scan-bounded-policy.js";
import { boundedSteeringContext } from "../scan-bounded-context.js";
import { z } from "zod";
import { CoverageLedger, LedgerCoordinator } from "@0/engine/storage";
import type { ConsoleClient } from "../console-client.js";
import { assertLocalEngineAvailable } from "../local-engine.js";
import { DEFAULT_BATCH_SIZE, pendingBatches, type BatchedSetup } from "../scan-batched.js";
import { ATTACHED_BATCH_CAP_CAPABILITY, remoteBatchPlan, REMOTE_BATCH_CAPABILITY, REMOTE_BATCH_FILES_CAPABILITY, REMOTE_BATCH_DIFF_CAPABILITY } from "../remote-batch-plan.js";
import { scanTimeout } from "../scan-timeout.js";
import type { Interrupt } from "../scan-interrupt.js";
import { recoverAttachedBatchReceipts } from "./scan-pi-batch-recovery.js";
import { REMOTE_PREPASS_CAPABILITY, REPOSITORY_CONTEXT_CAPABILITY, SOURCE_CONTEXT_CAPABILITY, SOURCE_POLICY_CAPABILITY } from "./scan-remote-source.js";
import type { PassContext, ScanDeps, ScanOptions } from "./scan.js";
import { UsageError } from "./output.js";

export type BatchExecutionSetup = Omit<BatchedSetup, "inventory">;
export type RemoteBatchRunner = (ctx: PassContext, setup: BatchExecutionSetup, before: undefined, startedAt: string, budget: number) => Promise<string[]>;

export async function runRemoteWorkspaceBatches(input: {
  target: string; paths?: string[]; options: ScanOptions; deps: ScanDeps; client: ConsoleClient;
  sessionId: string; interrupt: Interrupt; runner: RemoteBatchRunner; startedAt: string;
}): Promise<boolean> {
  const { target, paths, options, deps, client, interrupt, sessionId, runner, startedAt } = input;
  if (options.batches === "off" && options.resume === undefined) return false;
  const forced = options.batches === "on" || options.resume !== undefined || options.serveLedger || options.workers !== undefined || Number(options.retries ?? 0) > 0;
  const plain = ["scan", "review", "policy-check", "pr-diff-review"].includes(options.skill);
  const diff = options.diff ? { ref: options.diff, pr: options.skill === "pr-diff-review" } : undefined;
  if (!plain || !await client.supportsCapability?.(REMOTE_BATCH_CAPABILITY)
      || (paths && !await client.supportsCapability?.(REMOTE_BATCH_FILES_CAPABILITY))
      || (diff && !await client.supportsCapability?.(REMOTE_BATCH_DIFF_CAPABILITY))) {
    if (forced) throw new UsageError("The selected engine or scan settings do not support remote-only batches.");
    return false;
  }
  const batchSize = Number(options.batchSize ?? DEFAULT_BATCH_SIZE);
  const route = `/api/console/sessions/${sessionId}`;
  const { plan } = z.object({ plan: remoteBatchPlan }).parse(await client.request("POST", `${route}/source-review/batch-plan`, {
    version: 1, batchSize, mode: forced ? "on" : "auto", ...(paths ? { files: paths } : {}), ...(diff ? { diff } : {}), ...(options.useEngineRules ? { engineRules: true } : {}),
  }));
  if (plan.mode === "single") return false;
  if (Boolean(plan.engineRulesDigest) !== Boolean(options.useEngineRules)) throw new UsageError("The engine batch plan did not bind the requested custom rule pack.");
  if (Boolean(plan.base) !== Boolean(diff)) throw new UsageError("The engine batch plan did not pin the requested diff.");
  if (options.prepass !== "off" && (!await client.supportsCapability?.(REMOTE_PREPASS_CAPABILITY)
      || !await client.supportsCapability?.(ATTACHED_BATCH_CAP_CAPABILITY))) {
    throw new UsageError("The selected engine lacks bounded batch prepass support. Update the engine or pass --prepass off.");
  }
  const rules = loadPolicyFiles(options, deps.err);
  const policies = rules.length ? boundedPolicySchema.safeParse(rules).data : [];
  if (!policies || (options.skill === "policy-check" && !policies.length)) throw new UsageError("Remote batches require a bounded policy set.");
  if (policies.length && !await client.supportsCapability?.(SOURCE_POLICY_CAPABILITY)) {
    throw new UsageError("Update the selected engine to use policy checks with remote-only batches.");
  }
  const context = boundedSteeringContext(loadContextFiles(options.context ?? []));
  if ((context.length && !await client.supportsCapability?.(SOURCE_CONTEXT_CAPABILITY))
      || (options.repoContext && (!await client.supportsCapability?.(REPOSITORY_CONTEXT_CAPABILITY)
        || !await client.supportsCapability?.(ATTACHED_BATCH_CAP_CAPABILITY)))) {
    throw new UsageError("Update the selected engine to use context with remote-only batches.");
  }
  const engine = await client.attachedEngineId?.();
  if (!engine) throw new UsageError("The engine did not provide a stable identity for the batch ledger.");
  const units = plan.batches.flatMap(batch => batch.units.map(unit => ({ ...unit, batch: batch.index })));
  if (new Set(units.map(unit => unit.id)).size !== units.length
      || new Set(plan.batches.map(batch => batch.index)).size !== plan.batches.length) {
    throw new UsageError("The selected engine returned an invalid batch plan.");
  }
  const plannedFiles = new Set(units.flatMap(unit => unit.files ?? [unit.path]));
  if (paths && (paths.length !== plannedFiles.size || paths.some(path => !plannedFiles.has(path)))) {
    throw new UsageError("The engine batch plan does not match the supplied file list.");
  }
  assertLocalEngineAvailable(options.dbPath);
  const budget = Number(options.budget);
  const ledger = (deps.openLedger ?? (path => new CoverageLedger(path)))(options.dbPath);
  let tail: string[] = [];
  try {
    const contextKey = context.length || options.repoContext || policies.length
      ? createHash("sha256").update(JSON.stringify(policies.length ? [context, Boolean(options.repoContext), options.overview !== false, policies] : [context, Boolean(options.repoContext), options.overview !== false])).digest("hex")
      : undefined;
    const previousKey = `remote-batches:${engine}${contextKey ? `:${contextKey}` : ""}`;
    const runtimeKey = createHash("sha256").update(JSON.stringify([options.provider ?? null, options.model ?? null, options.prepass !== "off", ...(paths ? [[...paths].sort()] : []), ...(diff ? [diff.pr] : []), ...(options.reasoning ? [{ reasoning: options.reasoning }] : []), ...(options.scanner?.length ? [{ scanners: parseScannerList(options.scanner) }] : []), ...(plan.engineRulesDigest ? [{ engineRulesDigest: plan.engineRulesDigest }] : [])])).digest("hex");
    const key = `${previousKey}:settings-v2:${runtimeKey}`;
    const wanted = options.resume?.trim();
    const old = wanted === "latest" || wanted === "" ? ledger.latestScan(target)
      : wanted ? ledger.getScan(wanted) ?? ledger.scanOfThread(wanted) : undefined;
    if (options.resume !== undefined && (!old || old.folder !== target || (old.attachedSelectionKey !== key && (paths || diff || old.attachedSelectionKey !== previousKey)) || old.gitHead !== plan.head || old.gitBase !== plan.base || old.executionMode !== "pinned-source")) {
      throw new UsageError("Resume requires the original engine, workspace, pinned commit, and review settings.");
    }
    const scan = old ?? ledger.createScan({ folder: target, label: target, gitHead: plan.head, ...(plan.base ? { gitBase: plan.base } : {}),
      attachedSelectionKey: key, batchSize, budgetUsd: budget, executionMode: "pinned-source" }, units);
    const timeout = scanTimeout({ timeout: options.timeout, batches: plan.batches.length });
    const resolved = { folder: target, label: target, reportTarget: `source:${target}`, roots: [target] };
    const ctx: PassContext = {
      remoteOnly: true, engineRulesDigest: plan.engineRulesDigest, pinnedBatch: true, resolved, options, deps: { ...deps, scopeHint: undefined }, extras: {},
      steering: { context, policies }, openClient: async () => client, budget, total: 1,
      deadline: Date.now() + timeout.seconds * 1000, timeoutSeconds: timeout.seconds, timeoutExplicit: timeout.explicit, interrupt,
      scopeFiles: [...new Set(ledger.units(scan.id).flatMap(unit => unit.files ?? [unit.path]))],
    };
    if (old) {
      const coordinator = new LedgerCoordinator(ledger);
      for (const lease of ledger.activeLeases(scan.id)) if (lease.pinnedRunId) coordinator.reconcilePinnedSource(lease.leaseId);
      await recoverAttachedBatchReceipts(ctx, { ledger, scan });
      ledger.releaseClaims(scan.id);
    }
    if (interrupt.requested()) return true;
    await client.request("POST", `${route}/delete`, {}).catch(() => undefined);
    const batches = old ? pendingBatches(ledger.units(scan.id, "pending")) : plan.batches;
    tail = await runner(ctx, { ledger, scan, batches, summaryText: plan.summary, resumed: Boolean(old) }, undefined, startedAt, budget);
    return true;
  } finally {
    ledger.close();
    for (const line of tail) deps.err(line);
  }
}
