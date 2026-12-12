import { MAX_CENTRAL_BUNDLE_BYTES } from "./central-policy/bundle.js";
import type { ConsoleClient } from "./console-client.js";
import { UNIT_KINDS } from "@0/engine";
import { SCANNERS } from "@0/engine/shared";
import { SEVERITIES } from "./central-policy/schema.js";
import { z } from "zod";

export const ENGINE_RULES_CAPABILITY = "source-review-engine-rules-v1";
export const engineRulesDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const ATTACHED_POLICY_BUNDLE_CAPABILITY = "source-review-central-policy-bundle-v1";
export const attachedPolicyEnvelopeSchema = z.string().min(1).max(MAX_CENTRAL_BUNDLE_BYTES);

export async function attachedPolicyEnvelopeFor(client: ConsoleClient, envelope?: string): Promise<string | undefined> {
  return envelope && await client.supportsCapability?.(ATTACHED_POLICY_BUNDLE_CAPABILITY) ? envelope : undefined;
}

export const ATTACHED_POLICY_MATCH_CAPABILITY = "source-review-central-policy-match-v1";
export const ENGINE_BATCH_POLICY_CAPABILITY = "source-review-engine-batch-policy-v1";
export const ENGINE_BATCH_REPORT_POLICY_CAPABILITY = "source-review-engine-batch-report-policy-v1";
export const engineReportPolicy = z.object({ failOn: z.enum(SEVERITIES).optional(), labelScope: z.literal(true).optional() }).strict();
export type EngineReportPolicy = z.infer<typeof engineReportPolicy>;
export const ATTACHED_BATCH_BUDGET_CAPABILITY = "source-review-shared-batch-budget-v1";
export const ATTACHED_BATCH_MEMBER_CAPABILITY = "source-review-batch-member-v1";
export const ATTACHED_BATCH_CAP_CAPABILITY = "source-review-batch-cap-v1";
export const REMOTE_EMPTY_PR_PLAN_CAPABILITY = "source-review-remote-empty-pr-plan-v1";
export const REMOTE_BATCH_PARTIAL_PR_CAPABILITY = "source-review-remote-batch-partial-pr-v1";
export const REMOTE_BATCH_PR_DELETIONS_CAPABILITY = "source-review-remote-batch-pr-deletions-v1";
export const REMOTE_BATCH_DIFF_CAPABILITY = "source-review-remote-batch-diff-v1";
export const REMOTE_BATCH_FILES_CAPABILITY = "source-review-remote-batch-files-v1";
export const REMOTE_BATCH_CAPABILITY = "source-review-remote-batches-v1";
export const attachedBatchId = z.string().regex(/^scan-[a-f0-9]{8}$/);
const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const remoteBatchDiff = z.object({ ref: z.string().min(1).max(256).regex(/^[A-Za-z0-9_@.][A-Za-z0-9_@.\/^~{}+\-]*$/), pr: z.boolean(), includeDeletions: z.literal(true).optional() }).strict()
  .refine(diff => !diff.includeDeletions || diff.pr);
const planPaths = z.array(z.string().min(1).max(256).refine(path => !/[\\\x00-\x1f\x7f]/.test(path) && !/^[A-Za-z]:/.test(path)
    && path.split("/").every(segment => segment && segment !== "." && segment !== ".."))).min(1).max(5000)
    .refine(files => new Set(files).size === files.length);
export const remoteBatchPlanInput = z.object({
  version: z.literal(1),
  mode: z.enum(["auto", "on", "inspect"]),
  batchSize: z.number().int().min(1).max(100),
  diff: remoteBatchDiff.optional(),
  engineRules: z.literal(true).optional(),
  sharedBatchBudget: z.literal(true).optional(),
  bindEnginePolicy: z.literal(true).optional(),
  acceptEngineReportPolicy: z.literal(true).optional(),
  allowStandalonePartialPr: z.literal(true).optional(),
  allowPartialPr: z.literal(true).optional(),
  reportEmptyPr: z.literal(true).optional(),
  files: planPaths.optional(),
}).strict().refine(input => !(input.files && input.diff))
  .refine(input => !input.allowStandalonePartialPr || (input.mode === "auto" && input.diff?.pr && !input.allowPartialPr))
  .refine(input => !input.allowPartialPr || input.diff?.pr)
  .refine(input => !input.reportEmptyPr || input.allowPartialPr)
  .refine(input => input.mode !== "inspect" || input.reportEmptyPr);

