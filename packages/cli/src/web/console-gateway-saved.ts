import { ConsoleGatewayError, type GatewayHost, type ManagedSession } from "./console-gateway-types.js";
import { ACTIVE_WORKERS, allowedKeys, intersectWorkerPolicy, json, mode, object, publicExport, record, role, runtimeSelection, text, workerPolicy } from "./console-gateway-input.js";
import { compareChatSearchResults, matchChat, searchSavedChats, type ChatSearchResult } from "./chat-search.js";
import { inferTitleSource, type NativeMessage } from "@0/engine";
import type { ConsoleJsonValue, ConsolePublicExport, ConsolePublicMessage, DesktopConsoleSession } from "@0/engine/shared";
import { loadFindingFocus } from "../finding-focus.js";
import { loadSession, saveSession, type StoredConsoleState, type StoredSession } from "../state/session-store.js";
import { savedWebRuntimeSelection } from "./operator-services.js";

export async function search(host: GatewayHost, value: unknown = {}): Promise<{ results: ChatSearchResult[]; hasMore: boolean; nextOffset: number | null; truncated: boolean }> {
  const raw = object(value, "Chat search"); allowedKeys(raw, ["q", "limit", "offset"]);
  const query = raw.q === undefined ? "" : text(raw.q, "Search query", 200, true).trim();
  const limit = raw.limit ?? 30; const offset = raw.offset ?? 0;
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 100) throw new ConsoleGatewayError("Search limit must be 1–100.", 400);
  if (!Number.isSafeInteger(offset) || (offset as number) < 0 || (offset as number) > 10_000) throw new ConsoleGatewayError("Search offset must be 0–10,000.", 400);
  const excluded = new Set<string>(); const live: ChatSearchResult[] = [];
  for (const managed of host.sessions.values()) {
    // Closed transcripts come from disk so their archive state stays authoritative.
    if (managed.status === "closed") continue;
    excluded.add(managed.id); if (managed.savedId) excluded.add(managed.savedId);
    const messages = [...(managed.session?.messages ?? managed.initialMessages), ...managed.queued.map(message => ({ role: "user", content: message.text }))];
    if (!messages.length) continue;
    const result = matchChat({ id: managed.id, ...(managed.savedId ? { savedId: managed.savedId } : {}), title: managed.title, updatedAt: managed.updatedAt, archived: false, status: managed.status, source: "live", messages }, query);
    if (result) live.push(result);
  }
  const saved = await searchSavedChats(host.options.homeDir, query, excluded);
  const all = [...live, ...saved.results].sort(compareChatSearchResults);
  const end = (offset as number) + (limit as number); const hasMore = all.length > end;
  return { results: all.slice(offset as number, end), hasMore, nextOffset: hasMore ? end : null, truncated: saved.truncated };
}

/**
 * `takeover.liveId` resumes a Thread another replica owned under its own id, so the console's links keep working
 * (docs/design/ha-server.md, Phase 6). The caller already holds the Thread's lease.
 */
