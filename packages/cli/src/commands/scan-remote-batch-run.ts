import { parseScannerList } from "@0/engine/shared";
import { createHash } from "node:crypto";
import { knownReviewSettings, type KnownSet } from "../scan-known.js";
import { orderBatches, recordSkips, triageBudget, triageMin, triageSummary } from "../scan-triage.js";
import { loadContextFiles, loadPolicyFiles } from "../scan-steering.js";
import { boundedPolicySchema } from "../scan-bounded-policy.js";
import { boundedSteeringContext } from "../scan-bounded-context.js";
import { z } from "zod";
import { CoverageLedger, LedgerCoordinator } from "@0/engine/storage";
import type { ConsoleClient } from "../console-client.js";
import { assertLocalEngineAvailable } from "../local-engine.js";
import { DEFAULT_BATCH_SIZE, pendingBatches, type BatchedSetup } from "../scan-batched.js";
import { attachedPolicyEnvelopeFor, ATTACHED_BATCH_BUDGET_CAPABILITY, ENGINE_BATCH_POLICY_CAPABILITY, ENGINE_BATCH_REPORT_POLICY_CAPABILITY, ATTACHED_BATCH_CAP_CAPABILITY, remoteBatchPlan, REMOTE_BATCH_CAPABILITY, REMOTE_BATCH_FILES_CAPABILITY, REMOTE_BATCH_DIFF_CAPABILITY, REMOTE_BATCH_PR_DELETIONS_CAPABILITY, REMOTE_BATCH_PARTIAL_PR_CAPABILITY, REMOTE_EMPTY_PR_PLAN_CAPABILITY, REMOTE_BATCH_TRIAGE_CAPABILITY, REMOTE_BATCH_TRIAGE_PREPASS_CAPABILITY, REMOTE_BATCH_TRIAGE_MODEL_CAPABILITY, remoteBatchTriageResult } from "../remote-batch-plan.js";
import { coverageRounds } from "../scan-batches.js";
import { scanTimeout } from "../scan-timeout.js";
import type { Interrupt } from "../scan-interrupt.js";
import { recoverAttachedBatchReceipts } from "./scan-pi-batch-recovery.js";
import { attachedEmptyPrResult, REMOTE_PARTIAL_PR_CAPABILITY, REMOTE_PREPASS_CAPABILITY, REPOSITORY_CONTEXT_CAPABILITY, SOURCE_CONTEXT_CAPABILITY, SOURCE_POLICY_CAPABILITY } from "./scan-remote-source.js";
import type { PassContext, ScanDeps, ScanOptions } from "./scan.js";
import { rescanPlan, selectRescanUnits } from "../scan-rescan.js";
import { SEVERITIES, type Severity } from "../central-policy/schema.js";
import { UsageError } from "./output.js";

export type BatchExecutionSetup = Omit<BatchedSetup, "inventory">;
export type RemoteBatchRunner = (ctx: PassContext, setup: BatchExecutionSetup, before: undefined, startedAt: string, budget: number) => Promise<string[]>;

