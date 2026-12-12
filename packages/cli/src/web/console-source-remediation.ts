import { applyEngineSourcePolicy } from "./console-source-central-policy.js";
import { mergeFixPolicy } from "../central-policy/fix-policy.js";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { osecDB } from "@0/engine/storage";
import type { FixPolicy } from "@0/engine/shared";
import { proposePiFix } from "../commands/fix-pi.js";
import { defaultFixDeps } from "../commands/fix.js";
import { consoleExecutionProfile } from "../console-execution.js";
import { remotePiFixInput, remotePiFixReceipt, remotePiFixResult } from "../remote-pi-fix.js";
import { assertRemoteReviewPolicy, boundedAttachedSourceRuntime } from "./console-source-review.js";
import { ConsoleGatewayError, type ConsoleGatewayOptions, type ManagedSession } from "./console-gateway-types.js";

function receiptId(sessionId: string): string {
  return "pi-remediation-" + createHash("sha256").update(sessionId).digest("hex");
}

export function readConsoleSourceFix(dbPath: string | undefined, sessionId: string) {
  const db = new osecDB(dbPath);
  try {
    const row = db.getScan(receiptId(sessionId));
    if (!row) throw new ConsoleGatewayError("No pinned remediation has been accepted.", 404);
    const summary = typeof row.summary === "string" ? JSON.parse(row.summary) : undefined;
    const receipt = remotePiFixReceipt.safeParse(summary);
    return receipt.success ? receipt.data : { state: "unresolved" as const };
  } finally { db.close(); }
}

export async function proposeConsoleSourceFix(managed: ManagedSession, input: unknown, options: ConsoleGatewayOptions, signal: AbortSignal) {
  const started = Date.now();
  const request = remotePiFixInput.safeParse(input);
  if (!request.success) throw new ConsoleGatewayError("Invalid pinned remediation proposal request.", 400);
  const { workspacePath, executionEpoch, runtime, costCeilingUsd, session } = managed;
  const identity = runtime?.connectionIdentity();
  const reasoning = runtime?.reasoningConfiguration()?.effort;
  const relayId = managed.modelRelayId;
  if (!workspacePath || !runtime || !identity || !costCeilingUsd) {
    throw new ConsoleGatewayError("Pinned remediation requires an authorized workspace and model budget.", 403);
  }
  assertRemoteReviewPolicy(workspacePath, options);
  const current = () => managed.status === "ready" && managed.runtime === runtime
    && runtime.connectionIdentity() === identity && runtime.reasoningConfiguration()?.effort === reasoning
    && managed.workspacePath === workspacePath && managed.execution.workspacePath === workspacePath
    && managed.modelRelayId === relayId
    && managed.executionEpoch === executionEpoch && managed.costCeilingUsd === costCeilingUsd && managed.session === session
    && !managed.turn && !managed.configuration && !managed.pendingConfiguration && !signal.aborted;
  if (!current() || realpathSync.native(workspacePath) !== workspacePath || managed.execution.backend !== "local"
    || managed.execution.status !== "ready" || consoleExecutionProfile(options.homeDir) !== "local"
    || !["review", "audit", "report"].includes(managed.role) || (managed.requiresModelRelay && !relayId)
    || managed.usage.inputTokens || managed.usage.outputTokens || session?.messages.length !== 0 || managed.sourceReviewAbort) {
    throw new ConsoleGatewayError("The engine session is unavailable for pinned remediation.", 409);
  }
  const engineCap = options.sourceReviewCostCapUsd;
  if (engineCap !== undefined && costCeilingUsd > engineCap) {
    return { failed: true, timedOut: false, budgetExhausted: false, tokens: 0, costUsd: 0,
      error: `The requested remediation budget exceeds the engine's $${engineCap} review limit.` };
  }
  const bounded = boundedAttachedSourceRuntime(managed, runtime, options);
  const { budget, timeoutMs: capMs, fixPolicy } = await applyEngineSourcePolicy({
    workspacePath, runtime: bounded, command: "fix", skill: "fix", expectedPolicyDigest: request.data.centralPolicyDigest, attachedPolicyEnvelope: request.data.attachedPolicyEnvelope, budget: costCeilingUsd, timeoutMs: request.data.timeoutMs, options,
  });
  if (!current() || managed.sourceReviewAbort || realpathSync.native(workspacePath) !== workspacePath) throw new ConsoleGatewayError("The engine session is unavailable for pinned remediation.", 409);
  const policy = request.data.policy as FixPolicy | undefined;
  if (fixPolicy && !isDeepStrictEqual(policy, fixPolicy) && !isDeepStrictEqual(mergeFixPolicy(policy, fixPolicy).policy, policy)) {
    throw new ConsoleGatewayError("The pinned remediation request must include the engine's central fix guidance.", 403);
  }
  const deadline = started + capMs;
  if (Date.now() >= deadline) return { failed: true, budgetExhausted: false, tokens: 0, costUsd: 0, timedOut: true, error: "The remediation deadline expired before admission." };
  const id = receiptId(managed.savedId ?? managed.id);
  const db = new osecDB(options.dbPath);
  const cancellation = new AbortController();
  try {
    db.transaction(() => {
      if (db.getScan(id)) throw new ConsoleGatewayError("The engine session already accepted pinned remediation.", 409);
      db.createScan({ target: `source:${workspacePath}`, depth: "default", format: "json", runtime: "api" }, id);
    });
  } catch (error) { db.close(); throw error; }
  managed.sourceReviewAbort = cancellation;
  try {
    const { finding, head, payloadDigest, includeFile } = request.data;
    const remaining = deadline - Date.now();
    const result = remaining > 0 ? await proposePiFix({
      folder: workspacePath, finding: { ...finding, fingerprint: finding.id }, includeFile, policy,
      expectedHead: head, expectedPayloadDigest: payloadDigest, preview: true, git: defaultFixDeps.git,
      model: bounded.resolvedModel(), provider: bounded.resolvedProvider(), reasoning,
      budget, timeoutMs: remaining, signal: AbortSignal.any([signal, cancellation.signal]),
    }, () => bounded) : { failed: true, budgetExhausted: false, timedOut: true, costUsd: 0, tokens: 0,
      error: "The remediation deadline expired before inference." };
    const proposal = remotePiFixResult.parse(current() && !cancellation.signal.aborted ? result : {
      failed: true, timedOut: result.timedOut, budgetExhausted: result.budgetExhausted,
      costUsd: result.costUsd, tokens: result.tokens, costUnknown: result.costUnknown,
      error: "Pinned remediation was interrupted or the session changed.",
    });
    db.completeScan(id, { source: "pi-pinned-remediation", state: "complete", workspace: workspacePath,
      findingId: finding.id, head, payloadDigest,
      ...(request.data.centralPolicyDigest ? { centralPolicyDigest: request.data.centralPolicyDigest } : {}), proposal });
    return proposal;
  } finally {
    db.close();
    if (managed.sourceReviewAbort === cancellation) managed.sourceReviewAbort = undefined;
  }
}
