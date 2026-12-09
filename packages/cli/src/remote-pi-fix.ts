import { attachedPolicyEnvelopeSchema } from "./remote-batch-plan.js";
import { z } from "zod";

export const REMOTE_PI_FIX_CAPABILITY = "source-review-fix-proposal-v1";
const head = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const path = z.string().min(1).max(300);

export const remotePiFixInput = z.object({
  head, payloadDigest: digest, centralPolicyDigest: digest.optional(), attachedPolicyEnvelope: attachedPolicyEnvelopeSchema.optional(), timeoutMs: z.number().int().positive().max(25_000),
  finding: z.object({
    id: z.string().min(1).max(256), title: z.string().max(300), description: z.string().max(2500),
    severity: z.string().max(40), category: z.string().max(256), path,
    startLine: z.number().int().positive().optional(), endLine: z.number().int().positive().optional(),
    fixExplanation: z.string().max(600).optional(),
  }).strict(),
  includeFile: z.array(path).max(2),
  policy: z.record(z.string(), z.unknown()).optional(),
}).strict();

export const remotePiFixResult = z.object({
  failed: z.boolean(), budgetExhausted: z.boolean(), timedOut: z.boolean(),
  costUsd: z.number().finite().nonnegative().optional(), tokens: z.number().int().nonnegative().optional(),
  costUnknown: z.literal(true).optional(), error: z.string().max(1024).optional(), reply: z.string().max(400).optional(),
  sourceHead: head.optional(),
  proposal: z.object({ payloadDigest: digest, output: z.string().max(48 * 1024) }).strict().optional(),
}).strict();

export const remotePiFixReceipt = z.object({
  state: z.literal("complete"),
  workspace: z.string(), findingId: z.string(), head, payloadDigest: digest, centralPolicyDigest: digest.optional(), proposal: remotePiFixResult,
});