export async function resume(host: GatewayHost, id: string, value: unknown = {}, takeover?: { liveId: string }): Promise<DesktopConsoleSession> {
  // Idempotent per saved id: a live session already bound to it is reused, and
  // the (potentially multi-MB) transcript is only read when none exists.
  if (host.deleting.has(id)) throw new ConsoleGatewayError("This thread is being deleted.", 409);
  const live = [...host.sessions.values()].find((managed) => managed.status !== "closed" && (managed.savedId === id || managed.id === id || (takeover !== undefined && managed.id === takeover.liveId)));
  const stored = live ? undefined : host.stored(id);
  const raw = object(value, "Resume configuration"); allowedKeys(raw, ["title", "role", "runtime", "autonomyMode", "webSearchEnabled", "workerPolicy"]);
  if (raw.title !== undefined) text(raw.title, "Title", 200);
  if (raw.role !== undefined) role(raw.role);
  if (raw.autonomyMode !== undefined) mode(raw.autonomyMode);
  if (raw.runtime !== undefined) runtimeSelection(raw.runtime);
  const requestedPolicy = raw.workerPolicy === undefined ? undefined : workerPolicy(raw.workerPolicy);
  const existing = live;
  if (existing) {
    if (raw.runtime !== undefined) await host.configure(existing.id, { runtime: raw.runtime });
    if (requestedPolicy !== undefined) await host.configure(existing.id, { workerPolicy: intersectWorkerPolicy(existing.workerPolicy, requestedPolicy) });
    if (!existing.session && !(existing.requiresModelRelay && !existing.modelRelayId)) { await host.ensureSession(existing); existing.status = "ready"; host.emitSession(existing); }
    return host.summary(existing);
  }
  if (!stored) throw new ConsoleGatewayError("Saved transcript was not found.", 404);
  const initialMessages = host.nativeSavedMessages(stored.messages);
  // Restore validated working context, never infer permissions from transcript text.
  // Approvals and executable worker handles belong to the old engine.
  const configuration = stored.consoleState?.configuration;
  const { connectionIdentity: savedConnectionIdentity, ...savedConfigured } = configuration?.runtime ?? {};
  // An empty draft never keeps a model binding across a restart: the catalog may have changed since it was saved, and the
  // client re-resolves (and re-binds) a usable model on load. Threads with history keep theirs.
  const emptyDraft = initialMessages.length === 0 && !stored.messages.length;
  const { providerId: _staleProvider, model: _staleModel, agentModels: _staleAgents, singleModel: _staleSingle, autoRoute: _staleRoute, ...draftRuntime } = savedConfigured;
  const savedRuntime = emptyDraft ? draftRuntime : savedConfigured;
  const overrides = raw.runtime === undefined ? {} : runtimeSelection(raw.runtime);
  const restoredRuntime = { ...savedRuntime, ...overrides };
  const defaults = {
    autonomyMode: "changes",
    ...(configuration?.webSearchEnabled !== undefined ? { webSearchEnabled: configuration.webSearchEnabled } : {}),
    ...(configuration?.workflowId ? { workflowId: configuration.workflowId } : {}),
    ...(configuration?.skillId ? { skillId: configuration.skillId } : {}),
    ...(configuration?.skillAllowList ? { skillAllowList: configuration.skillAllowList } : {}),
    ...(configuration?.parentSessionId && host.sessions.has(configuration.parentSessionId) ? { parentSessionId: configuration.parentSessionId } : {}),
    ...(configuration ? { role: configuration.role, runtime: savedRuntime } : stored.model && !emptyDraft ? { runtime: { model: stored.model } } : {}),
  };
  const created = host.createRecord({ ...defaults, ...raw, ...(configuration || raw.runtime !== undefined ? { runtime: restoredRuntime } : {}), ...((configuration?.workerPolicy !== undefined || requestedPolicy !== undefined) ? { workerPolicy: intersectWorkerPolicy(configuration?.workerPolicy, requestedPolicy) } : {}) }, takeover?.liveId); const managed = host.require(created.id);
  if (!takeover) host.options.threadReplication?.opened(managed.id, id);
  if (configuration?.analysisOnly) {
    managed.analysisOnly = true;
    managed.role = "report";
    managed.webSearchEnabled = false;
  }
  if (restoredRuntime.cyberAccessProgram != null && overrides.cyberAccessProgram === undefined) managed.requiredProgramConnectionIdentity = savedConnectionIdentity ?? null;
  
  if (Number.isFinite(stored.savedAt) && stored.savedAt > 0) { managed.activityAt = stored.savedAt; }
  managed.initialMessages = initialMessages; managed.workspacePath = stored.cwd; managed.resumePending = true;
  // A Thread taken over under its own id writes to its own transcript, as before; only a resumed one names a saved id.
  if (takeover?.liveId !== id) managed.savedId = id; managed.title = raw.title === undefined ? stored.summary ?? stored.preview ?? "Resumed chat" : managed.title;
  // Older records carry no source: their title is the operator's unless blank.
  if (raw.title === undefined) managed.titleSource = inferTitleSource(managed.title);
  if (configuration?.modelSource === "local") {
    managed.requiresModelRelay = true;
    managed.info = { providerId: managed.selection.providerId ?? "chatgpt-codex", providerLabel: "Local model source", model: managed.selection.model ?? stored.model ?? "", configured: false, contextWindowTokens: null, modelSource: "local", connectionIdentity: null, diagnostics: { valid: false, reason: "local_model_reconnect", message: "Reconnect the local model source before continuing this remote thread." }, agentModels: managed.selection.agentModels ?? {}, singleModel: managed.selection.singleModel ?? false, autoRoute: managed.selection.autoRoute ?? false };
  }
  managed.objective = stored.summary ?? "";
  if (stored.consoleState) {
    const state = stored.consoleState;
    managed.userAttributions = state.userAttributions ?? [];
    managed.title = raw.title === undefined ? state.title : managed.title;
    if (raw.title === undefined) managed.titleSource = state.titleSource ?? inferTitleSource(state.title);
    managed.objective = state.objective; managed.todos = state.todos; managed.usage = state.usage;
    managed.lastOutcome = state.lastOutcome; managed.compaction = state.compaction; managed.contextInputTokens = state.contextInputTokens;
    if (state.executionQuarantine) {
      managed.forceStopBlocked = state.executionQuarantine.reason;
      managed.cancellation = { phase: "unconfirmed", forceStopAvailable: false, requestedAt: state.executionQuarantine.recordedAt, deadlineAt: state.executionQuarantine.recordedAt, message: state.executionQuarantine.reason };
      managed.status = "cancelling";
    }
    // Old worker handles died with the prior engine. Their retained transcripts
    // remain readable, but no record is made live or addressable by resuming.
    managed.workers = new Map(state.workers.map((worker) => [worker.id, { ...worker, status: Object.hasOwn(ACTIVE_WORKERS, worker.status) ? "stopped" as const : worker.status }]));
    managed.queued = state.queuedMessages; managed.pauseQueue = true; managed.pauseReason = "restored"; managed.stagedPrompt = state.stagedPrompt;
    if (state.focusedFindingId) {
      try { managed.focusedFinding = loadFindingFocus(state.focusedFindingId, { dbPath: host.options.dbPath }).finding; } catch { /* Evidence can be removed independently of this transcript. */ }
    }
  }
  if (!managed.forceStopBlocked && (!managed.requiresModelRelay || managed.modelRelayId)) await host.ensureSession(managed);
  managed.resumeBaseline = managed.session?.messages.length;
  host.emitSession(managed); return host.summary(managed);
}

