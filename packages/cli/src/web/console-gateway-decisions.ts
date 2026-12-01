import { ConsoleGatewayError, type GatewayHost, type ManagedSession, type PendingDecision } from "./console-gateway-types.js";
import { parseDecisionResponse, validOperatorAnswer } from "./console-gateway-input.js";
import type { ConsoleSessionConfig } from "@0/engine";
import type { DesktopConsoleDecision, DesktopConsoleDecisionResponse, DesktopConsoleSession } from "@0/engine/shared";

export function decisionCallbacks(host: GatewayHost, managed: ManagedSession): Pick<ConsoleSessionConfig, "approveTool" | "askOperator"> {
  return {
    approveTool: async (call, risk) => (await host.requestDecision(managed, { kind: "tool", title: "Confirm tool action", detail: "Standard mode requires explicit confirmation before this action runs. Risk classification is advisory, never an authorization bypass.", call: host.withCallId(call), ...(risk ? { risk } : {}) }, managed.turnOwner ?? "session", managed.abort?.signal, undefined, call.name !== "mcp_tools_approve")).approve,
    askOperator: async (request) => {
      const response = await host.requestDecision(managed, { kind: "operator-question", title: "Operator input requested", detail: "Answering provides information only; it authorizes no tool.", questions: request.questions.map((question) => ({ ...question, allowCustom: question.allowCustom || !question.options?.length, options: question.options?.map((option) => ({ label: option.label, ...(option.description ? { description: option.description } : {}), ...(option.recommended ? { recommended: true } : {}) })) })) }, managed.turnOwner ?? "session", managed.abort?.signal, (response) => !response.approve || validOperatorAnswer(request, response) !== null);
      return validOperatorAnswer(request, response);
    },
  };
}

export function requestDecision(host: GatewayHost, managed: ManagedSession, input: Omit<DesktopConsoleDecision, "id" | "context" | "ownerId">, ownerId: string, signal?: AbortSignal, validate?: PendingDecision["validate"], modeBasedToolApproval = false): Promise<DesktopConsoleDecisionResponse> {
  if (managed.status === "closed" || signal?.aborted) return Promise.resolve({ approve: false });
  // A worker may have requested Standard approval just before the policy ack.
  if (modeBasedToolApproval && host.canApproveModeDecision(managed, ownerId, signal)) return Promise.resolve({ approve: true });
  const deferred = Promise.withResolvers<DesktopConsoleDecisionResponse>();
  const decision: DesktopConsoleDecision = { ...input, id: host.createId(), ownerId, context: { role: managed.role, autonomyMode: "changes" } };
  const onAbort = () => { const pending = managed.pending.get(decision.id); if (!pending) return; managed.pending.delete(decision.id); pending.resolve({ approve: false }); host.emit(managed, { type: "decision-resolved", decisionId: decision.id, approved: false }); host.refreshStatus(managed); };
  managed.pending.set(decision.id, { decision, modeBasedToolApproval, signal, ...(validate ? { validate } : {}), resolve: (response) => { signal?.removeEventListener("abort", onAbort); deferred.resolve(response); } });
  signal?.addEventListener("abort", onAbort, { once: true }); managed.status = "waiting"; host.emitSession(managed); host.emit(managed, { type: "decision", decision });
  return deferred.promise;
}

export function canApproveModeDecision(host: GatewayHost, managed: ManagedSession, ownerId: string | undefined, signal?: AbortSignal): boolean {
  return managed.autonomyConfirmedRevision === managed.autonomyRevision && managed.session?.approvals !== "ask" && managed.status !== "closed" && !managed.cancellation && !managed.forceStopBlocked && !managed.abort?.signal.aborted && !signal?.aborted && ownerId === (managed.turnOwner ?? "session") && !managed.pendingConfiguration;
}

export function approveModeDecisions(host: GatewayHost, managed: ManagedSession): void {
  for (const [id, pending] of managed.pending) {
    if (!pending.modeBasedToolApproval || !host.canApproveModeDecision(managed, pending.decision.ownerId, pending.signal)) continue;
    managed.pending.delete(id);
    pending.resolve({ approve: true });
    host.emit(managed, { type: "decision-resolved", decisionId: id, approved: true });
  }
  host.refreshStatus(managed);
}

export function denyDecisions(host: GatewayHost, managed: ManagedSession, ownerId?: string): void {
  for (const [id, pending] of managed.pending) if (ownerId === undefined || pending.decision.ownerId === ownerId) { managed.pending.delete(id); pending.resolve({ approve: false }); host.emit(managed, { type: "decision-resolved", decisionId: id, approved: false }); }
}

export function resolveDecision(host: GatewayHost, id: string, decisionId: string, raw: unknown): DesktopConsoleSession {
  const managed = host.requireOpen(id); const pending = managed.pending.get(decisionId);
  if (!pending) throw new ConsoleGatewayError("Approval request is no longer pending.", 404);
  const response = parseDecisionResponse(raw);
  if (response.approve && pending.validate && !pending.validate(response)) throw new ConsoleGatewayError("The answer does not satisfy the pending request.", 400);
  managed.pending.delete(decisionId); pending.resolve(response);
  host.emit(managed, { type: "decision-resolved", decisionId, approved: response.approve }); host.refreshStatus(managed);
  void host.processIdleWork(managed);
  return host.summary(managed);
}
