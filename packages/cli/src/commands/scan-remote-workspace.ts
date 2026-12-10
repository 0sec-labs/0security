import { loadSuppressions } from "../committed-suppressions-load.js";
import { UNBATCHED_TRIAGE_NOTICE } from "../scan-triage-stage.js";
import { DEFAULT_RETRIES } from "../scan-batches.js";
import { ATTACHED_POLICY_MATCH_CAPABILITY, ENGINE_RULES_CAPABILITY, REMOTE_EMPTY_PR_PLAN_CAPABILITY } from "../remote-batch-plan.js";
import { checkRulesScanners } from "../scan-rules.js";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import { homeStateDir, parseScannerList } from "@0/engine/shared";
import { z } from "zod";
import { SOURCE_KNOWN_CAPABILITY, knownIn, loadKnown } from "../scan-known.js";
import { boundedSteeringContext } from "../scan-bounded-context.js";
import { boundedPolicySchema } from "../scan-bounded-policy.js";
import { loadContextFiles, loadPolicyFiles, loadScope } from "../scan-steering.js";
import { readOnlyFiles } from "../inventory-options.js";
import { MAX_PINNED_SOURCE_FILES } from "../scan-pinned-source.js";
import { mergePasses, scanExitCode, type ScanOutcome } from "../scan-report.js";
import { trapInterrupts } from "../scan-interrupt.js";
import { measuredTokens, usageOf } from "../scan-usage.js";
import { scanTimeout } from "../scan-timeout.js";
import { runRemoteWorkspaceBatches, type RemoteBatchRunner } from "./scan-remote-batch-run.js";
import { loadTierMap } from "../scan-tiers.js";
import { resolveTriageModel } from "../triage-model.js";
import { loadGlobalSettings, loadSettings } from "../state/settings.js";
import { UsageError } from "./output.js";
import { REMOTE_MULTIPASS_BUDGET_CAPABILITY, REMOTE_MULTIPASS_CAPABILITY, REMOTE_REVISION_CAPABILITY, REMOTE_PREPASS_CAPABILITY, REMOTE_SCANNERS_CAPABILITY, REPOSITORY_CONTEXT_CAPABILITY, SOURCE_CONTEXT_CAPABILITY, SOURCE_POLICY_CAPABILITY, SOURCE_REVIEW_RETRY_CAPABILITY, attachedCoverageFollowups, remoteWorkspaceCapability, tryAttachedSourceReview } from "./scan-remote-source.js";
import { resumeStandalonePiReview, saveAttachedPiReviewGroup } from "./scan-pi-flow.js";
import type { PassResult, ScanDeps, ScanOptions } from "./scan.js";

const session = z.object({ session: z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }) });
type ReportWriter = (outcome: ScanOutcome, findings: ReturnType<typeof mergePasses>, report: Awaited<ReturnType<ScanDeps["loadReport"]>>, name: string, options: ScanOptions, deps: ScanDeps, useSavedReport?: boolean) => Promise<void>;

/** Absolute paths only. In particular, never resolve a server path against the CLI working directory. */
export function remoteWorkspacePath(raw: string | undefined, options: ScanOptions): string | undefined {
  const target = raw?.trim();
  if (!target || !(options.computer || options.engineUrl) || existsSync(target) || target.length > 4096 || /[\x00-\x1f\x7f]/.test(target)) return;
  if (posix.isAbsolute(target) || (/^[a-z]:[\\/]/i.test(target) && win32.isAbsolute(target))) return target;
}

function assertSupported(options: ScanOptions): void {
  const settings = loadSettings();
  if (options.prepassTimeout !== undefined || !(["scan", "review"].includes(options.skill) || (options.skill === "pr-diff-review" && options.diff)
        || (options.skill === "policy-check" && (options.policy?.length || options.orgPolicy?.length)))
      || (options.centralGuard && !options.centralPolicyDigest) || options.tiers || loadTierMap(undefined, homeStateDir()) || settings.findingsContext
      || options.repoScope || options.suppressionsRef
      || options.businessContext || options.repository
      || options.repoIgnores || options.matchers || options.repoMatchers || options.proposeMatchers || options.codeowners || options.rules?.length
      || options.plan || options.coverage !== undefined || options.minCoverage !== undefined || options.evaluationSheet
      || options.fallbackModel || options.pocImage || process.env.ZERO_POC_IMAGE?.trim()) {
    throw new UsageError("This request needs a checkout on the CLI machine to apply its scan settings.");
  }
}