export function exportWorker(host: GatewayHost, id: string, workerId: string): ConsolePublicExport {
  const worker = host.worker(id, workerId);
  const timeline: Array<{ at: number; messages: ConsolePublicMessage[] }> = worker.transcript.map((turn) => {
    const assistant: ConsolePublicMessage["content"] = [];
    if (turn.assistant) assistant.push({ type: "text", text: turn.assistant });
    const results: ConsolePublicMessage["content"] = [];
    for (const tool of turn.tools ?? []) {
      const toolId = tool.call.id ?? `${worker.id}-turn-${turn.turn}-call-${tool.callIndex}`;
      if (!record(tool.call.arguments)) continue;
      assistant.push({ type: "tool_use", id: toolId, name: tool.call.name, input: json(tool.call.arguments) as Record<string, ConsoleJsonValue> });
      if (!tool.running) results.push({ type: "tool_result", tool_use_id: toolId, content: JSON.stringify(tool.result), ...(record(tool.result) && tool.result.success === false ? { is_error: true } : {}) });
    }
    return { at: turn.ts, messages: [...(assistant.length ? [{ role: "assistant" as const, content: assistant }] : []), ...(results.length ? [{ role: "user" as const, content: results }] : [])] };
  });
  for (const message of worker.operatorMessages ?? []) timeline.push({ at: Date.parse(message.createdAt), messages: [{ role: "user", content: [{ type: "text", text: message.text }] }] });
  const messages: ConsolePublicMessage[] = [
    ...(worker.task ? [{ role: "user" as const, content: [{ type: "text" as const, text: worker.task }] }] : []),
    ...timeline.sort((a, b) => a.at - b.at).flatMap((entry) => entry.messages),
  ];
  return { ...publicExport(messages), source: "published-worker-trace" };
}

export function nativeSavedMessages(host: GatewayHost, messages: unknown[]): NativeMessage[] {
  for (const message of messages) {
    if (!record(message) || (message.role !== "user" && message.role !== "assistant") || !Array.isArray(message.content)) throw new ConsoleGatewayError("Saved transcript contains an invalid native message.", 400);
    for (const block of message.content) {
      if (!record(block) ||
        (block.type === "text" ? typeof block.text !== "string" :
          block.type === "image" ? !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(String(block.mediaType)) || typeof block.data !== "string" || block.data.length > 650_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(block.data) :
          block.type === "tool_use" ? typeof block.id !== "string" || typeof block.name !== "string" || !record(block.input) :
            block.type === "tool_result" ? typeof block.tool_use_id !== "string" || typeof block.content !== "string" || (block.is_error !== undefined && typeof block.is_error !== "boolean") : true)) {
        throw new ConsoleGatewayError("Saved transcript contains an invalid native content block.", 400);
      }
    }
  }
  // Private provider envelopes are retained for faithful runtime replay, but
  // neither messages nor providerRaw are ever interpreted as authorization.
  return structuredClone(messages) as NativeMessage[];
}

