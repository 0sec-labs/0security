import { z } from "zod";
import { attachedPolicyEnvelopeFor, ATTACHED_POLICY_MATCH_CAPABILITY } from "../remote-batch-plan.js";
import type { ConsoleClient } from "../console-client.js";
import { REMOTE_PI_FIX_CAPABILITY, remotePiFixInput, remotePiFixReceipt, remotePiFixResult } from "../remote-pi-fix.js";
import { REMOTE_PI_VERIFICATION_SESSION } from "../remote-pi-verification.js";
import type { PiFixInput, PiFixOutcome } from "./fix-pi.js";

const session = z.object({ session: z.object({ id: REMOTE_PI_VERIFICATION_SESSION }) });
const response = z.object({ proposal: remotePiFixResult });

export async function proposeFixOnAttachedPi(
  open: () => Promise<ConsoleClient>, workspace: string, input: PiFixInput & { centralPolicyDigest?: string; attachedPolicyEnvelope?: string },
  head: string, payloadDigest: string, signal: AbortSignal, receiptId?: string,
): Promise<PiFixOutcome> {
  const deadline = Date.now() + input.timeoutMs;
  const failure = { failed: true, timedOut: false, budgetExhausted: false };
  const { finding, model, provider, reasoning, budget, centralPolicyDigest } = input;
  const payload = remotePiFixInput.safeParse({
    head, payloadDigest, centralPolicyDigest, timeoutMs: Math.max(1, Math.min(25_000, Math.floor(input.timeoutMs))),
    finding: {
      id: finding.id, title: finding.title.slice(0, 300), description: finding.description.slice(0, 2500),
      severity: finding.severity, category: finding.category, path: finding.path,
      startLine: finding.startLine, endLine: finding.endLine, fixExplanation: finding.fixExplanation?.slice(0, 600),
    },
    includeFile: input.includeFile ?? [], policy: input.policy,
  });
  const unspent = { ...failure, costUsd: 0, tokens: 0 };
  if (!payload.success) return { ...unspent, error: "The engine requires a bounded remediation request with a tracked source path." };
  let client: ConsoleClient | undefined;
  let id: string | undefined;
  let route: string | undefined;
  let dispatched = false;
  const recover = async (connection: ConsoleClient, receipt: string, cancellation: AbortSignal): Promise<PiFixOutcome> => {
    const saved = remotePiFixReceipt.parse(await connection.request("GET",
      `/api/console/saved/${REMOTE_PI_VERIFICATION_SESSION.parse(receipt)}/source-review/fix-status`, undefined, cancellation));
    if (saved.workspace !== workspace || saved.findingId !== finding.id || saved.head !== head || saved.payloadDigest !== payloadDigest
      || saved.centralPolicyDigest !== centralPolicyDigest) {
      return { ...(dispatched ? { ...failure, costUnknown: true as const } : unspent),
        error: "The retained remediation receipt does not match this finding, pinned workspace, and central policy." };
    }
    return saved.proposal;
  };
  try {
    client = await open();
    if (receiptId) {
      return await recover(client, receiptId, signal).catch(() => ({
        ...failure, costUnknown: true, error: `Engine remediation receipt unavailable for session ${receiptId}.`,
      }));
    }
    if (!await client.supportsCapability?.(REMOTE_PI_FIX_CAPABILITY)) {
      return { ...unspent, error: "The selected engine lacks pinned source remediation support." };
    }
    if (centralPolicyDigest && !await client.supportsCapability?.(ATTACHED_POLICY_MATCH_CAPABILITY)) {
      return { ...unspent, error: "The selected engine cannot confirm the CLI's signed central policy." };
    }
    const forwardedPolicy = await attachedPolicyEnvelopeFor(client, input.attachedPolicyEnvelope);
    const created = await client.request("POST", "/api/console/sessions", {
      title: "Pinned source remediation", runtime: { model, providerId: provider, reasoningEffort: reasoning }, costCeilingUsd: budget,
    }, signal);
    id = session.parse(created).session.id;
    route = `/api/console/sessions/${id}`;
    await client.request("PATCH", `${route}/configuration`, { workspacePath: workspace }, signal);
    if (signal.aborted) return { ...unspent, error: "Remediation cancelled." };
    const remaining = Math.floor(deadline - Date.now());
    if (remaining <= 0) return { ...unspent, timedOut: true, error: "The remediation deadline expired before dispatch." };
    dispatched = true;
    return response.parse(await client.request("POST", `${route}/source-review/fix-proposal`, {
      ...payload.data, ...(forwardedPolicy ? { attachedPolicyEnvelope: forwardedPolicy } : {}), timeoutMs: Math.min(payload.data.timeoutMs, remaining),
    }, signal)).proposal;
  } catch (error) {
    if (dispatched && id && client) {
      try { return await recover(client, id, AbortSignal.timeout(2000)); }
      catch { /* A missing receipt never authorizes another proposal request. */ }
    }
    if (dispatched) return { ...failure, costUnknown: true, error: `Engine remediation response unavailable for session ${id}.` };
    return { ...unspent, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (route) await client?.request("POST", `${route}/delete`, {}, AbortSignal.timeout(2000)).catch(() => undefined);
    try { await client?.dispose(); }
    catch { /* A transport cleanup error cannot replace the proposal or its accounting. */ }
  }
}
