import { SOURCE_KNOWN_CAPABILITY, boundedKnownHints } from "../scan-known.js";
import { parseScannerList } from "@0/engine/shared";
import { z } from "zod";
import type { RepositoryContextMode } from "../scan-pinned-context.js";
import { attachedPolicyEnvelopeFor, ATTACHED_POLICY_MATCH_CAPABILITY, ATTACHED_BATCH_BUDGET_CAPABILITY, ATTACHED_BATCH_CAP_CAPABILITY, ATTACHED_BATCH_MEMBER_CAPABILITY, REMOTE_BATCH_CAPABILITY, REMOTE_BATCH_DIFF_CAPABILITY } from "../remote-batch-plan.js";
import { sourceReviewPathsDigest, verifiedSourceFileCoverage } from "../source-review-selection.js";
import { ConsoleRequestError } from "../console-client.js";
import type { PassContext } from "./scan.js";
import type { runPiSourceScan } from "./scan-pi-source.js";
import { PINNED_PR_DELETIONS_CAPABILITY, REMOTE_PREPASS_CAPABILITY, REMOTE_SCANNERS_CAPABILITY, SCANNER_LEADS_CAPABILITY, SOURCE_REVIEW_DEADLINE_CAPABILITY, attachedCoverageFollowups, tryAttachedSourceReview } from "./scan-remote-source.js";

const session = z.object({ session: z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }) });
const preflight = z.object({ preflight: z.object({
  version: z.literal(1), head: z.string(), base: z.string().optional(), files: z.number().int().positive(),
  model: z.string().min(1).max(256), maximumCostUsd: z.number().finite().positive(),
}) });

export async function supportsAttachedPrDeletionBatches(openClient: PassContext["openClient"]): Promise<boolean> {
  const client = await openClient();
  for (const capability of [REMOTE_BATCH_CAPABILITY, REMOTE_BATCH_DIFF_CAPABILITY, PINNED_PR_DELETIONS_CAPABILITY]) {
    if (!await client.supportsCapability?.(capability)) return false;
  }
  return true;
}