export function save(host: GatewayHost, managed: ManagedSession): boolean {
  // Failed initialization must not replace the authoritative saved transcript
  // with a partially restored in-memory record (including its connection).
  if (managed.resumePending) {
    if (!managed.forceStopBlocked) return true;
    const stored = loadSession(managed.savedId ?? managed.id, host.options.homeDir);
    if (!stored) return false;
    const state = stored.consoleState ?? { version: 1 as const, title: stored.summary ?? "Quarantined chat", objective: "", usage: { inputTokens: 0, outputTokens: 0 }, lastOutcome: null, todos: null, workers: [], compaction: null, queuedMessages: [] };
    const quarantined: StoredSession = { ...stored, consoleState: { ...state, executionQuarantine: {
      reason: managed.forceStopBlocked.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 2000), recordedAt: managed.cancellation?.requestedAt ?? host.now().toISOString(),
    } } };
    const written = saveSession(quarantined, host.options.homeDir);
    if (written) host.options.threadReplication?.saved(managed.id, quarantined, false);
    return written;
  }
  const transcript = host.privateTranscript(managed, managed.savedId ?? managed.id);
  const saved = saveSession(transcript, host.options.homeDir);
  if (!saved) host.emit(managed, { type: "notice", text: "Private transcript could not be saved; the live conversation is still intact." });
  else host.options.threadReplication?.saved(managed.id, transcript, Boolean(managed.turn));
  return saved;
}

export function privateTranscript(host: GatewayHost, managed: ManagedSession, id: string): StoredSession {
  const messages = managed.session?.messages ?? managed.initialMessages;
  const consoleState: StoredConsoleState = {
    configuration: {
      ...(managed.workerPolicy !== undefined ? { workerPolicy: structuredClone(managed.workerPolicy) } : {}),
      ...(managed.requiresModelRelay ? { modelSource: "local" as const } : {}),
      role: managed.role,
      ...(managed.analysisOnly ? { analysisOnly: true as const } : {}),
      webSearchEnabled: managed.session?.webSearchEnabled ?? managed.webSearchEnabled,
      ...(managed.workflowId ? { workflowId: managed.workflowId } : {}),
      ...(managed.skillId ? { skillId: managed.skillId } : {}),
      ...(managed.skillAllowList ? { skillAllowList: [...managed.skillAllowList] } : {}),
      ...(managed.parentSessionId ? { parentSessionId: managed.parentSessionId } : {}),
      runtime: { ...savedWebRuntimeSelection(managed.selection, managed.info), ...(managed.info?.connectionIdentity && /^[a-f0-9]{64}$/.test(managed.info.connectionIdentity) ? { connectionIdentity: managed.info.connectionIdentity } : {}) },
    },
    version: 1, title: managed.title, titleSource: managed.titleSource, objective: managed.objective, usage: { ...managed.usage },
    ...(managed.contextInputTokens !== undefined ? { contextInputTokens: managed.contextInputTokens } : {}),
    lastOutcome: managed.lastOutcome as StoredConsoleState["lastOutcome"], todos: managed.todos,
    workers: host.workers(managed.id) as StoredConsoleState["workers"], compaction: managed.compaction,
    ...(managed.forceStopBlocked ? { executionQuarantine: { reason: managed.forceStopBlocked.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 2000), recordedAt: managed.cancellation?.requestedAt ?? host.now().toISOString() } } : {}),
    queuedMessages: structuredClone(managed.queued),
    userAttributions: structuredClone(managed.userAttributions),
    ...(managed.focusedFinding ? { focusedFindingId: managed.focusedFinding.id } : {}),
    ...(managed.stagedPrompt ? { stagedPrompt: managed.stagedPrompt } : {}),
  };
  return { id, savedAt: managed.activityAt, cwd: managed.workspacePath ?? host.projectPath, ...(managed.info ? { model: managed.info.model } : {}), mode: "changes", messageCount: messages.length, preview: "", summary: managed.title, messages: [...messages], consoleState };
}
