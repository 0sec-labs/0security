import { ConsoleGatewayError, type GatewayHost, type ManagedSession } from "./console-gateway-types.js";
import { ACTIVE_WORKERS, CONSOLE_CANCELLATION_TIMEOUT_MS, errorMessage, json, publicMessages } from "./console-gateway-input.js";
import { captureBaseRev, verifyThreadTurn, type ThreadVerification } from "./thread-verifier.js";
import { osecDB, resolveOsecDbPath } from "@0/engine/storage";
import { fallbackConversationTitle, firstExchange, generateConversationTitle, isDefaultConversationTitle, type ConsoleSession, type ConsoleTurnOutcome as EngineTurnOutcome, type NativeMessage } from "@0/engine";
import { discoverAndRegisterPricing, estimateCost, hasKnownPricing, type ConsoleMessageAuthor, type ConsoleMessageInput, type ConsoleTurnOutcome, type DesktopConsoleSession, type DesktopConsoleSessionStatus } from "@0/engine/shared";
import { getSettings } from "../state/settings-store.js";
import { saveSession } from "../state/session-store.js";

export async function startTurn(host: GatewayHost, managed: ManagedSession, body: string, author?: ConsoleMessageAuthor, attachments?: ConsoleMessageInput["attachments"], options?: { untrusted?: boolean }): Promise<void> {
  const startingEpoch = ++managed.executionEpoch;
  host.clearCancellation(managed);
  managed.status = "working"; host.emitSession(managed);
  let session: ConsoleSession;
  try { session = await host.ensureSession(managed); if (managed.pendingConfiguration) await host.applyPendingConfiguration(managed); session = managed.session ?? session; }
  catch (error) {
    if (managed.executionEpoch === startingEpoch && !managed.forceStopOperation && (managed.status as DesktopConsoleSessionStatus) !== "closed") {
      managed.status = managed.forceStopBlocked ? "cancelling" : "failed";
    }
    throw error;
  }
  if (managed.executionEpoch !== startingEpoch || managed.forceStopOperation || managed.forceStopBlocked) throw new ConsoleGatewayError("The original startup request was stopped and was not dispatched.", 409);
  if ((managed.status as DesktopConsoleSessionStatus) === "closed") throw new ConsoleGatewayError("Console thread is closed.", 410);
  // "Ask before running commands" is the one global setting; it applies to every thread that can make changes and is lifted again when switched off.
  {
    const approvals = getSettings().approvals;
    if (session.approvals !== approvals) await session.setApprovals(approvals);
  }
  const abort = new AbortController(); managed.abort = abort; managed.pauseQueue = false; managed.turnOwner = `turn:${host.createId()}`; managed.lastOutcome = null;
  managed.stagedPrompt = undefined;
  // Provisional deterministic label while the first turn runs; `titleSource`
  // stays "default" until the post-turn pass (or the operator) settles it.
  const firstUserText = body || attachments?.find(item => item.kind === "image")?.name || "Image conversation";
  if (managed.titleSource === "default" && isDefaultConversationTitle(managed.title)) {
    managed.title = fallbackConversationTitle(firstUserText) ?? managed.title;
  }
  managed.userAttributions.push({ text: body, ...(author ? { author: structuredClone(author) } : {}) });
  if (managed.userAttributions.length > 10000) managed.userAttributions.splice(0, managed.userAttributions.length - 10000);
  host.emitSession(managed);
  managed.messagesCursor = managed.sequence;
  host.emit(managed, { type: "user", text: body, attachments, ...(author ? { author: structuredClone(author) } : {}) });
  // A thread with a verifier skill gets the skill's instructions once and remembers the commit it started from.
  let modelBody = body;
  if (managed.verifier && !managed.verifier.briefed) {
    managed.verifier.briefed = true;
    managed.verifier.baseRev = await captureBaseRev(managed.workspacePath ?? host.projectPath ?? process.cwd());
    modelBody = `${managed.verifier.instructions}\n\n---\n\n${body}`;
  }
  const turn = (async () => {
    try {
      let outcome = await host.skillActor.run(author, () => session.send(modelBody, {
        onUserMessageCommitted: () => { if (managed.abort === abort) delete managed.messagesCursor; },
        onAssistantDelta: (text) => host.emit(managed, { type: "assistant-delta", text }), onReasoningDelta: (text) => host.emit(managed, { type: "reasoning-delta", text }),
        onToolStart: (call) => host.emit(managed, { type: "tool-start", call: host.withCallId(call) }),
        onToolResult: (call, result) => host.emitToolResult(managed, call, result),
        onUsage: (usage) => {
          managed.usage.inputTokens += usage.inputTokens; managed.usage.outputTokens += usage.outputTokens;
          const model = usage.kind === "worker" ? usage.model : usage.model ?? managed.runtime?.resolvedModel() ?? managed.info?.model;
          // Unknown routed id (e.g. openrouter/*): kick off best-effort catalog discovery once;
          // this request may stay costUnavailable, subsequent usage events price correctly.
          if (!usage.usageUnavailable && model && !hasKnownPricing(model)) void discoverAndRegisterPricing(model).catch(() => {});
          if (!usage.usageUnavailable && model && hasKnownPricing(model)) {
            if (managed.usage.costUsd === undefined && managed.usage.inputTokens === usage.inputTokens && managed.usage.outputTokens === usage.outputTokens) managed.usage.costUnavailable = false;
            managed.usage.costUsd = (managed.usage.costUsd ?? 0) + estimateCost(usage, model);
            managed.usage.costKind = "estimated";
          } else {
            managed.usage.costUnavailable = true;
            // Preserve the known lower bound and the unknown-history marker,
            // even when the missing receipt contributes zero known tokens.
            managed.usage.costUsd ??= 0;
          }
          if (usage.kind === "planner") managed.contextInputTokens = usage.inputTokens;
          if (managed.costCeilingUsd !== undefined && (managed.usage.costUsd ?? 0) >= managed.costCeilingUsd && !abort.signal.aborted) {
            managed.costCeilingExceeded = true;
            host.emit(managed, { type: "notice", text: `Stopped at the $${managed.costCeilingUsd} cost ceiling.` });
            host.cancelTurn(managed);
          }
          host.emit(managed, { type: "usage", usage: { ...usage, turnTokenBudget: Number.isFinite(usage.turnTokenBudget) ? usage.turnTokenBudget : null, maxToolIterations: Number.isFinite(usage.maxToolIterations) ? usage.maxToolIterations : null } });
        },
        onNotice: (text) => host.emit(managed, { type: "notice", text }),
        onRetry: (notice) => host.emit(managed, { type: "retry", retry: { reason: notice.reason, status: notice.status, delayMs: notice.delayMs, attempt: notice.attempt, maxAttempts: notice.maxAttempts } }),
        onCompaction: (event) => { managed.compaction = json({ ...event, preCompactionMessages: publicMessages(event.preCompactionMessages) }); host.emit(managed, { type: "compaction", compaction: managed.compaction }); },
      }, { signal: abort.signal, ...(options?.untrusted ? { untrusted: true } : {}), images: attachments?.filter(item => item.kind === "image").map(item => { const comma = item.value.indexOf(","); return { mediaType: item.value.slice(5, item.value.indexOf(";")), data: item.value.slice(comma + 1), ...(item.name ? { name: item.name } : {}) }; }) }));
      let verification: ThreadVerification | undefined;
      if (managed.verifier && outcome.stopReason === "end_turn" && !abort.signal.aborted) {
        host.emit(managed, { type: "notice", text: "Running the check." });
        const gated = await verifyThreadTurn({ verifier: managed.verifier, repo: managed.workspacePath ?? host.projectPath ?? process.cwd(), claim: outcome.assistantText, ...(host.options.verifierRunner ? { runner: host.options.verifierRunner } : {}), signal: abort.signal });
        verification = gated.verification;
        outcome = { ...outcome, assistantText: gated.message };
      }
      if (outcome.stopReason === "end_turn" && !abort.signal.aborted && managed.titleSource === "default") void host.autoTitle(managed, firstUserText, outcome.assistantText);
      managed.lastTurnSilentWork = outcome.toolCalls.some(item => item.result.success);
      managed.lastOutcome = { ...host.outcome(abort.signal.aborted ? { ...outcome, stopReason: "cancelled" } : outcome), ...(verification ? { verification } : {}) }; managed.contextInputTokens = outcome.contextInputTokens ?? managed.contextInputTokens;
      host.emit(managed, { type: "turn-complete", ...managed.lastOutcome });
      if (outcome.stopReason === "cancelled" && managed.execution.backend === "smolvm" && managed.execution.status === "stopped") {
        await session.cleanup();
        managed.initialMessages = structuredClone(session.messages);
        managed.session = null;
      }
    } catch (error) { if (managed.status !== "closed") managed.status = "failed"; host.emit(managed, { type: "error", message: errorMessage(error) }); }
    finally {
      if (managed.abort === abort) delete managed.messagesCursor;
      host.clearCancellation(managed);
      host.denyDecisions(managed, managed.turnOwner ?? undefined); managed.abort = null; managed.turnOwner = null; managed.turn = null;
      if (managed.status !== "closed") {
        if (managed.status !== "failed") managed.status = "ready";
        try { if (!managed.forceStopBlocked) { if (managed.pendingConfiguration) await host.applyPendingConfiguration(managed); } }
        catch (error) { host.emit(managed, { type: "error", message: errorMessage(error) }); }
        host.save(managed); host.refreshStatus(managed);
        await host.processIdleWork(managed);
      } else host.save(managed);
    }
  })();
  managed.turn = turn;
  host.saveTurnStart(managed, modelBody);
}

