import { ConsoleGatewayError, type GatewayHost, type ManagedSession } from "./console-gateway-types.js";
import { ACTIVE_WORKERS, configuration, errorMessage } from "./console-gateway-input.js";
import { realpathSync, statSync } from "node:fs";
import { WorkspaceInputError, resolveWorkspaceInput, verifyWorkspaceReadable } from "./workspace-input.js";
import { basename } from "node:path";
import { inferTitleSource, isDangerousLocalRoot } from "@0/engine";
import type { DesktopConsoleSession } from "@0/engine/shared";
import { getSettings } from "../state/settings-store.js";
import { applyWebConsoleRuntimeSelection, describeWebConsoleRuntime, reloadWebConsoleRuntimeConnection } from "./operator-services.js";

export async function configure(host: GatewayHost, id: string, value: unknown): Promise<DesktopConsoleSession> {
  const managed = host.requireOpen(id); const input = configuration(value);
  if (managed.sourceReviewAbort) throw new ConsoleGatewayError("Wait for the bounded source review to finish.", 409);
  if (managed.analysisOnly && input.webSearchEnabled) throw new ConsoleGatewayError("Web search is unavailable in analysis-only sessions.", 400);
  if (input.workerPolicy !== undefined) {
    host.assertIdle(managed);
    if ([...managed.workers.values()].some(worker => Object.hasOwn(ACTIVE_WORKERS, worker.status))) throw new ConsoleGatewayError("Finish active agents before changing agent policy.", 409);
    if (managed.session && !managed.session.setWorkerPolicy) throw new ConsoleGatewayError("This engine does not support changing agent policy.", 409);
  }
  if (input.webSearchEnabled !== undefined) {
    host.assertIdle(managed);
    if ([...managed.workers.values()].some(worker => Object.hasOwn(ACTIVE_WORKERS, worker.status))) throw new ConsoleGatewayError("Finish active agents before changing web search.", 409);
    if (managed.session && !managed.session.setWebSearchEnabled) throw new ConsoleGatewayError("This engine does not support changing web search. Start a new thread with the setting selected.", 409);
  }
  if (input.modelSource) { host.assertIdle(managed); if (!host.options.remoteProviderRelays) throw new ConsoleGatewayError("This engine does not support a local model relay.", 409); }
  if (input.workspacePath !== undefined) {
    host.assertIdle(managed);
    if ([...managed.workers.values()].some(worker => Object.hasOwn(ACTIVE_WORKERS, worker.status))) throw new ConsoleGatewayError("Stop active agents before changing the folder.", 409);
    let directory: string;
    try { directory = resolveWorkspaceInput(input.workspacePath, managed.workspacePath ?? host.projectPath); await verifyWorkspaceReadable(directory); }
    catch (error) { throw error instanceof WorkspaceInputError ? new ConsoleGatewayError(error.message, error.status) : error; }
    host.assertIdle(managed); // the read probe may have waited on a slow folder
    if (managed.session && managed.execution.backend === "smolvm" && directory !== (managed.execution.workspacePath ?? managed.workspacePath ?? host.projectPath)) throw new ConsoleGatewayError("The SmolVM project grant is fixed for this thread. Start a new thread to select a different folder; this thread was not changed.", 409);
    input.workspacePath = directory;
    managed.workspaceError = undefined;
  }
  if (input.runtime && managed.session && managed.execution.backend === "smolvm") {
    if (managed.turn || managed.initialization || managed.configuration || managed.pending.size || managed.session.messages.length) {
      throw new ConsoleGatewayError("The SmolVM model and account grant is fixed for this run. Start a new thread or resume saved work with the new model; this thread was not changed.", 409);
    }
    await managed.session.cleanup(); managed.session = null; managed.runtime = null; managed.info = null;
    managed.selection = { ...managed.selection, ...input.runtime };
  }
  const autonomyRevision = input.autonomyMode === undefined ? undefined : (managed.autonomyRevision = (managed.autonomyRevision ?? 0) + 1);
  // The global Ask before running commands setting as it stands when the change is requested.
  const approvalsAtRequest = getSettings().approvals;
  if (input.title !== undefined) { managed.title = input.title; managed.titleSource = inferTitleSource(input.title); }
  const execution = { ...input }; delete execution.title;
  // Mode-only changes are acknowledged during a turn in either transport.
  // Runtime/workspace changes retain their existing safe-boundary rules.
  const autonomyOnly = Object.keys(execution).every(key => key === "autonomyMode");
  const stagedRestrictions = managed.pendingConfiguration && Object.keys(managed.pendingConfiguration).some(key => key !== "autonomyMode");
  if (!stagedRestrictions && (autonomyOnly || (!managed.turn && !managed.pending.size)) && input.autonomyMode !== undefined && !managed.initialization && !managed.configuration) {
    const session = managed.session;
    await session?.setApprovals(approvalsAtRequest);
    if (managed.status === "closed" || managed.session !== session) throw new ConsoleGatewayError("The thread changed while applying its mode.", 409);
    if (managed.autonomyRevision === autonomyRevision) {
      managed.autonomyMode = input.autonomyMode;
      managed.autonomyConfirmedRevision = autonomyRevision;
      if (managed.pendingConfiguration?.autonomyMode !== undefined) {
        delete managed.pendingConfiguration.autonomyMode;
        if (!Object.keys(managed.pendingConfiguration).length) managed.pendingConfiguration = undefined;
      }
      host.approveModeDecisions(managed);
    }
    delete execution.autonomyMode;
  }
  if (!Object.keys(execution).length) { host.emitSession(managed); host.save(managed); return host.summary(managed); }
  managed.executionEpoch++;
  managed.pendingConfiguration = { ...managed.pendingConfiguration, ...execution, ...(execution.runtime ? { runtime: { ...managed.pendingConfiguration?.runtime, ...execution.runtime } } : {}) };
  if (managed.turn || managed.initialization || managed.configuration || managed.pending.size) { host.emitSession(managed); return host.summary(managed); }
  if (input.workspacePath !== undefined) {
    const requested = input.workspacePath;
    void host.applyPendingConfiguration(managed).catch(error => {
      managed.pendingConfiguration = undefined;
      // The reply was already sent, so surface the failure on the session: the chip keeps the folder in effect and the picker says what happened.
      managed.workspaceError = { path: requested, message: error instanceof ConsoleGatewayError && /^macOS (?:is blocking|blocked|can only ask|is still waiting|is waiting)/.test(error.message) ? error.message : `Couldn't switch to ${basename(requested) || requested}. Try again.`, at: host.now().toISOString() };
      host.emitSession(managed);
      host.emit(managed, { type: "error", message: errorMessage(error) }); host.refreshStatus(managed);
    }).finally(() => { void host.processIdleWork(managed); });
    return host.summary(managed);
  }
  await host.applyPendingConfiguration(managed); return host.summary(managed);
}

