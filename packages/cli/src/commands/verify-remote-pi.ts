import { z } from "zod";
import type { VerifyPromptFinding } from "@0/engine/shared";
import { attachedPolicyEnvelopeFor, ATTACHED_POLICY_MATCH_CAPABILITY } from "../remote-batch-plan.js";
import type { ConsoleClient } from "../console-client.js";
import { REMOTE_PI_DIRECTORY_VERIFICATION_CAPABILITY, REMOTE_PI_INFER_SOURCE_CAPABILITY, REMOTE_PI_REPOSITORY_PATH_CAPABILITY, REMOTE_PI_VERIFICATION_SESSION, remotePiVerificationInput, remotePiVerificationResult, verificationClaimsDigest, verificationPolicyDigest, type RemoteVerificationPolicy } from "../remote-pi-verification.js";
import type { PiVerificationOutcome } from "./verify-pi.js";

const session = z.object({ session: z.object({ id: REMOTE_PI_VERIFICATION_SESSION }) });
const response = z.object({ verification: remotePiVerificationResult });

function verifiedOutcome(verification: z.infer<typeof remotePiVerificationResult>, budget: number): PiVerificationOutcome {
  const { evidence, ...result } = verification;
  if ((result.costUsd ?? 0) > budget) {
    return { costUsd: result.costUsd, tokens: result.tokens, budgetExhausted: true, error: "Engine verification exceeded the supplied budget." };
  }
  const paths = evidence?.lines.map(([path]) => path);
  if (paths && new Set(paths).size !== paths.length) throw new Error("The engine returned duplicate source paths.");
  return { ...result, ...(evidence ? { evidence: { ...(evidence.head ? { head: evidence.head } : {}), ...(evidence.sourceDigest ? { sourceDigest: evidence.sourceDigest } : {}),
    ...(evidence.repositoryPrefix !== undefined ? { repositoryPrefix: evidence.repositoryPrefix } : {}),
    lines: new Map(evidence.lines), ...(evidence.excerpts ? { excerpts: new Map(evidence.excerpts) } : {}) } } : {}) };
}

async function loadAttachedReceipt(client: ConsoleClient, sessionId: string, signal?: AbortSignal) {
  const status = z.object({ state: z.literal("complete"), verification: remotePiVerificationResult,
    claimsDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(), policyDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    centralPolicyDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(), workspace: z.string().optional() });
  return status.parse(await client.request("GET", `/api/console/saved/${REMOTE_PI_VERIFICATION_SESSION.parse(sessionId)}/source-review/verify-status`, undefined, signal));
}

function matchesVerificationReceipt(
  receipt: Awaited<ReturnType<typeof loadAttachedReceipt>>,
  input: { folder: string; findings: readonly VerifyPromptFinding[]; policies?: readonly RemoteVerificationPolicy[]; centralPolicyDigest?: string },
): boolean {
  return receipt.workspace === input.folder && receipt.claimsDigest === verificationClaimsDigest(input.findings)
    && receipt.policyDigest === verificationPolicyDigest(input.policies)
    && receipt.centralPolicyDigest === input.centralPolicyDigest;
}

export async function recoverAttachedVerification(input: {
  client: ConsoleClient; sessionId: string; folder: string; findings: readonly VerifyPromptFinding[]; policies?: readonly RemoteVerificationPolicy[]; centralPolicyDigest?: string; signal?: AbortSignal;
}): Promise<PiVerificationOutcome & { id?: string }> {
  try {
    const receipt = await loadAttachedReceipt(input.client, input.sessionId, input.signal);
    if (!matchesVerificationReceipt(receipt, input)) {
      return { costUsd: 0, tokens: 0, error: "The retained receipt does not match the selected findings, policy, and engine workspace." };
    }
    return { ...verifiedOutcome(receipt.verification, Infinity), id: input.sessionId };
  } catch {
    return { costUnknown: true, error: `Engine verification receipt unavailable for session ${input.sessionId}.` };
  }
}