/**
 * A turn is only saved when it ends, so a crash, kill or power loss mid-turn used to lose the prompt as well as the answer
 * and left an empty thread. Save the thread with the prompt as soon as the turn starts; the end-of-turn save replaces it.
 */
export function saveTurnStart(host: GatewayHost, managed: ManagedSession, prompt: string): void {
  try {
    const transcript = host.privateTranscript(managed, managed.savedId ?? managed.id);
    const last = transcript.messages.at(-1) as NativeMessage | undefined;
    const present = last?.role === "user" && Array.isArray(last.content) && last.content.some(block => block.type === "text" && block.text === prompt);
    const messages = !present && prompt.trim() ? [...transcript.messages, { role: "user", content: [{ type: "text", text: prompt }] } as NativeMessage] : transcript.messages;
    const written = { ...transcript, messages, messageCount: messages.length };
    if (saveSession(written, host.options.homeDir)) host.options.threadReplication?.saved(managed.id, written, true);
  } catch { /* the end-of-turn save is authoritative */ }
}

/** Bills the single auxiliary title call to the session ledger (never touches context occupancy). */
export function chargeAuxiliary(host: GatewayHost, managed: ManagedSession, usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheWriteTokens?: number } | undefined, model: string | undefined): void {
  if (!usage) return;
  managed.usage.inputTokens += usage.inputTokens; managed.usage.outputTokens += usage.outputTokens;
  if (model && hasKnownPricing(model)) {
    if (managed.usage.costUsd === undefined && managed.usage.inputTokens === usage.inputTokens && managed.usage.outputTokens === usage.outputTokens) managed.usage.costUnavailable = false;
    managed.usage.costUsd = (managed.usage.costUsd ?? 0) + estimateCost(usage, model);
    managed.usage.costKind = "estimated";
  } else { managed.usage.costUnavailable = true; managed.usage.costUsd ??= 0; }
}