export async function scanRemoteWorkspace(
  target: string, options: ScanOptions, deps: ScanDeps, model: { model?: string }, writeReport: ReportWriter, batchRunner: RemoteBatchRunner,
): Promise<void> {
  assertSupported(options);
  const resolved = { folder: target, reportTarget: `source:${target}`, label: target, roots: [target] };
  const recovered = resumeStandalonePiReview(resolved, options);
  if (recovered) {
    await writeReport(recovered.outcome, recovered.merged, recovered.report, `0-scan-${recovered.outcome.threadId}`, options, { ...deps, scopeHint: undefined }, true);
    const code = scanExitCode(recovered.outcome, recovered.merged, options.failOn as Parameters<typeof scanExitCode>[2]);
    if (code !== 0) process.exitCode = code;
    return;
  }
  const passes = Number(options.passes);
  const multipass = passes > 1;
  if (options.useEngineRules) {
    try { checkRulesScanners(options.scanner, options.prepass); }
    catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
  }
  if (options.diff && options.onlyFiles !== undefined) throw new UsageError("--only-files and --diff both limit the scan to some files; use one.");
  const paths = options.onlyFiles === undefined ? undefined : readOnlyFiles(options.onlyFiles);
  if (paths?.some(path => path.length > 256)) {
    throw new UsageError(`Remote-only file paths must be at most 256 characters.`);
  }
  const context = boundedSteeringContext(loadContextFiles(options.context ?? []));
  const policies = loadPolicyFiles(options, deps.err);
  const known = options.known?.length ? loadKnown(options.known, [target], { engineOnly: true }) : undefined;
  const scope = loadScope(target, options, deps.err);
  const suppressions = loadSuppressions(target, options, deps.err, deps.now().getTime());
  const reportPolicy = {
    ...(scope ? { scope, ...(options.scopeSarif === "suppress" ? { scopeSarifSuppress: true } : {}) } : {}),
    ...(suppressions ? { suppressions } : {}),
  };
  if (policies.length && !boundedPolicySchema.safeParse(policies).success) {
    throw new UsageError("This policy set exceeds the limits for one bounded remote review.");
  }
  const triageCancellation = new AbortController();
  const triage = options.triage !== undefined && options.resume === undefined && options.batches !== "off"
    ? resolveTriageModel({ flag: options.triage, setting: loadGlobalSettings().triageModel })
    : undefined;
  const triageModel = triage?.kind === "chosen" ? triage.model : undefined;
  const interrupt = trapInterrupts(undefined, () => triageCancellation.abort());
  const client = await deps.open(options).catch(error => { interrupt.dispose(); throw error; });
  const timeout = scanTimeout({ timeout: options.timeout, batches: 1 });
  const deadline = Date.now() + timeout.seconds * 1000;
  try {
    if (multipass && (!await client.supportsCapability?.(REMOTE_MULTIPASS_CAPABILITY)
      || !await client.supportsCapability?.(REMOTE_REVISION_CAPABILITY))) {
      throw new UsageError("The selected engine lacks revision-bound remote multipass support.");
    }
    const multipassId = multipass && await client.supportsCapability?.(REMOTE_MULTIPASS_BUDGET_CAPABILITY)
      ? randomBytes(16).toString("hex") : undefined;
    if (multipass && options.centralPolicyDigest && !multipassId) {
      throw new UsageError("The selected engine lacks shared signed-policy multipass budgets.");
    }
    if (options.centralPolicyDigest && !await client.supportsCapability?.(ATTACHED_POLICY_MATCH_CAPABILITY)) {
      throw new UsageError("The selected engine cannot confirm the CLI's signed central policy.");
    }
    const diff = options.diff ? { ref: options.diff, pr: options.skill === "pr-diff-review" } : undefined;
    if (!await client.supportsCapability?.(remoteWorkspaceCapability({ diff, paths }))) throw new UsageError("The selected engine lacks remote-only Pi workspace support.");
    const repositoryContext = options.repoContext ? (options.overview === false ? "threat-model" : "with-overview") : undefined;
    if (repositoryContext && !await client.supportsCapability?.(REPOSITORY_CONTEXT_CAPABILITY)) {
      throw new UsageError("The selected engine lacks bounded Pi repository context support.");
    }
    if (repositoryContext) deps.err("Repository context comes from the reviewed commit. Changes under review can modify it. Use --context to supply a trusted copy.");
    const prepass = options.prepass !== "off";
    const remoteScanners = prepass && options.scanner?.length ? parseScannerList(options.scanner) : undefined;
    if (options.useEngineRules && !await client.supportsCapability?.(ENGINE_RULES_CAPABILITY)) throw new UsageError("The selected engine lacks custom rule pack support.");
    if (remoteScanners && !await client.supportsCapability?.(REMOTE_SCANNERS_CAPABILITY)) {
      throw new UsageError("The selected engine does not support explicit static scanners.");
    }
    if (prepass && !await client.supportsCapability?.(REMOTE_PREPASS_CAPABILITY)) {
      throw new UsageError("The selected engine cannot run the remote prepass. Update the engine to use the default prepass, or pass --prepass off.");
    }
    if (context.length && !await client.supportsCapability?.(SOURCE_CONTEXT_CAPABILITY)) throw new UsageError("The selected engine lacks bounded Pi context support.");
    if (known && !await client.supportsCapability?.(SOURCE_KNOWN_CAPABILITY)) throw new UsageError("The selected engine lacks bounded Pi second-opinion review support.");
    if (policies.length && !await client.supportsCapability?.(SOURCE_POLICY_CAPABILITY)) throw new UsageError("The selected engine lacks bounded Pi policy review support.");
    const coverageFollowups = await attachedCoverageFollowups(client, options, policies.length > 0);
    if (coverageFollowups === undefined) throw new UsageError(options.hotspotFollowUp ? "The selected engine or review method does not support Pi hotspot follow-ups." : "The selected engine does not support Pi coverage follow-ups.");
    const budget = Number(options.budget);
    const startedAt = deps.now().toISOString();
    const runtime = { ...model, ...(options.provider ? { providerId: options.provider } : {}), ...(options.reasoning ? { reasoningEffort: options.reasoning } : {}) };
    const title = `Scan ${target}`;
    const sessionConfig = { title, runtime, costCeilingUsd: budget / passes };
    const createReviewSession = () => client.request("POST", "/api/console/sessions", sessionConfig);
    const createTriageSession = () => triageModel && client.createTriageSession
      ? client.createTriageSession(sessionConfig, triageModel) : createReviewSession();
    const inspectEmptyPr = diff?.pr && options.allowPartial && await client.supportsCapability?.(REMOTE_EMPTY_PR_PLAN_CAPABILITY);
    const planningOnly = !multipass && (options.resume !== undefined || options.batches !== "off" || inspectEmptyPr)
      && client.createPlanningSession && await client.supportsCapability?.("source-review-model-free-planning-v1");
    const configureSession = async (created: unknown) => {
      const { session: { id } } = session.parse(created);
      const route = `/api/console/sessions/${id}`;
      try { await client.request("PATCH", `${route}/configuration`, { workspacePath: target }); }
      catch (error) {
        await client.request("POST", `${route}/delete`, {}).catch(() => undefined);
        throw error;
      }
      return id;
    };
    const planSessionId = await configureSession(planningOnly ? await client.createPlanningSession!(title) : await createTriageSession());
    const planned = !multipass && await runRemoteWorkspaceBatches({ target, paths, known, reportPolicy, options, deps, client, sessionId: planSessionId, interrupt, runner: batchRunner, startedAt, triageModel, triageSignal: triageCancellation.signal,
      ...(planningOnly ? { openTriageSession: async () => configureSession(await createTriageSession()) } : {}) });
    if (planned === true) return;
    if (options.resume !== undefined) throw new UsageError("The attached engine could not reconstruct the original batch plan.");
    if (options.triage !== undefined) deps.err(UNBATCHED_TRIAGE_NOTICE);
    if (planningOnly) await client.request("POST", `/api/console/sessions/${planSessionId}/delete`, {}).catch(() => undefined);
    let result = planned || undefined;
    const results: PassResult[] = [];
    let unreported = 0;
    if (!result) {
      const id = planningOnly ? await configureSession(await createReviewSession()) : planSessionId;
      const retries = Number(options.retries ?? DEFAULT_RETRIES);
      const retryOnce = retries > 0 && await client.supportsCapability?.(SOURCE_REVIEW_RETRY_CAPABILITY);
      if (options.retries !== undefined && retries > 0 && !retryOnce) throw new UsageError("The selected engine does not support standalone Pi retries.");
      if (paths && paths.length > MAX_PINNED_SOURCE_FILES) throw new UsageError("This file list requires remote batch support.");
      const review = (sessionId: string, expectedRevision?: { head: string; base?: string }) =>
        tryAttachedSourceReview(client, sessionId, { deps, deadline, interrupt }, budget / passes, {
          centralPolicyDigest: options.centralPolicyDigest, attachedPolicyEnvelope: options.attachedPolicyEnvelope, retryOnce, coverageFollowups,
          hotspotFollowUp: Boolean(options.hotspotFollowUp && coverageFollowups),
          remoteWorkspace: { diff, allowPartial: options.allowPartial, paths, prepass, repositoryContext, ...(multipass ? { multipassBudgetUsd: budget, multipassId } : {}), expectedRevision },
          remoteScanners, ...(options.useEngineRules ? { engineRules: true } : {}), context, policies,
          ...(known ? { known: paths ? knownIn(known.items, new Set(paths)) : known.items } : {}),
        });
      result = await review(id);
      if (!result) throw new UsageError(`The selected engine could not admit a bounded review of this checkout (session ${id}).`);
      results.push(result);
      const pinned = result.stored.sourceReview;
      if (!result.done.failed && pinned?.head && (!diff || pinned.base) && pinned.files > 0) {
        for (let index = 1; index < passes && !interrupt.requested() && Date.now() < deadline; index++) {
          try {
            const next = await review(await configureSession(await createReviewSession()), { head: pinned.head, base: pinned.base });
            if (!next) break;
            results.push(next);
            if (next.done.failed || next.timedOut || next.budgetExhausted || next.interrupted) break;
          } catch {
            unreported++;
            deps.err("An engine-only Pi pass failed before its usage could be confirmed.");
            break;
          }
        }
      }
    } else results.push(result);
    const merged = mergePasses(results.map(pass => pass.stored.findings), [target], { dedupe: options.dedupe !== false });
    const { sourceReview, fileCoverage } = result.stored;
    const completed = results.filter(pass => !pass.done.failed && pass.stored.sourceReview
      && pass.stored.sourceReview.reviewed === pass.stored.sourceReview.files).length;
    const usage = usageOf(results, sourceReview?.model ?? "unknown", undefined, { reviewed: completed, total: passes }, unreported === 0);
    usage.threads.total += unreported;
    usage.threads.unmeasured += unreported;
    const tokens = usage.tokensComplete ? measuredTokens(results) : undefined;
    const failedPass = results.find(pass => pass.done.failed);
    const outcome: ScanOutcome = {
      target: `source:${target}`, roots: [target], threadId: result.threadId, startedAt, completedAt: deps.now().toISOString(), budgetUsd: budget,
      failed: results.every(pass => pass.done.failed), budgetExhausted: results.some(pass => pass.budgetExhausted),
      timedOut: results.some(pass => pass.timedOut), interrupted: interrupt.requested() || results.some(pass => pass.interrupted),
      ...(usage.costComplete ? { costUsd: usage.costUsd } : {}), ...(tokens !== undefined ? { tokens } : {}),
      ...(failedPass?.done.error ? { error: failedPass.done.error } : {}), ...(result.done.reply ? { summary: result.done.reply } : {}),
      ...(multipass ? { passes: { requested: passes, completed, failed: passes - completed }, threadIds: results.map(pass => pass.threadId) } : {}),
      usage,
      ...(sourceReview ? { sourceReview } : {}), ...(fileCoverage ? { fileCoverage } : {}),
      ...(options.allowPartial ? { allowPartial: true } : {}),
      ...reportPolicy,
      ...(known ? { known: { items: known.items, tools: known.tools, onlyNew: options.onlyNew } } : {}),
    };
    const stored = { ...result.stored, findings: merged };
    if (multipass && sourceReview) {
      try { saveAttachedPiReviewGroup(resolved, options, outcome, merged, stored); }
      catch { deps.err("Could not save the combined attached Pi report locally. The engine receipts remain available."); }
    }
    await writeReport(outcome, merged, stored, `0-scan-${outcome.threadId}`, options, { ...deps, scopeHint: undefined });
    const code = scanExitCode(outcome, merged, options.failOn as Parameters<typeof scanExitCode>[2]);
    if (code !== 0) process.exitCode = code;
  } finally {
    await client.dispose();
    if (interrupt.requested()) process.exitCode = interrupt.exitCode();
    interrupt.dispose();
  }
}