const unit = z.object({
  id: z.string().min(1).max(256),
  kind: z.enum(UNIT_KINDS),
  path: z.string().min(1).max(1024),
  startLine: z.number().int().positive().optional(),
  name: z.string().max(1024).optional(),
  diff: remoteBatchDiff.optional(),
  files: z.array(z.string().min(1).max(256)).min(1).max(40).optional(),
}).strict();
const batch = z.object({
  index: z.number().int().nonnegative(),
  units: z.array(unit).min(1).max(1000),
  module: z.string().max(1024).optional(),
}).strict();

export const emptyRemotePrCoverage = z.object({
    inScope: z.number().int().positive().safe(), opened: z.literal(0),
    unopened: z.array(z.string().min(1).max(4096)).max(100),
    unopenedCount: z.number().int().positive().safe(),
    rounds: z.object({ allowed: z.literal(0), used: z.literal(0) }).strict(),
  }).strict().refine(coverage => coverage.inScope === coverage.unopenedCount
    && coverage.unopened.length === Math.min(coverage.inScope, 100)
    && new Set(coverage.unopened).size === coverage.unopened.length);

export const remoteBatchPlan = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("single") }).strict(),
  z.object({ mode: z.literal("empty"), head: revision, base: revision, fileCoverage: emptyRemotePrCoverage.optional() }).strict(),
  z.object({
    mode: z.literal("batched"), head: revision, base: revision.optional(), engineRulesDigest: engineRulesDigest.optional(),
    enginePolicyDigest: engineRulesDigest.optional(),
    engineReportPolicy: engineReportPolicy.optional(),
    deletedPaths: z.array(z.string().min(1).max(256)).min(1).max(5000).refine(paths => new Set(paths).size === paths.length).optional(),
    omittedPaths: planPaths.optional(),
    summary: z.string().max(4096), batches: z.array(batch).min(1).max(500),
  }).strict(),
]);

export const remoteBatchTriageInput = z.object({
  selection: remoteBatchPlanInput,
  attachedBatchId: attachedBatchId.optional(),
  centralPolicyDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  enginePolicyDigest: engineRulesDigest.optional(),
  engineReportPolicy: engineReportPolicy.optional(),
  attachedPolicyEnvelope: attachedPolicyEnvelopeSchema.optional(),
  head: revision,
  base: revision.optional(),
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/).optional(),
  unitIds: z.array(z.string().min(1).max(256)).min(1).max(5000).refine(ids => new Set(ids).size === ids.length).optional(),
  budgetUsd: z.number().finite().positive(),
  min: z.number().int().min(0).max(3),
  skipHighRisk: z.boolean(),
  prepass: z.object({
    scanners: z.array(z.string().refine(id => SCANNERS.some(scanner => scanner.id === id))).min(1).max(SCANNERS.length)
      .refine(ids => new Set(ids).size === ids.length).optional(),
    engineRulesDigest: engineRulesDigest.optional(),
  }).strict().optional(),
}).strict();

export const REMOTE_BATCH_TRIAGE_MODEL_CAPABILITY = "source-review-remote-batch-triage-model-v1";
export const REMOTE_BATCH_TRIAGE_PREPASS_CAPABILITY = "source-review-remote-batch-triage-prepass-v1";
export const REMOTE_BATCH_TRIAGE_CAPABILITY = "source-review-remote-batch-triage-v1";

const triageUsage = { spentUsd: z.number().finite().nonnegative(), calls: z.number().int().nonnegative() };
export const remoteBatchTriageResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(false), reason: z.string(), usageUnconfirmed: z.literal(true).optional(), ...triageUsage }),
  z.object({
    ok: z.literal(true), budgetStopped: z.boolean(), ...triageUsage,
    decisions: z.array(z.object({
      unitId: z.string(), kind: z.enum(UNIT_KINDS), path: z.string(), startLine: z.number().int().positive().optional(),
      score: z.number().int().min(0).max(3).optional(), model: z.string(), skipped: z.boolean(),
      kept: z.enum(["high-risk kind", "pre-pass lead", "not scored", "path not readable"]).optional(),
    })),
  }),
]);