export async function reloadConnection(host: GatewayHost, id: string): Promise<DesktopConsoleSession> {
  const managed = host.requireOpen(id); host.assertIdle(managed);
  if (managed.pendingConfiguration || managed.workflowDraining || [...managed.workflowRequests.values()].some(request => ["queued", "awaiting-approval", "starting"].includes(request.status)) || [...managed.workers.values()].some(worker => Object.hasOwn(ACTIVE_WORKERS, worker.status))) throw new ConsoleGatewayError("Finish active agents and queued configuration changes before reconnecting this conversation.", 409);
  if (managed.execution.backend === "smolvm" && managed.session) throw new ConsoleGatewayError("The SmolVM account grant is fixed for this run. Resume saved work in a new thread to use a reconnected account.", 409);
  const operation = (async () => {
    // A failed initialization has no runtime; ensureSession retries with fresh stored credentials.
    const hadRuntime = managed.runtime !== null;
    await host.ensureSession(managed);
    if (hadRuntime && managed.runtime) {
      managed.info = managed.modelRelayId ? { ...describeWebConsoleRuntime(managed.runtime), modelSource: "local" } : await reloadWebConsoleRuntimeConnection(managed.runtime, { allowChatGptPlan: host.options.allowChatGptPlan !== false });
      await host.syncSessionRuntime(managed, { contextWindowTokens: managed.info.contextWindowTokens });
    }
    if (managed.status !== "closed") managed.status = "ready";
    host.emitSession(managed); host.save(managed);
  })();
  managed.configuration = operation;
  try { await operation; return host.summary(managed); }
  finally { if (managed.configuration === operation) managed.configuration = null; }
}