/**
 * One auxiliary call that names the conversation. `exchange` carries only the
 * first operator message and the first assistant reply. Never throws.
 */
export async function generateTitle(host: GatewayHost, managed: ManagedSession, userText: string, assistantText: string): Promise<{ title: string; source: "model" | "fallback" } | undefined> {
  if (managed.analysisOnly) {
    const title = fallbackConversationTitle(userText);
    return title ? { title, source: "fallback" } : undefined;
  }
  const result = await generateConversationTitle({ runtime: managed.runtime, userText, assistantText, instructions: getSettings().titleInstructions }).catch(() => undefined);
  if (!result) return undefined;
  host.chargeAuxiliary(managed, result.usage, result.model ?? managed.runtime?.resolvedModel?.());
  return { title: result.title, source: result.source };
}

/** Single post-turn pass; runs detached so it can never delay or fail the turn. */
export async function autoTitle(host: GatewayHost, managed: ManagedSession, userText: string, assistantText: string): Promise<void> {
  if (managed.titleInFlight || managed.titleSource !== "default") return;
  managed.titleInFlight = true;
  try {
    const result = await host.generateTitle(managed, userText, assistantText);
    // The operator may have renamed the chat, or it may have closed, while the call ran.
    if (!result || managed.titleSource !== "default" || (managed.status as DesktopConsoleSessionStatus) === "closed" || host.sessions.get(managed.id) !== managed) return;
    managed.title = result.title; managed.titleSource = "auto";
    host.save(managed); host.emitSession(managed);
  } catch { /* titles are cosmetic */ }
  finally { managed.titleInFlight = false; }
}

