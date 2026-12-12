import { applyEngineSourcePolicy } from "./console-source-central-policy.js";
import { createHash } from "node:crypto";
import { osecDB } from "@0/engine/storage";
import { realpathSync } from "node:fs";
import { PI_VERIFICATION_OUTPUT_LIMIT, verifyOnPi } from "../commands/verify-pi.js";
import { consoleExecutionProfile } from "../console-execution.js";
import { remotePiVerificationInput, remotePiVerificationResult, verificationClaimsDigest, verificationPolicyDigest } from "../remote-pi-verification.js";
import { assertRemoteReviewPolicy, boundedAttachedSourceRuntime } from "./console-source-review.js";
import { ConsoleGatewayError, type ConsoleGatewayOptions, type ManagedSession } from "./console-gateway-types.js";

function receiptId(sessionId: string): string {
  return "pi-verification-" + createHash("sha256").update(sessionId).digest("hex");
}

export function readConsoleSourceVerification(dbPath: string | undefined, sessionId: string) {
  const db = new osecDB(dbPath);
  try {
    const row = db.getScan(receiptId(sessionId));
    if (!row) throw new ConsoleGatewayError("No pinned verification has been accepted.", 404);
    const summary = typeof row.summary === "string" ? JSON.parse(row.summary) : undefined;
    const parsed = remotePiVerificationResult.safeParse(summary?.verification);
    return parsed.success ? { state: "complete" as const, verification: parsed.data,
      ...(typeof summary.claimsDigest === "string" ? { claimsDigest: summary.claimsDigest, workspace: summary.workspace } : {}),
      ...(typeof summary.centralPolicyDigest === "string" ? { centralPolicyDigest: summary.centralPolicyDigest } : {}),
      ...(typeof summary.policyDigest === "string" ? { policyDigest: summary.policyDigest } : {}) } : { state: "unresolved" as const };
  } finally { db.close(); }
}

export async function verifyConsoleSource(managed: ManagedSession, input: unknown, options: ConsoleGatewayOptions, signal: AbortSignal) {
  const started = Date.now();
  const request = remotePiVerificationInput.safeParse(input);
  if (!request.success) throw new ConsoleGatewayError("Invalid pinned verification request.", 400);
  const { workspacePath, executionEpoch, runtime, costCeilingUsd, session } = managed;
  const identity = runtime?.connectionIdentity();
  const reasoning = runtime?.reasoningConfiguration()?.effort;
  const relayId = managed.modelRelayId;
  if (!workspacePath || !runtime || !identity || !costCeilingUsd) {
    throw new ConsoleGatewayError("Pinned verification requires an authorized workspace and model budget.", 403);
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
    || managed.usage.inputTokens || managed.usage.outputTokens || session?.messages.length !== 0
    || managed.sourceReviewAbort) {
    throw new ConsoleGatewayError("The engine session is unavailable for pinned verification.", 409);
  }
  const engineCap = options.sourceReviewCostCapUsd;
  if (engineCap !== undefined && costCeilingUsd > engineCap) {
    return { tokens: 0, costUsd: 0, error: `The requested verification budget exceeds the engine's $${engineCap} review limit.` };
  }
  const bounded = boundedAttachedSourceRuntime(managed, runtime, options, PI_VERIFICATION_OUTPUT_LIMIT);
  const { budget, timeoutMs: capMs } = await applyEngineSourcePolicy({
    workspacePath, runtime: bounded, skill: "verify", expectedPolicyDigest: request.data.centralPolicyDigest, attachedPolicyEnvelope: request.data.attachedPolicyEnvelope, budget: costCeilingUsd, timeoutMs: request.data.timeoutMs, options,
  });
  if (!current() || managed.sourceReviewAbort || realpathSync.native(workspacePath) !== workspacePath) throw new ConsoleGatewayError("The engine session is unavailable for pinned verification.", 409);
  const deadline = started + capMs;
  if (Date.now() >= deadline) return { tokens: 0, costUsd: 0, timedOut: true, error: "The verification deadline expired before admission." };
  const id = receiptId(managed.savedId ?? managed.id);
  const db = new osecDB(options.dbPath);
  const cancellation = new AbortController();
  try {
    db.transaction(() => {
      if (db.getScan(id)) throw new ConsoleGatewayError("The engine session already accepted pinned verification.", 409);
      db.createScan({ target: `source:${workspacePath}`, depth: "default", format: "json", runtime: "api" }, id);
    });
  } catch (error) {
    db.close();
    throw error;
  }
  managed.sourceReviewAbort = cancellation;
  const policyDigest = verificationPolicyDigest(request.data.policies);
  const finish = (value: unknown) => {
    const verification = remotePiVerificationResult.parse(value);
    db.completeScan(id, { source: "pi-pinned-verification", claimsDigest: verificationClaimsDigest(request.data.findings), workspace: workspacePath, ...(policyDigest ? { policyDigest } : {}),
      ...(request.data.centralPolicyDigest ? { centralPolicyDigest: request.data.centralPolicyDigest } : {}), verification });
    return verification;
  };
  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return finish({ tokens: 0, costUsd: 0, timedOut: true, error: "The verification deadline expired before inference." });
    const result = await verifyOnPi({
      folder: workspacePath, model: bounded.resolvedModel(), provider: bounded.resolvedProvider(), reasoning,
      allowDirectorySnapshot: request.data.allowDirectorySnapshot, inferSource: request.data.inferSource, findings: request.data.findings, policies: request.data.policies, budget, timeoutMs: remaining,
      signal: AbortSignal.any([signal, cancellation.signal]),
    }, () => bounded);
    if (!current() || cancellation.signal.aborted) {
      const usage = result ? { costUsd: result.costUsd, tokens: result.tokens, costUnknown: result.costUnknown } : { costUsd: 0, tokens: 0 };
      return finish({ ...usage, error: "Pinned verification was interrupted or the session changed." });
    }
    if (!result) return finish(Date.now() >= deadline
      ? { costUsd: 0, tokens: 0, timedOut: true, error: "The verification deadline expired during source preparation." }
      : { costUsd: 0, tokens: 0, error: request.data.inferSource ? "The engine could not pin a sole committed source file. Pass --source-file." : "The engine could not pin all cited source files." });
    const { reply, error, costUsd, tokens, model, budgetExhausted, timedOut, costUnknown, evidence } = result;
    return finish({ reply, error, costUsd, tokens, model, budgetExhausted, timedOut, costUnknown,
      ...(evidence ? { evidence: { head: evidence.head, sourceDigest: evidence.sourceDigest, ...(request.data.includeRepositoryPrefix && evidence.head ? { repositoryPrefix: evidence.repositoryPrefix } : {}), lines: [...evidence.lines], excerpts: evidence.excerpts && [...evidence.excerpts] } } : {}) });
  } finally {
    db.close();
    if (managed.sourceReviewAbort === cancellation) managed.sourceReviewAbort = undefined;
  }
}