/** The CLI keeps the shared batch ledger. Each inference runs on its explicitly selected engine. */
export function attachedBatchInference(ctx: PassContext, batchId?: string): typeof runPiSourceScan {
  return async ({ source, model, provider, reasoning, budget, timeoutMs, signal, beforeDispatch, context, policies, known, leads }) => {
    if (!source.head) return;
    const client = await ctx.openClient();
    const centralPolicyDigest = ctx.options.centralPolicyDigest;
    const { enginePolicyDigest, engineReportPolicy } = ctx;
    if (centralPolicyDigest && !await client.supportsCapability?.(ATTACHED_POLICY_MATCH_CAPABILITY)) return;
    const forwardedPolicy = await attachedPolicyEnvelopeFor(client, ctx.options.attachedPolicyEnvelope);
    const coverageFollowups = await attachedCoverageFollowups(client, ctx.options, Boolean(policies?.length));
    if (coverageFollowups === undefined || (known && !await client.supportsCapability?.(SOURCE_KNOWN_CAPABILITY))) return;
    const hotspotFollowUp = Boolean(ctx.options.hotspotFollowUp && coverageFollowups);
    const engineBatch = Boolean(ctx.remoteOnly || source.base);
    const supportsBatchIdentity = await client.supportsCapability?.(ATTACHED_BATCH_MEMBER_CAPABILITY);
    const attachedBatchMember = !engineBatch && supportsBatchIdentity;
    const attachedBatchId = batchId && await client.supportsCapability?.(ATTACHED_BATCH_BUDGET_CAPABILITY) ? batchId : undefined;
    if (!await client.supportsCapability?.(engineBatch ? REMOTE_BATCH_CAPABILITY : "source-review-v1")) return;
    if (source.base && !await client.supportsCapability?.(REMOTE_BATCH_DIFF_CAPABILITY)) return;
    const deletedPaths = source.files.filter(file => file.baseRevision).map(file => file.path);
    if (deletedPaths.length && !await client.supportsCapability?.(PINNED_PR_DELETIONS_CAPABILITY)) return;
    const localScanner = !ctx.remoteOnly && Boolean(ctx.options.scanner?.length || ctx.options.rules?.length);
    const scannerLeads = localScanner && ctx.prePass ? { tools: ctx.prePass.tools, leads: [...(leads ?? [])] } : undefined;
    if (scannerLeads && !await client.supportsCapability?.(SCANNER_LEADS_CAPABILITY)) return;
    const engineRules = ctx.engineRulesDigest;
    const enginePrepass = engineBatch && !localScanner && ctx.options.prepass !== "off";
    const remoteScanners = enginePrepass && ctx.remoteOnly && ctx.options.scanner?.length ? parseScannerList(ctx.options.scanner) : undefined;
    if (remoteScanners && !await client.supportsCapability?.(REMOTE_SCANNERS_CAPABILITY)) return;
    if (enginePrepass && !await client.supportsCapability?.(REMOTE_PREPASS_CAPABILITY)) return;
    const repositoryContext: RepositoryContextMode | undefined = ctx.remoteOnly && ctx.options.repoContext
      ? (ctx.options.overview === false ? "threat-model" : "with-overview") : undefined;
    const steering = { ...(known ? { known: boundedKnownHints(known) } : {}), ...(policies?.length ? { policies } : {}), ...(context?.length ? { context } : {}), ...(repositoryContext ? { repositoryContext } : {}) };
    const deadline = Math.min(ctx.deadline, Date.now() + timeoutMs);
    if (signal?.aborted || Date.now() >= deadline) return;
    const timeout = AbortSignal.timeout(Math.min(30_000, Math.max(1, deadline - Date.now())));
    const admissionSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const runtime = { ...(model ? { model } : {}), ...(provider ? { providerId: provider } : {}), ...(reasoning ? { reasoningEffort: reasoning } : {}) };
    const { session: { id } } = session.parse(await client.request("POST", "/api/console/sessions", {
      title: `Scan ${ctx.resolved.label} batch`, runtime, costCeilingUsd: budget,
    }, admissionSignal));
    let retainRelay = false;
    try {
      const path = `/api/console/sessions/${id}`;
      const selection = { head: source.head, ...(source.base ? { base: source.base } : {}), paths: source.files.map(file => file.path), ...(deletedPaths.length ? { deletedPaths } : {}) };
      const remoteBatchPr = engineBatch && ctx.options.skill === "pr-diff-review";
      const refused = (error: string) => ({ error, reviewed: [], findings: [], costUsd: 0 });
      let verdict: z.infer<typeof preflight>;
      try {
        await client.request("PATCH", `${path}/configuration`, { workspacePath: ctx.resolved.folder }, admissionSignal);
        const enforceDeadline = await client.supportsCapability?.(SOURCE_REVIEW_DEADLINE_CAPABILITY);
        const remaining = Math.floor(deadline - Date.now());
        if (remaining <= 0 || admissionSignal.aborted) return { ...refused("The batch stopped before remote preflight."), timedOut: remaining <= 0 };
        verdict = preflight.parse(await client.request("POST", `${path}/source-review/preflight`, { version: 1, ...selection, ...(centralPolicyDigest ? { centralPolicyDigest } : {}), ...(enginePolicyDigest ? { enginePolicyDigest } : {}), ...(engineReportPolicy ? { engineReportPolicy } : {}), ...(forwardedPolicy ? { attachedPolicyEnvelope: forwardedPolicy } : {}), ...(enforceDeadline ? { timeoutMs: Math.min(120_000, remaining) } : {}), ...steering, ...(hotspotFollowUp ? { hotspotFollowUp: true, coverageFollowups } : {}), ...(remoteScanners ? { remoteScanners } : {}), ...(engineRules ? { engineRules } : {}), ...(scannerLeads ? { scannerLeads } : {}), ...(engineBatch ? { remoteBatch: true } : {}), ...(attachedBatchMember ? { attachedBatchMember: true } : {}), ...(attachedBatchId ? { attachedBatchId } : {}), ...(remoteBatchPr ? { remoteBatchPr: true } : {}), ...(enginePrepass ? { remotePrepass: true } : {}) }, admissionSignal));
      } catch (error) {
        return refused(error instanceof ConsoleRequestError && error.status === 403
          ? error.message : "The selected engine did not verify this batch's pinned source and budget.");
      }
      const { head, base, files, maximumCostUsd, model: actualModel } = verdict.preflight;
      if (head !== source.head || base !== source.base || files !== selection.paths.length || maximumCostUsd > budget) {
        return refused("The selected engine did not confirm the requested batch.");
      }
      const engineId = await client.attachedEngineId?.();
      const attachedReview = engineId ? { engineId, sessionId: id, files, pathsDigest: sourceReviewPathsDigest(selection.paths), model: actualModel } : undefined;
      const enforceCap = await client.supportsCapability?.(ATTACHED_BATCH_CAP_CAPABILITY);
      const reservation = !signal?.aborted && Date.now() < deadline && beforeDispatch?.(maximumCostUsd, attachedReview);
      const timedOut = Date.now() >= deadline;
      if (signal?.aborted || timedOut) {
        return { ...refused("The batch stopped before remote dispatch."), timedOut };
      }
      if (!reservation) {
        return { ...refused("The batch could not reserve budget before remote dispatch."), budgetExhausted: true };
      }

      const granted = typeof reservation === "number" ? reservation : budget;
      if (granted < maximumCostUsd || (granted < budget && !enforceCap)) {
        return refused("The engine cannot enforce the amount reserved for this batch.");
      }
      let declined = false;
      retainRelay = true;
      const remote = await tryAttachedSourceReview(client, id, { ...ctx, deadline }, granted, {
        signal, selection, centralPolicyDigest, enginePolicyDigest, engineReportPolicy, attachedPolicyEnvelope: ctx.options.attachedPolicyEnvelope, coverageFollowups, hotspotFollowUp, ...steering, scannerLeads, remoteScanners, engineRules, remoteBatch: engineBatch, attachedBatchMember, attachedBatchId, remoteBatchPr, remoteBatchPrepass: enginePrepass,
        ...(granted < budget ? { inferenceCapUsd: granted } : {}), onDefinitiveIneligible: () => { declined = true; retainRelay = false; },
      });
      if (declined) return refused("The engine declined the pinned batch before inference.");
      if (!remote || remote.costUsd === undefined) {
        return { findings: [], reviewed: [], costUnknown: true, timedOut: remote?.timedOut,
          error: remote?.done.error ?? `The attached batch in session ${id} has no settled receipt.` };
      }
      const receiptModel = remote.stored.sourceReview?.model;
      if (receiptModel !== undefined && receiptModel !== actualModel) {
        return { findings: [], reviewed: [], costUnknown: true, error: "The attached batch receipt does not match the preflight model." };
      }
      retainRelay = false;
      const { inputTokens, outputTokens } = remote.done.usage;
      const input = typeof inputTokens === "number" ? inputTokens : undefined;
      const output = typeof outputTokens === "number" ? outputTokens : undefined;
      const fullyReviewed = !remote.done.failed && !remote.interrupted && remote.stored.sourceReview?.reviewed === selection.paths.length;
      const measuredCoverage = verifiedSourceFileCoverage(remote.stored.fileCoverage, selection.paths, remote.stored.sourceReview?.reviewed, coverageFollowups);
      const unopened = new Set(measuredCoverage?.unopened);
      return {
        findings: fullyReviewed ? remote.stored.findings : [],
        reviewed: fullyReviewed ? selection.paths : measuredCoverage ? selection.paths.filter(path => !unopened.has(path)) : [],
        fileCoverage: measuredCoverage,
        costUsd: remote.costUsd, model: actualModel, inputTokens: input, outputTokens: output,
        ...(input !== undefined && output !== undefined ? { tokens: input + output } : {}),
        policyVerdicts: fullyReviewed ? remote.stored.sourceReview?.policyVerdicts : undefined,
        prepass: remote.stored.sourceReview?.prepass,
        budgetExhausted: remote.budgetExhausted, timedOut: remote.timedOut,
        ...(remote.done.error ? { error: remote.done.error } : {}),
        ...(remote.failure ? { failure: remote.failure } : {}),
      };
    } finally {
      // Only an unsettled dispatch still needs the relay. Keep the engine
      // session and its receipt available for recovery.
      if (!retainRelay) await client.releaseLocalModel?.(id).catch(() => undefined);
    }
  };
}