export async function runRemoteWorkspaceBatches(input: {
  target: string; paths?: string[]; known?: KnownSet; reportPolicy?: Pick<PassContext["extras"], "scope" | "scopeSarifSuppress" | "suppressions">; options: ScanOptions; deps: ScanDeps; client: ConsoleClient;
  sessionId: string; interrupt: Interrupt; runner: RemoteBatchRunner; startedAt: string; triageSignal?: AbortSignal; triageModel?: string; openTriageSession?: () => Promise<string>;
}): Promise<boolean | ReturnType<typeof attachedEmptyPrResult>> {
  const { target, paths, known, options, deps, client, interrupt, sessionId, runner, startedAt } = input;
  const inspectOnly = options.batches === "off" && options.resume === undefined;
  const forced = !inspectOnly && (options.batches === "on" || options.resume !== undefined || options.rescan !== undefined || options.serveLedger || options.workers !== undefined || Number(options.retries ?? 0) > 0);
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
  const sharedBatchBudget = await client.supportsCapability?.(ATTACHED_BATCH_BUDGET_CAPABILITY);
  const includeDeletions = diff?.pr && await client.supportsCapability?.(REMOTE_BATCH_PR_DELETIONS_CAPABILITY);
  const allowPartialPr = diff?.pr && options.allowPartial && await client.supportsCapability?.(REMOTE_BATCH_PARTIAL_PR_CAPABILITY);
  const reportEmptyPr = allowPartialPr && await client.supportsCapability?.(REMOTE_EMPTY_PR_PLAN_CAPABILITY);
  if (inspectOnly && !reportEmptyPr) return false;
  const selection = {
    version: 1, batchSize, mode: inspectOnly ? "inspect" : forced ? "on" : "auto",
    ...(allowPartialPr ? { allowPartialPr: true } : {}),
    ...(reportEmptyPr ? { reportEmptyPr: true } : {}),
    ...(!allowPartialPr && !forced && diff?.pr && options.allowPartial && await client.supportsCapability?.(REMOTE_PARTIAL_PR_CAPABILITY) ? { allowStandalonePartialPr: true } : {}),
    ...(sharedBatchBudget ? { sharedBatchBudget: true } : {}),
    ...(await client.supportsCapability?.(ENGINE_BATCH_POLICY_CAPABILITY) ? { bindEnginePolicy: true } : {}), ...(paths ? { files: paths } : {}),
    ...(await client.supportsCapability?.(ENGINE_BATCH_REPORT_POLICY_CAPABILITY) ? { acceptEngineReportPolicy: true } : {}),
    ...(diff ? { diff: { ...diff, ...(includeDeletions ? { includeDeletions: true } : {}) } } : {}), ...(options.useEngineRules ? { engineRules: true } : {}),
  };
  const { plan } = z.object({ plan: remoteBatchPlan }).parse(await client.request("POST", `${route}/source-review/batch-plan`, selection));
  if (plan.mode === "single") return false;
  if (plan.mode === "empty") {
    if (!reportEmptyPr) throw new UsageError("The engine returned an empty PR outside the negotiated batch plan.");
    if (options.resume !== undefined) throw new UsageError("The attached engine could not reconstruct the original batch plan.");
    return attachedEmptyPrResult(startedAt, plan.head, plan.base, plan.fileCoverage ? true : undefined, plan.fileCoverage);
  }
  if (inspectOnly) throw new UsageError("The engine returned a batch plan for a standalone-only request.");
  if (plan.engineReportPolicy && (!selection.acceptEngineReportPolicy || !plan.enginePolicyDigest)) {
    throw new UsageError("The engine returned a report policy outside the negotiated batch plan.");
  }
  if (selection.acceptEngineReportPolicy && plan.enginePolicyDigest && !plan.engineReportPolicy) {
    throw new UsageError("The engine omitted its signed batch report policy.");
  }
  const { failOn, labelScope } = plan.engineReportPolicy ?? {};
  const reportOptions = { ...options,
    ...(failOn && SEVERITIES.indexOf(failOn) > SEVERITIES.indexOf(options.failOn as Severity) ? { failOn } : {}),
    ...(labelScope ? { scopeSarif: "label" } : {}),
  };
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
  if (plan.deletedPaths && (!includeDeletions || plan.deletedPaths.some(path => !plannedFiles.has(path)))) {
    throw new UsageError("The engine returned base-side paths outside the negotiated batch plan.");
  }
  if (plan.omittedPaths && (!allowPartialPr || plan.omittedPaths.some(path => plannedFiles.has(path)))) {
    throw new UsageError("The engine returned omissions outside the negotiated partial PR plan.");
  }
  if (paths && (paths.length !== plannedFiles.size || paths.some(path => !plannedFiles.has(path)))) {
    throw new UsageError("The engine batch plan does not match the supplied file list.");
  }
  const score = options.triage !== undefined && options.resume === undefined;
  const min = score ? triageMin(options) : 0;
  const protectLeads = score && min > 0 && options.prepass !== "off" && !options.triageSkipHighRisk;
  const { triageModel } = input;
  if (score) {
    if (!await client.supportsCapability?.(REMOTE_BATCH_TRIAGE_CAPABILITY)) throw new UsageError("Update the selected engine to use remote-only triage.");
    if (triageModel && !await client.supportsCapability?.(REMOTE_BATCH_TRIAGE_MODEL_CAPABILITY)) {
      throw new UsageError("Update the selected engine to use a separate triage model.");
    }
    if (protectLeads && !await client.supportsCapability?.(REMOTE_BATCH_TRIAGE_PREPASS_CAPABILITY)) {
      throw new UsageError("Update the selected engine to protect static scanner leads during triage, or omit --triage-min to keep every unit.");
    }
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
    const hotspotRounds = options.hotspotFollowUp ? coverageRounds(options) : 0;
    const runtimeSettings = [
      ...(options.centralPolicyDigest ? [{ centralPolicyDigest: options.centralPolicyDigest }] : []),
      ...(plan.enginePolicyDigest ? [{ enginePolicyDigest: plan.enginePolicyDigest }] : []),
      ...(hotspotRounds ? [{ hotspotRounds }] : []),
      options.provider ?? null, options.model ?? null, options.prepass !== "off",
      ...(paths ? [[...paths].sort()] : []),
      ...(diff ? [diff.pr] : []),
      ...(plan.omittedPaths ? [{ omittedPaths: [...plan.omittedPaths].sort() }] : []),
      ...(plan.deletedPaths ? [{ deletedPaths: [...plan.deletedPaths].sort() }] : []),
      ...(options.reasoning ? [{ reasoning: options.reasoning }] : []),
      ...(options.scanner?.length ? [{ scanners: parseScannerList(options.scanner) }] : []),
      ...(plan.engineRulesDigest ? [{ engineRulesDigest: plan.engineRulesDigest }] : []),
      ...(known ? [{ known: knownReviewSettings(known, options.onlyNew === true) }] : []),
    ];
    const runtimeKey = createHash("sha256").update(JSON.stringify(runtimeSettings)).digest("hex");
    const key = `${previousKey}:settings-v2:${runtimeKey}`;
    const wanted = options.resume?.trim();
    const old = wanted === "latest" || wanted === "" ? ledger.latestScan(target)
      : wanted ? ledger.getScan(wanted) ?? ledger.scanOfThread(wanted) : undefined;
    if (options.resume !== undefined && (!old || old.folder !== target || (old.attachedSelectionKey !== key && (paths || diff || known || hotspotRounds || options.centralPolicyDigest || plan.enginePolicyDigest || old.attachedSelectionKey !== previousKey)) || old.gitHead !== plan.head || old.gitBase !== plan.base || old.executionMode !== "pinned-source")) {
      throw new UsageError("Resume requires the original engine, workspace, pinned commit, and review settings.");
    }
    const rescan = options.rescan?.trim();
    const previous = rescan === "latest" || rescan === "" ? ledger.latestScan(target)
      : rescan ? ledger.getScan(rescan) ?? ledger.scanOfThread(rescan) : undefined;
    const priorKeySuffix = previous?.attachedSelectionKey?.slice(`remote-batches:${engine}`.length);
    if (options.rescan !== undefined && (!previous || previous.folder !== target
      || previous.gitBase !== plan.base || previous.executionMode !== "pinned-source"
      || !previous.attachedSelectionKey?.startsWith(`remote-batches:${engine}`)
      || !/^(?::[a-f0-9]{64})?(?::settings-v2:[a-f0-9]{64})?$/.test(priorKeySuffix ?? ""))) {
      throw new UsageError("Remote rescan requires a saved batch scan from the same engine, workspace, and pinned commit.");
    }

    if (previous && previous.gitHead !== plan.head && !options.force) {
      throw new UsageError("Remote rescan requires the saved pinned commit. Pass --force to review the current revision if the engine can confirm every selected unit.");
    }

    let selectedUnitIds: string[] | undefined;
    let batches = plan.batches;
    if (previous) {
      const saved = ledger.units(previous.id);
      const selected = selectRescanUnits(saved, options.rescanUnits);
      const byId = new Map(units.map(unit => [unit.id, unit]));
      for (const unit of selected) {
        const confirmed = byId.get(unit.unitId);
        if (!confirmed || confirmed.path !== unit.path || confirmed.kind !== unit.kind || confirmed.startLine !== unit.startLine
          || JSON.stringify([...(confirmed.files ?? [])].sort()) !== JSON.stringify([...(unit.files ?? [])].sort())) {
          throw new UsageError("The engine did not confirm every selected rescan unit at the pinned commit.");
        }
      }
      if (previous.gitHead !== plan.head) {
        deps.err(`warning: rescanning scan ${previous.id} at a new engine revision (${previous.gitHead?.slice(0, 8) ?? "unknown"}, now ${plan.head.slice(0, 8)})`);
      }
      const ids = new Set(selected.map(unit => unit.unitId));
      if (selected.length < saved.length) selectedUnitIds = [...ids];
      batches = plan.batches.map(batch => ({ ...batch, units: batch.units.filter(unit => ids.has(unit.id)) }))
        .filter(batch => batch.units.length > 0).map((batch, index) => ({ ...batch, index }));
    }
    const scan = old ?? ledger.createScan({ folder: target, label: target, gitHead: plan.head, ...(plan.base ? { gitBase: plan.base } : {}),
      attachedSelectionKey: key, batchSize, budgetUsd: budget, executionMode: "pinned-source" },
    previous ? batches.flatMap(batch => batch.units.map(unit => ({ ...unit, batch: batch.index }))) : units);
    if (previous) {
      const record = rescanPlan(options, options.model ?? "provider default").rescanRecord!;
      ledger.linkRescan({ scanId: scan.id, previousScanId: previous.id, unitIds: selectedUnitIds, ...record });
    }
    const timeout = scanTimeout({ timeout: options.timeout, batches: plan.batches.length });
    const resolved = { folder: target, label: target, reportTarget: `source:${target}`, roots: [target] };
    const ctx: PassContext = {
      remoteOnly: true, omittedPrPaths: plan.omittedPaths, deletedPaths: plan.deletedPaths, engineRulesDigest: plan.engineRulesDigest, enginePolicyDigest: plan.enginePolicyDigest, engineReportPolicy: plan.engineReportPolicy, pinnedBatch: true, resolved, options: reportOptions, deps: { ...deps, scopeHint: undefined },
      ...(known ? { known: known.items } : {}),
      extras: { ...input.reportPolicy, ...(labelScope ? { scopeSarifSuppress: false } : {}), ...(known ? { known: { items: known.items, tools: known.tools, onlyNew: options.onlyNew } } : {}) },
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
    if (score) {
      const budgetUsd = triageBudget(options, budget);
      const scoringUnits = batches.flatMap(batch => batch.units);
      if (budgetUsd > 0 && scoringUnits.length > 0) {
        const accounting: NonNullable<PassContext["extras"]["triage"]> = {
          status: "failed", budgetUsd, reportedSpendUsd: 0, reportedCalls: 0,
          ...(triageModel ? { model: triageModel } : {}),
        };
        ctx.extras.triage = accounting;
        let accepted: Extract<z.infer<typeof remoteBatchTriageResult>, { ok: true }> | undefined;
        let triageSessionId: string | undefined;
        try {
          triageSessionId = await input.openTriageSession?.();
          const triageRoute = triageSessionId ? `/api/console/sessions/${triageSessionId}` : route;
          const signal = input.triageSignal
            ? AbortSignal.any([input.triageSignal, AbortSignal.timeout(Math.max(1, ctx.deadline - Date.now()))])
            : AbortSignal.timeout(Math.max(1, ctx.deadline - Date.now()));
          if (interrupt.requested()) return true;
          accounting.status = "unconfirmed";
          accounting.reportedSpendUsd = null;
          accounting.reportedCalls = null;
          const forwardedPolicy = await attachedPolicyEnvelopeFor(client, options.attachedPolicyEnvelope);
          const { triage } = z.object({ triage: remoteBatchTriageResult }).parse(await client.request(
            "POST", `${triageRoute}/source-review/batch-triage`,
            { selection, head: plan.head, base: plan.base, ...(options.centralPolicyDigest ? { centralPolicyDigest: options.centralPolicyDigest } : {}),
              ...(forwardedPolicy ? { attachedPolicyEnvelope: forwardedPolicy } : {}),
              ...(plan.enginePolicyDigest ? { enginePolicyDigest: plan.enginePolicyDigest } : {}), ...(plan.engineReportPolicy ? { engineReportPolicy: plan.engineReportPolicy } : {}), ...(sharedBatchBudget ? { attachedBatchId: scan.id } : {}), ...(previous ? { unitIds: scoringUnits.map(unit => unit.id) } : {}), budgetUsd, min,
              skipHighRisk: options.triageSkipHighRisk === true, ...(triageModel ? { model: triageModel } : {}), ...(protectLeads ? {
                prepass: { ...(options.scanner?.length ? { scanners: parseScannerList(options.scanner) } : {}),
                  ...(plan.engineRulesDigest ? { engineRulesDigest: plan.engineRulesDigest } : {}) },
              } : {}) }, signal,
          ));
          if (interrupt.requested()) return true;
          if (!triage.ok && triage.usageUnconfirmed) throw new Error(triage.reason);
          accounting.reportedSpendUsd = triage.spentUsd;
          accounting.reportedCalls = triage.calls;
          accounting.status = "failed";
          if (!triage.ok) deps.err(`Remote triage failed (${triage.reason}, $${triage.spentUsd.toFixed(4)} spent). Reviewing every unit.`);
          else {
            const decisions = new Map(triage.decisions.map(decision => [decision.unitId, decision]));
            if (triage.decisions.length !== scoringUnits.length || decisions.size !== scoringUnits.length
              || scoringUnits.some(unit => {
                const decision = decisions.get(unit.id);
                return !decision || decision.kind !== unit.kind || decision.path !== unit.path || decision.startLine !== unit.startLine
                  || (triageModel !== undefined && decision.model !== triageModel)
                  || (decision.skipped && (decision.score === undefined || decision.score >= min));
              }) || triage.spentUsd > budgetUsd) {
              throw new Error("The scoring result did not match the pinned plan and budget.");
            }
            accepted = triage;
          }
        } catch (error) {
          if (interrupt.requested()) return true;
          deps.err(`Remote triage did not return usable decisions (${error instanceof Error ? error.message : String(error)}). Reviewing every unit.`);
        } finally {
          if (triageSessionId) await client.request("POST", `/api/console/sessions/${triageSessionId}/delete`, {}).catch(() => undefined);
        }
        if (accepted) {
          accounting.status = "completed";
          accounting.model = accepted.decisions[0]?.model ?? accounting.model;
          recordSkips(ledger, scan.id, accepted.decisions, min);
          batches = orderBatches(batches, accepted.decisions);
          deps.err(triageSummary(accepted, min, budgetUsd, accepted.decisions[0]?.model ?? "engine model"));
        }
      }
    }
    await client.request("POST", `${route}/delete`, {}).catch(() => undefined);
    if (old) batches = pendingBatches(ledger.units(scan.id, "pending"));
    tail = await runner(ctx, { ledger, scan, batches, summaryText: plan.summary, resumed: Boolean(old), rescanOf: previous?.id }, undefined, startedAt, budget);
    return true;
  } finally {
    ledger.close();
    for (const line of tail) deps.err(line);
  }
}
