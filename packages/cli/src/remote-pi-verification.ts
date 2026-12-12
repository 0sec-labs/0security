import { createHash } from "node:crypto";
import { MAX_VERIFY_FINDINGS_PER_PROMPT, type VerifyPromptFinding } from "@0/engine/shared";
import { attachedPolicyEnvelopeSchema } from "./remote-batch-plan.js";
import { z } from "zod";

export const REMOTE_PI_VERIFICATION_SESSION = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const REMOTE_PI_VERIFICATION_CAPABILITY = "source-review-verify-advisory-v1";
export const REMOTE_PI_DIRECTORY_VERIFICATION_CAPABILITY = "source-review-verify-directory-v1";
export const REMOTE_PI_INFER_SOURCE_CAPABILITY = "source-review-verify-sole-source-v1";
export const REMOTE_PI_REPOSITORY_PATH_CAPABILITY = "source-review-verify-repository-path-v1";
export const REMOTE_PI_POLICY_VERIFICATION_CAPABILITY = "source-review-verify-policy-v1";

const line = z.number().int().positive();
const path = z.string().min(1).max(1024).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const claim = z.object({
  id: z.string().min(1).max(256),
  title: z.string().max(1024),
  description: z.string().max(12000),
  category: z.string().max(256),
  path: path.optional(),
  startLine: line.optional(),
  endLine: line.optional(),
  impact: z.string().max(4096).optional(),
}).strict();

export function verificationClaimsDigest(findings: readonly VerifyPromptFinding[]): string {
  const normalized = findings.map(finding => claim.parse(finding)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

const policy = z.object({
  finding: z.string().min(1).max(256),
  id: z.string().min(1).max(80),
  rule: z.string().min(1).max(6000),
  appliesTo: z.array(z.string().min(1).max(256)).max(50),
  originalHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
}).strict();
export type RemoteVerificationPolicy = z.infer<typeof policy>;

export function verificationPolicyDigest(policies: readonly RemoteVerificationPolicy[] | undefined): string | undefined {
  if (!policies?.length) return undefined;
  const normalized = policies.map(entry => policy.parse(entry)).sort((a, b) => a.finding < b.finding ? -1 : a.finding > b.finding ? 1 : 0);
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export const remotePiVerificationInput = z.object({
  policies: z.array(policy).min(1).max(MAX_VERIFY_FINDINGS_PER_PROMPT).optional(),
  findings: z.array(claim).min(1).max(MAX_VERIFY_FINDINGS_PER_PROMPT),
  centralPolicyDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  attachedPolicyEnvelope: attachedPolicyEnvelopeSchema.optional(),
  timeoutMs: z.number().int().positive().max(25_000),
  allowDirectorySnapshot: z.literal(true).optional(),
  inferSource: z.literal(true).optional(),
  includeRepositoryPrefix: z.literal(true).optional(),
}).strict().refine(({ findings, inferSource, policies }) => inferSource
  ? !policies && findings.length === 1 && findings[0]?.path === undefined && findings[0]?.startLine === undefined && findings[0]?.endLine === undefined
  : findings.every(finding => finding.path !== undefined), "Verification needs cited files or one uncited finding eligible for source selection."
).refine(({ findings, policies }) => !policies || (
  policies.length === findings.length && new Set(policies.map(entry => entry.finding)).size === policies.length
    && findings.every(finding => finding.category === "policy-violation" && policies.some(entry => entry.finding === finding.id))
), "Policy evidence must match the selected findings.");

export const remotePiVerificationResult = z.object({
  reply: z.string().max(64 * 1024).optional(),
  error: z.string().max(1024).optional(),
  costUsd: z.number().finite().nonnegative().optional(),
  tokens: z.number().int().nonnegative().optional(),
  model: z.string().max(256).optional(),
  budgetExhausted: z.boolean().optional(),
  timedOut: z.boolean().optional(),
  costUnknown: z.literal(true).optional(),
  evidence: z.object({
    head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
    repositoryPrefix: z.string().max(1024).refine(value => value === "" || (
      value.endsWith("/") && !/[:\\\x00-\x1f\x7f]/.test(value)
      && value.slice(0, -1).split("/").every(segment => segment && segment !== "." && segment !== "..")
    )).optional(),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    lines: z.array(z.tuple([path, z.number().int().nonnegative()])).max(MAX_VERIFY_FINDINGS_PER_PROMPT),
    excerpts: z.array(z.tuple([path, z.array(z.tuple([line, line])).max(MAX_VERIFY_FINDINGS_PER_PROMPT)]))
      .max(MAX_VERIFY_FINDINGS_PER_PROMPT).optional(),
  }).strict().refine(evidence => Boolean(evidence.head) !== Boolean(evidence.sourceDigest)
    && (evidence.repositoryPrefix === undefined || Boolean(evidence.head))).optional(),
}).strict().refine(result => !result.reply || (result.evidence && result.costUsd !== undefined && result.tokens !== undefined && !result.costUnknown));