/** Explicit operator request: re-title from the first exchange, replacing any current title. */
export async function regenerateTitle(host: GatewayHost, id: string): Promise<{ title: string; source: "model" | "fallback"; session: DesktopConsoleSession }> {
  const managed = host.requireOpen(id);
  if (managed.titleInFlight) throw new ConsoleGatewayError("A title is already being generated.", 409);
  const first = firstExchange(managed.session?.messages ?? managed.initialMessages);
  const userText = managed.userAttributions[0]?.text?.trim() || first.user;
  if (!userText) throw new ConsoleGatewayError("This thread has no messages to title yet.", 409);
  managed.titleInFlight = true;
  try {
    const result = await host.generateTitle(managed, userText, first.assistant);
    if (!result) throw new ConsoleGatewayError("A title could not be generated for this thread.", 409);
    host.requireOpen(id);
    // A failed model call yields the raw-prompt fallback; never let it clobber a real title.
    if (result.source === "fallback" && managed.titleSource !== "default") {
      return { title: managed.title, source: "fallback", session: host.summary(managed) };
    }
    managed.title = result.title; managed.titleSource = "auto";
    host.save(managed); host.emitSession(managed);
    return { title: managed.title, source: result.source, session: host.summary(managed) };
  } finally { managed.titleInFlight = false; }
}

export function consoleTurnOutcome(host: GatewayHost, outcome: EngineTurnOutcome): ConsoleTurnOutcome {
  return { assistantText: outcome.assistantText, stopReason: outcome.stopReason, budget: { ...outcome.budget, maxToolIterations: Number.isFinite(outcome.budget.maxToolIterations) ? outcome.budget.maxToolIterations : null, tokenBudget: Number.isFinite(outcome.budget.tokenBudget) ? outcome.budget.tokenBudget : null }, usage: { ...outcome.usage }, ...(outcome.error ? { error: outcome.error } : {}), ...(outcome.contextInputTokens !== undefined ? { contextInputTokens: outcome.contextInputTokens } : {}), ...(outcome.outputCap ? { outputCap: { ...outcome.outputCap, checkpoint: json(outcome.outputCap.checkpoint) } } : {}) };
}

export function clearCancellation(host: GatewayHost, managed: ManagedSession): void {
  clearTimeout(managed.cancellationTimer);
  managed.cancellationTimer = undefined;
  if (!managed.forceStopBlocked) managed.cancellation = undefined;
}

export function cancelTurn(host: GatewayHost, managed: ManagedSession): void {
  if (managed.cancellation) return; // Repeated stop requests retain the original deadline.
  const requestedAt = host.now();
  const abort = managed.abort;
  const initialization = managed.initialization;
  managed.cancellation = {
    phase: "draining", forceStopAvailable: typeof managed.session?.forceStop === "function", requestedAt: requestedAt.toISOString(),
    deadlineAt: new Date(requestedAt.getTime() + CONSOLE_CANCELLATION_TIMEOUT_MS).toISOString(),
    message: "Stopping. Waiting for active work and cleanup to finish; new turns wait for this to drain.",
  };
  for (const request of managed.workflowRequests.values()) if (request.turnOwner === managed.turnOwner && request.status === "queued") { request.abort.abort(); request.status = "cancelled"; }
  abort?.abort(); host.denyDecisions(managed, managed.turnOwner ?? undefined);
  host.emit(managed, { type: "notice", text: managed.execution.backend === "smolvm" ? "Cancellation requested. The VM run is being stopped; results and teardown status will be retained." : "Cancellation requested. Waiting for active work and cleanup to finish." });
  host.refreshStatus(managed);
  managed.cancellationTimer = setTimeout(() => {
    if (managed.abort !== abort || (!managed.turn && (!initialization || managed.initialization !== initialization)) || managed.status === "closed" || !managed.cancellation) return;
    managed.cancellation = { ...managed.cancellation, phase: "timed_out",
      message: "Stopping is taking longer than 15 seconds. This thread is still draining. Inspect its activity or start another thread while cleanup continues." };
    host.emit(managed, { type: "notice", text: managed.cancellation.message });
    host.refreshStatus(managed);
  }, CONSOLE_CANCELLATION_TIMEOUT_MS);
  managed.cancellationTimer.unref();
}