export async function applyPendingConfiguration(host: GatewayHost, managed: ManagedSession): Promise<void> {
  if (managed.configuration) return managed.configuration;
  const input = managed.pendingConfiguration; if (!input) return;
  const autonomyRevision = managed.autonomyRevision;
  const operation = (async () => {
    if (managed.session?.forceStop && (input.modelSource || input.runtime?.providerId === "chatgpt-plan")) throw new ConsoleGatewayError("This transport cannot be rebound inside an existing engine execution. Start a new thread with that connection; this thread was not changed.", 409);
    if (input.runtime?.cyberAccessProgram !== undefined) managed.requiredProgramConnectionIdentity = undefined;
    if (host.options.createSession && !managed.runtime && input.runtime?.cyberAccessProgram != null) throw new ConsoleGatewayError("This custom console engine does not support explicit cyber access programs.", 400);
    if (input.workspacePath !== undefined) {
      const planningOnly = host.options.sourceReviewWorkspace !== undefined && managed.execution.backend === "local"
        && !managed.session && !managed.runtime && managed.costCeilingUsd === undefined && !managed.selection.providerId
        && !managed.selection.model && !input.runtime && !input.modelSource;
      const session = planningOnly ? undefined : await host.ensureSession(managed);
      const directory = input.workspacePath;
      // The operator picked this folder themselves, so no second confirmation; the checks below still apply.
      if (managed.status !== "closed") {
        if ([...managed.workers.values()].some(worker => Object.hasOwn(ACTIVE_WORKERS, worker.status))) throw new ConsoleGatewayError("Stop active agents before changing the folder.", 409);
        // Revalidate after approval: the folder may have changed while the prompt was open.
        if (realpathSync.native(directory) !== directory || !statSync(directory).isDirectory() || isDangerousLocalRoot(directory)) throw new ConsoleGatewayError("The folder changed. Choose it again.", 409);
        try { await verifyWorkspaceReadable(directory); } catch (error) { throw error instanceof WorkspaceInputError ? new ConsoleGatewayError(error.message, error.status) : error; }
        session?.configureWorkspace(directory);
        managed.workspacePath = directory;
        if (managed.execution.backend === "local") managed.execution = { ...managed.execution, workspacePath: directory, ...(planningOnly ? { status: "ready" } : {}) };
        host.lastWorkspacePath = directory;
      }
    }
    if (!managed.session) {
      if (input.autonomyMode) managed.autonomyMode = input.autonomyMode;
    }
    if (input.workerPolicy !== undefined) {
      managed.session?.setWorkerPolicy?.(input.workerPolicy);
      managed.workerPolicy = structuredClone(input.workerPolicy);
    }
    if ((input.modelSource || managed.modelRelayId) && (input.runtime?.cyberAccessProgram !== undefined ? input.runtime.cyberAccessProgram : managed.selection.cyberAccessProgram) != null) throw new ConsoleGatewayError("Cyber access programs require a direct canonical OpenAI or ChatGPT connection.", 400);
    if (input.modelSource && managed.runtime?.getCyberAccessProgram() !== undefined) throw new ConsoleGatewayError("Clear the direct connection’s cyber access program before attaching a model relay.", 400);
    if (input.modelSource) {
      const relay = host.options.remoteProviderRelays!;
      const selection = { ...managed.selection, ...input.runtime };
      const candidate = relay.runtime(input.modelSource.grantId, managed.id, selection);
      if (managed.runtime) managed.runtime.useGrantedProviderTransport(relay.transport(input.modelSource.grantId, managed.id), { model: candidate.resolvedModel(), agentModels: selection.agentModels, singleModel: selection.singleModel, autoRoute: selection.autoRoute });
      else managed.runtime = candidate;
      managed.modelRelayId = input.modelSource.grantId; managed.requiresModelRelay = true;
      if (selection.reasoningEffort) managed.runtime.setReasoningEffort(selection.reasoningEffort);
      managed.info = { ...describeWebConsoleRuntime(managed.runtime), modelSource: "local" };
      managed.selection = selection;
    }
    if (input.runtime) {
      if (!managed.session) managed.selection = { ...managed.selection, ...input.runtime };
      await host.ensureSession(managed);
      if (managed.runtime) {
        const info = managed.modelRelayId ? (() => {
          managed.runtime!.reconfigure({ model: input.runtime!.model, provider: input.runtime!.providerId, agentModels: input.runtime!.agentModels, singleModel: input.runtime!.singleModel, autoRoute: input.runtime!.autoRoute, ...(input.runtime!.cyberAccessProgram !== undefined ? { cyberAccessProgram: input.runtime!.cyberAccessProgram } : {}) });
          if (input.runtime!.reasoningEffort) managed.runtime!.setReasoningEffort(input.runtime!.reasoningEffort);
          return { ...describeWebConsoleRuntime(managed.runtime!), modelSource: "local" as const };
        })() : await applyWebConsoleRuntimeSelection(managed.runtime, input.runtime, { allowChatGptPlan: host.options.allowChatGptPlan !== false }); managed.info = info;
        await host.syncSessionRuntime(managed, { contextWindowTokens: info.contextWindowTokens });
        managed.selection = { ...managed.selection, ...input.runtime };
      } else await host.syncSessionRuntime(managed, { ...input.runtime, ...(input.runtime.providerId ? { provider: input.runtime.providerId } : {}) });
    }
    if (input.webSearchEnabled !== undefined) {
      await managed.session?.setWebSearchEnabled?.(input.webSearchEnabled);
      managed.webSearchEnabled = input.webSearchEnabled;
    }
    if (input.autonomyMode) { await managed.session?.setApprovals(getSettings().approvals); managed.autonomyMode = input.autonomyMode; if (managed.autonomyRevision === autonomyRevision) managed.autonomyConfirmedRevision = autonomyRevision; }
    if (managed.pendingConfiguration === input) managed.pendingConfiguration = undefined;
    if (managed.status !== "closed" && !managed.turn) managed.status = "ready";
    host.emitSession(managed); host.save(managed);
  })();
  managed.configuration = operation;
  try { await operation; } finally { if (managed.configuration === operation) managed.configuration = null; }
}