export async function verifyOnAttachedPi(input: {
  client: ConsoleClient; folder: string; findings: readonly VerifyPromptFinding[]; policies?: readonly RemoteVerificationPolicy[];
  centralPolicyDigest?: string; attachedPolicyEnvelope?: string; model?: string; provider?: string; reasoning?: string; budget: number; timeoutMs: number; signal?: AbortSignal;
}): Promise<PiVerificationOutcome & { id?: string }> {
  const { client, folder, findings, model, provider, reasoning, budget } = input;
  const duration = Math.max(1, Math.min(2 ** 31 - 1, Math.floor(input.timeoutMs)));
  const deadline = Date.now() + duration;
  const timeout = AbortSignal.timeout(duration);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const timedOut = () => !input.signal?.aborted && (timeout.aborted || Date.now() >= deadline);
  const stopped = () => timedOut() ? { timedOut: true as const, error: "Verification reached its deadline." } : { error: "Verification cancelled." };
  const inferSource = findings.length === 1 && findings[0]?.path === undefined;
  const payload = remotePiVerificationInput.safeParse({ findings, ...(inferSource ? { inferSource: true } : {}), policies: input.policies, centralPolicyDigest: input.centralPolicyDigest, timeoutMs: Math.min(25_000, Math.max(1, Math.floor(input.timeoutMs))) });
  if (!payload.success) return { tokens: 0, costUsd: 0, error: "Engine verification requires bounded findings with cited source paths." };
  let sessionId: string | undefined;
  let route: string | undefined;
  let dispatched = false;
  let allowDirectorySnapshot = false;
  let includeRepositoryPrefix = false;
  const settle = (verification: z.infer<typeof remotePiVerificationResult>): PiVerificationOutcome & { id?: string } => {
    if (verification.evidence?.sourceDigest && !allowDirectorySnapshot) {
      return { costUsd: verification.costUsd, tokens: verification.tokens, id: sessionId,
        error: "The engine returned directory evidence without negotiating support." };
    }
    if (verification.evidence?.repositoryPrefix !== undefined && !includeRepositoryPrefix) {
      return { costUsd: verification.costUsd, tokens: verification.tokens, id: sessionId,
        error: "The engine returned a repository prefix without negotiating support." };
    }
    const result = verifiedOutcome(verification, budget);
    if (!signal.aborted && !timedOut()) return { ...result, id: sessionId };
    const { costUsd, tokens, costUnknown } = result;
    return { costUsd, tokens, costUnknown, id: sessionId, ...stopped() };
  };
  try {
    if (inferSource && !await client.supportsCapability?.(REMOTE_PI_INFER_SOURCE_CAPABILITY)) {
      return { costUsd: 0, tokens: 0, error: "The selected engine cannot infer a committed source file. Pass --source-file." };
    }
    if (input.centralPolicyDigest && !await client.supportsCapability?.(ATTACHED_POLICY_MATCH_CAPABILITY)) {
      return { costUsd: 0, tokens: 0, error: "The selected engine cannot confirm the CLI's signed central policy." };
    }
    allowDirectorySnapshot = Boolean(await client.supportsCapability?.(REMOTE_PI_DIRECTORY_VERIFICATION_CAPABILITY));
    includeRepositoryPrefix = Boolean(await client.supportsCapability?.(REMOTE_PI_REPOSITORY_PATH_CAPABILITY));
    const forwardedPolicy = await attachedPolicyEnvelopeFor(client, input.attachedPolicyEnvelope);
    const runtime = { model, providerId: provider, reasoningEffort: reasoning };
    const { session: { id } } = session.parse(await client.request("POST", "/api/console/sessions",
      { title: "Pinned source verification", runtime, costCeilingUsd: budget }, signal));
    sessionId = id;
    route = `/api/console/sessions/${id}`;
    await client.request("PATCH", `${route}/configuration`, { workspacePath: folder }, signal);
    const remaining = Math.floor(deadline - Date.now());
    if (signal.aborted || remaining <= 0) return { tokens: 0, costUsd: 0, ...stopped() };
    dispatched = true;
    const { verification } = response.parse(await client.request(
      "POST", `${route}/source-review/verify`, { ...payload.data, ...(allowDirectorySnapshot ? { allowDirectorySnapshot: true } : {}), ...(includeRepositoryPrefix ? { includeRepositoryPrefix: true } : {}), ...(forwardedPolicy ? { attachedPolicyEnvelope: forwardedPolicy } : {}), timeoutMs: Math.min(payload.data.timeoutMs, remaining) }, signal,
    ));
    return settle(verification);
  } catch (error) {
    if (dispatched && sessionId) {
      try {
        const status = await loadAttachedReceipt(client, sessionId, AbortSignal.timeout(2000));
        if (matchesVerificationReceipt(status, input)) return settle(status.verification);
      } catch { /* A missing or unsettled receipt never authorizes another inference request. */ }
    }
    return { ...(dispatched ? { costUnknown: true as const, id: sessionId } : { costUsd: 0, tokens: 0 }),
      ...(signal.aborted || timedOut() ? stopped() : { error: dispatched && sessionId ? `Engine verification receipt unavailable for session ${sessionId}.`
        : error instanceof Error ? error.message : String(error) }) };
  } finally {
    if (route && sessionId) {
      try { await client.request("POST", `${route}/delete`, {}, AbortSignal.timeout(2000)); }
      catch { await client.releaseLocalModel?.(sessionId).catch(() => undefined); }
    }
  }
}