export async function syncSessionRuntime(host: GatewayHost, managed: ManagedSession, value: Parameters<ConsoleSession["reconfigureRuntime"]>[0]): Promise<void> {
  try { await managed.session?.reconfigureRuntime(value); }
  catch (error) {
    if (managed.session?.forceStop) {
      managed.forceStopBlocked = "The execution worker did not confirm its runtime change. This execution remains quarantined.";
      const now = host.now().toISOString();
      managed.cancellation = { phase: "unconfirmed", forceStopAvailable: false, requestedAt: now, deadlineAt: now, message: managed.forceStopBlocked };
      host.refreshStatus(managed); host.save(managed);
    }
    throw error;
  }
}

export async function forceStop(host: GatewayHost, id: string): Promise<DesktopConsoleSession> {
  const managed = host.requireOpen(id);
  if (managed.forceStopOperation) return managed.forceStopOperation;
  const session = managed.session;
  if (!session?.forceStop) throw new ConsoleGatewayError("This execution does not have a qualified process supervisor; force stop is unavailable.", 409);
  if (managed.forceStopBlocked) throw new ConsoleGatewayError(managed.forceStopBlocked, 409);
  if (!managed.turn && !managed.initialization && ![...managed.workers.values()].some(worker => Object.hasOwn(ACTIVE_WORKERS, worker.status))) throw new ConsoleGatewayError("This thread has no active work to force stop.", 409);
  managed.pauseQueue = true; managed.pauseReason = "stopped";
  const turn = managed.turn;
  const initialization = managed.initialization;
  managed.forceStopBlocked = "Waiting for the owned execution process and resources to stop.";
  host.cancelTurn(managed);
  for (const worker of managed.workers.values()) if (Object.hasOwn(ACTIVE_WORKERS, worker.status)) host.denyDecisions(managed, worker.id);
  clearTimeout(managed.cancellationTimer); managed.cancellationTimer = undefined;
  managed.cancellation = { ...managed.cancellation!, phase: "force_stopping", forceStopAvailable: false, message: managed.forceStopBlocked };
  host.refreshStatus(managed);
  const operation = (async () => {
    try {
      const stopped = await session.forceStop!();
      managed.rejectInitialization?.(new Error("Owned startup execution was stopped; the original request was not dispatched."));
      if (!stopped.processExited || !stopped.resourcesStopped || stopped.quarantined) throw new Error(stopped.error ?? "Owned resource termination could not be confirmed. This execution remains quarantined.");
      // A verified supervisor settles the old turn only after resource confirmation.
      await initialization?.catch(() => undefined);
      await turn;
      managed.initialMessages = structuredClone(session.messages);
      for (const worker of managed.workers.values()) if (Object.hasOwn(ACTIVE_WORKERS, worker.status)) {
        worker.status = "stopped"; worker.summary = "Owned execution process was force-stopped.";
        host.denyDecisions(managed, worker.id);
      }
      if (!host.options.createSession) {
        const db = new osecDB(resolveOsecDbPath(host.options.dbPath));
        try { if (db.getScan(session.scanId)?.status === "running") db.failScan(session.scanId, "Owned console execution was force-stopped; retained findings may be partial."); }
        finally { db.close(); }
      }
      managed.executionEpoch++;
      managed.session = null;
      managed.execution = { ...managed.execution, status: "stopped", message: "Owned execution and registered resources were confirmed stopped." };
      managed.forceStopBlocked = undefined;
      host.clearCancellation(managed);
      managed.status = "ready";
      managed.usage.costUnavailable = true;
      host.emit(managed, { type: "notice", text: "Owned execution stopped and its resources were confirmed closed. Conversation and queued messages are retained. Live tool state was retired; an in-flight inference charge may be unknown." });
      host.save(managed); host.refreshStatus(managed);
      return host.summary(managed);
    } catch (error) {
      managed.forceStopBlocked = `Force stop could not confirm all owned resources: ${errorMessage(error)}`;
      managed.cancellation = { ...managed.cancellation!, phase: "unconfirmed", forceStopAvailable: false, message: managed.forceStopBlocked };
      host.emit(managed, { type: "notice", text: managed.forceStopBlocked });
      host.refreshStatus(managed); host.save(managed);
      throw new ConsoleGatewayError(managed.forceStopBlocked, 409);
    }
  })();
  managed.forceStopOperation = operation;
  try { return await operation; } finally { if (managed.forceStopOperation === operation) managed.forceStopOperation = undefined; }
}
