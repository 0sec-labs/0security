import { createHash } from "node:crypto";
import { MAX_VERIFY_FINDINGS_PER_PROMPT, type VerifyPromptFinding } from "@0/engine/shared";
import { z } from "zod";

export const REMOTE_PI_VERIFICATION_SESSION = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const REMOTE_PI_VERIFICATION_CAPABILITY = "source-review-verify-advisory-v1";

const line = z.number().int().positive();
const path = z.string().min(1).max(1024).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const claim = z.object({
  id: z.string().min(1).max(256),
  title: z.string().max(1024),
  description: z.string().max(12000),
  category: z.string().max(256),
  path,
  startLine: line.optional(),
  endLine: line.optional(),
  impact: z.string().max(4096).optional(),
}).strict();

export function verificationClaimsDigest(findings: readonly VerifyPromptFinding[]): string {
  const normalized = findings.map(finding => claim.parse(finding)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export const remotePiVerificationInput = z.object({
  findings: z.array(claim).min(1).max(MAX_VERIFY_FINDINGS_PER_PROMPT),
  timeoutMs: z.number().int().positive().max(25_000),
}).strict();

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
    head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    lines: z.array(z.tuple([path, z.number().int().nonnegative()])).max(MAX_VERIFY_FINDINGS_PER_PROMPT),
    excerpts: z.array(z.tuple([path, z.array(z.tuple([line, line])).max(MAX_VERIFY_FINDINGS_PER_PROMPT)]))
      .max(MAX_VERIFY_FINDINGS_PER_PROMPT).optional(),
  }).strict().optional(),
}).strict().refine(result => !result.reply || (result.evidence && result.costUsd !== undefined && result.tokens !== undefined && !result.costUnknown));
