import { realpathSync } from "node:fs";
import { PI_VERIFICATION_OUTPUT_LIMIT, verifyOnPi } from "../commands/verify-pi.js";
import { consoleExecutionProfile } from "../console-execution.js";
import { remotePiVerificationInput, remotePiVerificationResult } from "../remote-pi-verification.js";
import { assertRemoteReviewPolicy, boundedConsoleSourceRuntime } from "./console-source-review.js";
import { ConsoleGatewayError, type ConsoleGatewayOptions, type ManagedSession } from "./console-gateway-types.js";

const used = new WeakSet<ManagedSession>();

export async function verifyConsoleSource(managed: ManagedSession, input: unknown, options: ConsoleGatewayOptions, signal: AbortSignal) {
  const request = remotePiVerificationInput.safeParse(input);
  if (!request.success) throw new ConsoleGatewayError("Invalid pinned verification request.", 400);
  const { workspacePath, executionEpoch, runtime, costCeilingUsd, session } = managed;
  const identity = runtime?.connectionIdentity();
  const reasoning = runtime?.reasoningConfiguration()?.effort;
  if (!workspacePath || !runtime || !identity || !costCeilingUsd || costCeilingUsd > (options.sourceReviewCostCapUsd ?? costCeilingUsd)) {
    throw new ConsoleGatewayError("Pinned verification requires an authorized workspace and model budget.", 403);
  }
  assertRemoteReviewPolicy(workspacePath, options);
  const current = () => managed.status === "ready" && managed.runtime === runtime
    && runtime.connectionIdentity() === identity && runtime.reasoningConfiguration()?.effort === reasoning
    && managed.workspacePath === workspacePath && managed.execution.workspacePath === workspacePath
    && managed.executionEpoch === executionEpoch && managed.costCeilingUsd === costCeilingUsd && managed.session === session
    && !managed.turn && !managed.configuration && !managed.pendingConfiguration && !signal.aborted;
  if (!current() || realpathSync.native(workspacePath) !== workspacePath || managed.execution.backend !== "local"
    || managed.execution.status !== "ready" || consoleExecutionProfile(options.homeDir) !== "local"
    || !["review", "audit", "report"].includes(managed.role) || managed.requiresModelRelay || managed.modelRelayId
    || managed.usage.inputTokens || managed.usage.outputTokens || session?.messages.length !== 0
    || managed.sourceReviewAbort || used.has(managed)) {
    throw new ConsoleGatewayError("The engine session is unavailable for pinned verification.", 409);
  }
  const bounded = boundedConsoleSourceRuntime(runtime, undefined, PI_VERIFICATION_OUTPUT_LIMIT);
  const cancellation = new AbortController();
  managed.sourceReviewAbort = cancellation;
  used.add(managed);
  try {
    const result = await verifyOnPi({
      folder: workspacePath, model: bounded.resolvedModel(), provider: bounded.resolvedProvider(), reasoning,
      findings: request.data.findings, budget: costCeilingUsd, timeoutMs: request.data.timeoutMs,
      signal: AbortSignal.any([signal, cancellation.signal]),
    }, () => bounded);
    if (!result) return { costUsd: 0, tokens: 0, error: "The engine could not pin all cited source files." };
    if (!current() || cancellation.signal.aborted) {
      return { costUsd: result.costUsd, tokens: result.tokens, costUnknown: result.costUnknown, error: "Pinned verification was interrupted or the session changed." };
    }
    const { reply, error, costUsd, tokens, model, budgetExhausted, timedOut, costUnknown, evidence } = result;
    return remotePiVerificationResult.parse({ reply, error, costUsd, tokens, model, budgetExhausted, timedOut, costUnknown,
      ...(evidence ? { evidence: { head: evidence.head, lines: [...evidence.lines], excerpts: evidence.excerpts && [...evidence.excerpts] } } : {}) });
  } finally {
    if (managed.sourceReviewAbort === cancellation) managed.sourceReviewAbort = undefined;
  }
}
