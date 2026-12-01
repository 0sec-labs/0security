/**
 * Running one subagent: the blocking child loop, the persistent (parked/revivable) loop, and `spawnPersistentAgent`.
 * Moved verbatim from `ToolExecutor`; each function runs with `this` bound to the executor's `SubagentHost`.
 */
import { subagentConcurrency } from "../subagent-limits.js";
import { assertExpectedWorkspace, assertWorkspaceIdentity, type ExpectedWorkspace } from "../workspace-identity.js";
import { withWorkflowAuditExecutionPolicy, type WorkflowHttpMethod } from "../../workflow-execution-policy.js";
import { SubagentModelSelection } from "../../runtime/types.js";
import { SubagentLifecyclePayload } from "../../events/bus.js";
import { drainInbox, newMessageId, sendMessage, type HubMessage } from "../../hub/mailbox.js";
import { runPersistentAgent } from "../../hub/supervisor.js";
import { BackgroundAgentQueue } from "../background-agent-queue.js";
import { clampOutboundBody, renderInboundBatch, type MessagingRuntime } from "../agent-messaging.js";
import { SUBAGENT_MODEL_TIMEOUT_MS } from "./exec-helpers.js";
import { messagingRuntimeOf, subagentSiblingPrefix, renderSubagentMessagingPrompt, PERSIST_POLL_MS, PERSIST_IDLE_TTL_MS, PERSIST_MAX_REVIVES, validateSpawnPersistentAgentArgs, type SubagentOutcome, type SubagentRunReport, type SubagentLifecycleBase, buildSubagentProgress, buildSubagentMessage, type SubagentDeps } from "./subagents.js";
import { captureWorkspaceIdentity } from "../workspace-identity.js";
import { type WorkerPolicy, snapshotWorkerPolicy } from "../../workflow-execution-policy.js";
import type { ToolResult, ToolContext } from "../types.js";
import { eventBus } from "../../events/bus.js";
import { AuditWorkerTree } from "../worker-tree.js";
import type { SubagentHost } from "./subagent-host.js";

export async function runOneSubagent(
  this: SubagentHost,
  task: string,
  maxTurns: number | undefined,
  base: SubagentLifecycleBase,
  deps?: SubagentDeps,
  messagingOverride?: MessagingRuntime,
  selection?: SubagentModelSelection,
  admittedLease?: ReturnType<AuditWorkerTree["acquire"]>,
  sharedContext?: string,
  expectedWorkspace?: ExpectedWorkspace,
  allowedTools?: readonly string[],
  allowedHttpMethods?: readonly WorkflowHttpMethod[],
): Promise<SubagentOutcome> {
  const startedAt = Date.now();
  const workerPolicy = snapshotWorkerPolicy(this.ctx.workerPolicy);
  let lease = admittedLease;
  let childSignal: AbortSignal | undefined;
  try {
    lease ??= this.acquireWorker(base);
    const callerSignal = this._executionContext.getStore()?.signal;
    const signal = callerSignal ? AbortSignal.any([callerSignal, lease.signal]) : lease.signal;
    childSignal = signal;
    signal.throwIfAborted();
    if (expectedWorkspace) assertExpectedWorkspace(expectedWorkspace, this.ctx.scopePath);
    if (!this._childRuntimeFactory) throw new Error("Parent runtime does not support subagent inference");
    // Single-child path resolves deps here (inside the try, so an import
    // failure still emits `failed`); the concurrent batch pre-resolves once
    // and passes them in to stay off the per-child first-import path.
    const { runNativeAgentLoop } = deps ?? (await this.loadSubagentDeps());
    signal.throwIfAborted();

    const rt = await this._childRuntimeFactory(SUBAGENT_MODEL_TIMEOUT_MS, selection);
    signal.throwIfAborted();
    if (!(await rt.isAvailable())) {
      this.emitWorkerLifecycle({ ...base,
      status: "failed" as const,
      error: "No API key available for sub-agent", });
      return { ok: false, agent_id: base.agent_id, error: "No API key available for sub-agent" };
    }
    signal.throwIfAborted();

    // Descendants share audit admission, role and capabilities. Messaging
    // remains scoped to explicit parent/operator and enabled sibling peers.
    // Thread the child's messaging identity + policy onto its context. The
    // child's stable peer id is its lifecycle `agent_id` (unique per child);
    // its parent is always addressable; siblings share a bounded namespace
    // prefix and the operator is a single explicit id — both of those channels
    // are operator settings, mirrored from the parent's runtime rather than
    // decided here. If this parent has no messaging runtime (messaging not
    // wired for this session), children inherit none and the tools degrade
    // gracefully.
    //
    // `operatorId` is COPIED, never derived: a child has no way to compute the
    // human's console peer id, which is exactly why the operator channel
    // cannot be reached by guessing (see `agent-messaging.ts`). A parent whose
    // own runtime carries no `operatorId` hands its children none, and the
    // channel stays closed however the setting is set.
    // `spawn_agents` pre-builds a batch-scoped runtime per child (seeded with
    // its siblings' ids as `knownPeerIds`) and passes it in as
    // `messagingOverride`, so concurrent siblings can address each other even
    // when the top-level parent runtime is absent (console, no TUI wiring).
    // The single-child `spawn_agent` path passes none and derives the runtime
    // from the parent's, as before (a lone child has no siblings anyway).
    const parentMessaging = messagingRuntimeOf(this.ctx);
    const childMessaging: MessagingRuntime | undefined =
      messagingOverride ??
      (parentMessaging
        ? {
            selfId: base.agent_id,
            selfRole: "child",
            parentId: parentMessaging.selfId,
            operatorId: parentMessaging.operatorId,
            siblingPrefix: subagentSiblingPrefix(this.ctx.scanId),
            siblingChannelEnabled: parentMessaging.siblingChannelEnabled,
            operatorChannelEnabled: parentMessaging.operatorChannelEnabled,
            projectPath: parentMessaging.projectPath,
            homeDir: parentMessaging.homeDir,
          }
        : undefined);

    const subTools = this.subagentTools(childMessaging, base.agent_id).filter(tool => allowedTools === undefined || allowedTools.includes(tool.name));

    // running — immediately before the agent loop starts
    this.emitWorkerLifecycle({ ...base,
    status: "running" as const, });

    // Cost ledger: pass the parent's shared ledger + ceiling + model so the
    // child charges the SAME scan-wide ledger and trips the SAME ceiling.
    // Without this, subagent spend was off-ledger and each child got the full
    // ceiling to itself. Children never receive the auth `session` object —
    // concurrent children sharing one stateful session would race its cookie
    // state — so header building stays stateless per child (matching the
    // single-child path). `db: null` keeps children out of the SQLite writer
    // (no concurrent writers); validated findings publish through the
    // root-owned persistence callback.
    // The batch's shared context (`spawn_agents` `# Goal / # Constraints /
    // # Contract`) is prepended to THIS child's job so the promise made in the
    // tool description — that it applies to every agent — is actually honoured
    // in child-visible input, not merely echoed onto the display card.
    const jobText = sharedContext ? `${sharedContext}\n\n${task}` : task;
    const delegationSystemPrompt = this.ctx.delegationSystemPrompt ?? `You are a focused ${this.ctx.role ?? "attack"} agent.`;
    this._workspaceIdentity ??= captureWorkspaceIdentity(this.ctx.scopePath);
    if (this._workspaceIdentity) assertWorkspaceIdentity(this._workspaceIdentity, this.ctx.scopePath);
    if (expectedWorkspace) assertExpectedWorkspace(expectedWorkspace, this.ctx.scopePath);
    const state = await withWorkflowAuditExecutionPolicy(allowedTools === undefined && allowedHttpMethods === undefined ? undefined : { instructions: "", ...(allowedTools !== undefined ? { allowedAgentTools: allowedTools } : {}), ...(allowedHttpMethods !== undefined ? { allowedHttpMethods } : {}) }, () => runNativeAgentLoop({
      config: {
        role: this.ctx.role ?? "attack",
        systemPrompt: `${delegationSystemPrompt}\n\nYour delegated task:\n\n${jobText}\n\n${this.subagentCompletionInstructions(subTools)}${renderSubagentMessagingPrompt(childMessaging)}`,
        delegationSystemPrompt,
        tools: subTools,
        maxTurns,
        target: this.ctx.target,
        scanId: base.agent_id,
        workerTree: this._workerTree,
        workerFindings: this._workerFindings,
        persistDelegatedFinding: this.delegatedFindingPersistence(signal),
        updateDelegatedFinding: this.delegatedFindingStatusUpdate(signal),
        authConfig: this.usesTargetIdentity(this.ctx.target) ? this.ctx.authConfig : undefined,
        costLedger: this.ctx.costLedger,
        requirePricedUsage: this.ctx.requirePricedUsage,
        costCeilingUsd: this.ctx.costCeilingUsd,
        costModel: rt.resolvedModel?.() ?? this.ctx.costModel,
        scopePath: this._workspaceIdentity?.scopePath ?? this.ctx.scopePath,
        workspaceIdentity: this._workspaceIdentity,
        approvals: this.ctx.approvals,
        approveTool: this.ctx.approveTool,
        consoleSession: this.ctx.consoleSession,
        workerPolicy,
        webSearchEnabled: this.ctx.webSearchEnabled,
        workspaceRoot: this.ctx.workspaceRoot,
        skillDiscoveryOptions: this.ctx.skillDiscoveryOptions,
        skillAuthoring: this.ctx.skillAuthoring,
        // `native-loop.ts` copies this straight onto the child's ToolContext,
        // which is where the child messaging tools read it from. Declared
        // there as `unknown`, hence the cast on the config literal below.
        ...(childMessaging ? { agentMessaging: childMessaging } : {}),
      } as Parameters<typeof runNativeAgentLoop>[0]["config"],
      runtime: rt,
      db: null,
      signal,
      getPendingUserMessages: childMessaging
        ? () => renderInboundBatch(drainInbox(childMessaging.projectPath, base.agent_id, childMessaging.homeDir)).rendered.map((message) => message.text)
        : undefined,
      onToolUpdate: (turn, toolCalls, toolResults, assistantText, telemetry) => {
        if (signal.aborted) return;
        eventBus.emit("subagent_message", buildSubagentMessage(base, turn, assistantText, toolCalls, toolResults, Date.now(), {
          ...telemetry, partial: true, durationMs: Date.now() - startedAt, model: rt.resolvedModel?.(), provider: rt.resolvedProvider?.(),
        }));
      },
      // Per-turn child progress (Task 1 + Task 2). Fires ONCE per completed
      // child turn — the right granularity for a "what is this child doing"
      // indicator, and deliberately NOT per token/delta (that channel is
      // high-volume and the parent UI does not need it). This closure is the
      // ONLY place that knows both the child's unique `agent_id` (from `base`)
      // and its per-turn tool calls, which is why the emission lives here and
      // not in the child's own tool handlers. `buildSubagentProgress` reads
      // only tool NAMES + the report_status line — never args or output.
      onTurn: (turn, toolCalls, toolResults, assistantText, telemetry) => {
        if (signal.aborted) return;
        eventBus.emit(
          "subagent_progress",
          buildSubagentProgress(base, turn, maxTurns, toolCalls),
        );
        // The full per-turn transcript (assistant prose + tools) so the TUI
        // can render a focused child identically to the main agent. Sibling
        // of the coarse progress ping above; both are bounded.
        eventBus.emit(
          "subagent_message",
          buildSubagentMessage(base, turn, assistantText, toolCalls, toolResults, Date.now(), {
            ...telemetry, durationMs: Date.now() - startedAt, model: rt.resolvedModel?.(), provider: rt.resolvedProvider?.(),
          }),
        );
      },
    }));

    signal.throwIfAborted();

    // A finished invocation is not necessarily a fulfilled task.
    this.emitWorkerLifecycle({ ...base,
    status: state.errorExit ? "failed" as const : "completed" as const,
    turns: state.turnCount,
    findings: state.findings.length,
    summary: state.summary,
    done: state.done,
    completion_reason: state.errorExit ? "error" : state.costCeilingExceeded ? "cost_limit" : state.outputCapExit ? "output_limit" : state.earlyStopNoProgress ? "early_stop" : state.done ? "done" : "turn_limit",
    ...(state.errorExit ? { error: state.errorExit.error } : {}),
    ...(state.totalUsage && (state.totalUsage.inputTokens > 0 || state.totalUsage.outputTokens > 0) ? { usage: state.totalUsage } : {}),
    durationMs: Date.now() - startedAt,
    model: rt.resolvedModel?.(), provider: rt.resolvedProvider?.(), });
    if (state.errorExit) {
      return { ok: false, agent_id: base.agent_id, error: state.errorExit.error, findings: state.findings, turns: state.turnCount };
    }

    return {
      ok: true,
      agent_id: base.agent_id,
      findings: state.findings,
      turns: state.turnCount,
      summary: state.summary,
      done: state.done,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const truncated = msg.slice(0, 500);
    this.emitWorkerLifecycle({ ...base,
      ...(childSignal?.aborted
        ? { status: "stopped" as const, summary: "Stopped" }
        : { status: "failed" as const, error: truncated }),
      durationMs: Date.now() - startedAt,
    });
    return { ok: false, agent_id: base.agent_id, error: truncated };
  } finally {
    if (!admittedLease) lease?.release();
  }
}



/**
 * Run ONE task/revive of a persistent agent through the native loop — the
 * `runLoop` injected into `runPersistentAgent`. Mirrors `runOneSubagent`'s loop
 * call (same child tool set, scope/auth/cost inheritance, per-turn progress +
 * transcript events) but WITHOUT the lifecycle emits — `runPersistentAgent`
 * owns running/parked/completed/failed. A revive folds the delivered messages
 * into the prompt through `renderInboundBatch`, the same sanitize+fence+
 * attribute chokepoint `check_messages` uses, so a peer message can't inject.
 * Findings merge straight into the shared context (single-threaded pushes).
 */
export async function runPersistentLoopOnce(
  this: SubagentHost,
  base: SubagentLifecycleBase,
  maxTurns: number | undefined,
  childMessaging: MessagingRuntime | undefined,
  task?: string,
  messages?: readonly HubMessage[],
  turnOffset = 0,
  selection?: SubagentModelSelection,
  signal?: AbortSignal,
  expectedWorkspace?: ExpectedWorkspace,
  batchContext?: string,
  previousSummary?: string,
  allowedTools?: readonly string[],
  allowedHttpMethods?: readonly WorkflowHttpMethod[],
  workerPolicy?: WorkerPolicy,
): Promise<SubagentRunReport> {
  const startedAt = Date.now();
  signal?.throwIfAborted();
  if (expectedWorkspace) assertExpectedWorkspace(expectedWorkspace, this.ctx.scopePath);
  if (!this._childRuntimeFactory) throw new Error("Parent runtime does not support subagent inference");
  const { runNativeAgentLoop } = await this.loadSubagentDeps();
  signal?.throwIfAborted();
  const rt = await this._childRuntimeFactory(SUBAGENT_MODEL_TIMEOUT_MS, selection);
  signal?.throwIfAborted();
  if (!(await rt.isAvailable())) throw new Error("No API key available for persistent agent");
  signal?.throwIfAborted();

  const subTools = this.subagentTools(childMessaging, base.agent_id).filter(tool => allowedTools === undefined || allowedTools.includes(tool.name));
  const delegationSystemPrompt = this.ctx.delegationSystemPrompt ?? `You are a focused ${this.ctx.role ?? "attack"} agent.`;

  const preamble =
    messages && messages.length > 0
      ? `You are ${base.name}, continuing the same assignment: ${base.task}\n\n${previousSummary ? renderInboundBatch([{ id: "previous-report", from: base.agent_id, to: base.agent_id, body: clampOutboundBody(previousSummary).body, ts: 0 }]).rendered.map(item => item.text).join("\n\n") : ""}\n\nNew messages:\n\n${renderInboundBatch(messages)
          .rendered.map((r) => r.text)
          .join("\n\n")}\n\nAct on them using only provided tools. ${subTools.some(tool => tool.name === "send_message") ? "Reply with send_message." : ""} ${this.subagentCompletionInstructions(subTools)} You will PARK again afterwards.`
      : `You are ${base.name}, a persistent agent. Your task:\n\n${task ?? base.task}\n\n${this.subagentCompletionInstructions(subTools)} You will then PARK and can be revived by a message.`;

  this._workspaceIdentity ??= captureWorkspaceIdentity(this.ctx.scopePath);
  if (this._workspaceIdentity) assertWorkspaceIdentity(this._workspaceIdentity, this.ctx.scopePath);
  if (expectedWorkspace) assertExpectedWorkspace(expectedWorkspace, this.ctx.scopePath);
  const state = await withWorkflowAuditExecutionPolicy(allowedTools === undefined && allowedHttpMethods === undefined ? undefined : { instructions: "", ...(allowedTools !== undefined ? { allowedAgentTools: allowedTools } : {}), ...(allowedHttpMethods !== undefined ? { allowedHttpMethods } : {}) }, () => runNativeAgentLoop({
    config: {
      role: this.ctx.role ?? "attack",
      systemPrompt: `${delegationSystemPrompt}\n\n${batchContext ? `Shared context:\n${batchContext}\n\n` : ""}${preamble}${renderSubagentMessagingPrompt(childMessaging)}`,
      delegationSystemPrompt,
      tools: subTools,
      maxTurns,
      target: this.ctx.target,
      scanId: base.agent_id,
      workerTree: this._workerTree,
      workerFindings: this._workerFindings,
      persistDelegatedFinding: this.delegatedFindingPersistence(signal),
      updateDelegatedFinding: this.delegatedFindingStatusUpdate(signal),
      authConfig: this.usesTargetIdentity(this.ctx.target) ? this.ctx.authConfig : undefined,
      costLedger: this.ctx.costLedger,
      requirePricedUsage: this.ctx.requirePricedUsage,
      costCeilingUsd: this.ctx.costCeilingUsd,
      costModel: rt.resolvedModel?.() ?? this.ctx.costModel,
      scopePath: this._workspaceIdentity?.scopePath ?? this.ctx.scopePath,
      workspaceIdentity: this._workspaceIdentity,
      approvals: this.ctx.approvals,
      approveTool: this.ctx.approveTool,
      consoleSession: this.ctx.consoleSession,
      workerPolicy,
      webSearchEnabled: this.ctx.webSearchEnabled,
      workspaceRoot: this.ctx.workspaceRoot,
      skillDiscoveryOptions: this.ctx.skillDiscoveryOptions,
      skillAuthoring: this.ctx.skillAuthoring,
      ...(childMessaging ? { agentMessaging: childMessaging } : {}),
    } as Parameters<typeof runNativeAgentLoop>[0]["config"],
    runtime: rt,
    db: null,
    signal,
    getPendingUserMessages: childMessaging
      ? () => renderInboundBatch(drainInbox(childMessaging.projectPath, base.agent_id, childMessaging.homeDir)).rendered.map((message) => message.text)
      : undefined,
    onToolUpdate: (turn, toolCalls, toolResults, assistantText, telemetry) => {
      if (signal?.aborted) return;
      eventBus.emit("subagent_message", buildSubagentMessage(base, turnOffset + turn, assistantText, toolCalls, toolResults, Date.now(), {
        ...telemetry, partial: true, durationMs: Date.now() - startedAt, model: rt.resolvedModel?.(), provider: rt.resolvedProvider?.(),
      }));
    },
    onTurn: (turn, toolCalls, toolResults, assistantText, telemetry) => {
      if (signal?.aborted) return;
      eventBus.emit("subagent_progress", buildSubagentProgress(base, turnOffset + turn, maxTurns, toolCalls));
      eventBus.emit(
        "subagent_message",
        buildSubagentMessage(base, turnOffset + turn, assistantText, toolCalls, toolResults, Date.now(), {
          ...telemetry, durationMs: Date.now() - startedAt, model: rt.resolvedModel?.(), provider: rt.resolvedProvider?.(),
        }),
      );
    },
  }));

  signal?.throwIfAborted();
  this.mergeSubagentFindings(state.findings ?? [], this._workerFindings);
  if (state.errorExit) throw new Error(state.errorExit.error);
  return {
    turns: turnOffset + state.turnCount, summary: state.summary, done: state.done,
    ...(state.totalUsage && (state.totalUsage.inputTokens > 0 || state.totalUsage.outputTokens > 0) ? { usage: state.totalUsage } : {}),
    durationMs: Date.now() - startedAt, model: rt.resolvedModel?.(), provider: rt.resolvedProvider?.(),
    completion_reason: state.costCeilingExceeded ? "cost_limit" : state.outputCapExit ? "output_limit" : state.earlyStopNoProgress ? "early_stop" : state.done ? "done" : "turn_limit",
  };
}


/**
 * Session-owned worker lifecycle used by canonical background delegation
 * and the retained compatibility alias. Runs, parks, and revives on messages.
 * See `hub/supervisor.ts`. Returns
 * immediately with the agent's id + name. Its lifetime belongs to the audit,
 * not a transient spawning invocation. Stops drain its owned subtree.
 * Descendants inherit this invocation's role and bounded tool capabilities.
 */
export async function spawnPersistentAgent(this: SubagentHost, args: Record<string, unknown>, prepared?: {
  base: SubagentLifecycleBase;
  lease: ReturnType<AuditWorkerTree["acquire"]>;
  messaging?: MessagingRuntime;
  expectedWorkspace?: ExpectedWorkspace;
  context?: string;
}): Promise<ToolResult> {
  const parsed = validateSpawnPersistentAgentArgs(args, this.ctx.consoleSession ? null : 40);
  if (!parsed.ok) {
    this.recordToolHealth({
      tool: "spawn_persistent_agent",
      category: "error",
      message: parsed.error,
    });
    return { success: false, output: null, error: parsed.error };
  }
  let allowedTools: string[] | undefined;
  try { allowedTools = this.admittedSubagentTools(parsed.args.allowedTools); }
  catch (error) { return { success: false, output: null, error: (error as Error).message }; }
  const allowedHttpMethods = this.admittedSubagentHttpMethods(parsed.args.allowedHttpMethods);
  const workerPolicy = snapshotWorkerPolicy(this.ctx.workerPolicy);
  const { task, name, role, model } = parsed.args;
  const maxTurns = this.admittedSubagentMaxTurns(parsed.args.maxTurns);
  const selection: SubagentModelSelection = { role, model };

  const base = prepared?.base ?? this.buildSubagentLifecycleBase(task, maxTurns, name);
  const displayName = base.name;

  const parentMessaging = messagingRuntimeOf(this.ctx);
  const childMessaging: MessagingRuntime | undefined = prepared?.messaging ?? (parentMessaging
    ? {
        selfId: base.agent_id,
        selfRole: "child",
        parentId: parentMessaging.selfId,
        operatorId: parentMessaging.operatorId,
        siblingPrefix: subagentSiblingPrefix(this.ctx.scanId),
        siblingChannelEnabled: parentMessaging.siblingChannelEnabled,
        operatorChannelEnabled: parentMessaging.operatorChannelEnabled,
        projectPath: parentMessaging.projectPath,
        homeDir: parentMessaging.homeDir,
      }
    : undefined);

  const lifetime = prepared?.lease ?? this.acquireWorker(base);
  this._backgroundAgentQueue ??= new BackgroundAgentQueue(subagentConcurrency());
  const queue = this._backgroundAgentQueue;
  let currentStatus: SubagentLifecyclePayload["status"] = "queued";
  this.emitWorkerLifecycle({ ...base, status: "queued" });
  let lastRun: SubagentRunReport = {};

  const sleep = (ms: number) => new Promise<void>((resolve) => {
    if (lifetime.signal.aborted) { resolve(); return; }
    const finish = () => {
      clearTimeout(timer);
      lifetime.signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    lifetime.signal.addEventListener("abort", finish, { once: true });
  });
  const run = runPersistentAgent(task, {
    now: () => Date.now(),
    sleep,
    aborted: () => lifetime.signal.aborted,
    hasPendingWork: () => this._workerTree.peers(base.agent_id).length > 0,
    park: { pollMs: PERSIST_POLL_MS, idleTtlMs: PERSIST_IDLE_TTL_MS, maxRevives: PERSIST_MAX_REVIVES },
    drain: () =>
      childMessaging ? drainInbox(childMessaging.projectPath, base.agent_id, childMessaging.homeDir) : [],
    emit: (status) => {
      // A run waiting for an execution slot remains queued, not running.
      if (status === "running") {
        if (currentStatus !== "queued" && currentStatus !== "running") {
          currentStatus = "queued";
          this.emitWorkerLifecycle({ ...base, ...lastRun,
            status: lifetime.signal.aborted ? "stopped" : "queued" });
        }
        return;
      }
      currentStatus = lifetime.signal.aborted ? "stopped" : status;
      this.emitWorkerLifecycle({ ...base, ...lastRun,
        status: currentStatus });
    },
    runLoop: async ({ task: t, messages }) => {
      try {
        lastRun = await queue.run(lifetime.signal, async () => {
          currentStatus = "running";
          this.emitWorkerLifecycle({ ...base, status: "running" });
          return this.runPersistentLoopOnce(base, maxTurns, childMessaging, t, messages,
            lastRun.turns ?? 0, selection, lifetime.signal, prepared?.expectedWorkspace, prepared?.context, lastRun.summary, allowedTools, allowedHttpMethods, workerPolicy);
        });
      } catch (error) {
        lastRun = { ...lastRun, done: false, completion_reason: "error", summary: error instanceof Error ? error.message : String(error) };
        throw error;
      } finally {
        if (!lifetime.signal.aborted && childMessaging?.parentId && lastRun.summary) {
          const ts = Date.now();
          const { body } = clampOutboundBody(`${displayName} ${lastRun.done ? "finished" : "stopped"}. Full transcript: ${base.agent_id}\n${lastRun.summary}`);
          const message: HubMessage = { id: newMessageId(ts), from: base.agent_id, to: childMessaging.parentId, body, ts };
          let delivered = sendMessage(childMessaging.projectPath, message, childMessaging.homeDir, { overflow: "reject" });
          // Completion delivery must not evict another child's unread result.
          // Wait outside the inference slot so a large fan-out keeps making
          // progress while its coordinator consumes earlier notifications.
          while (!delivered.ok && delivered.reason === "inbox-full" && !lifetime.signal.aborted) {
            await sleep(PERSIST_POLL_MS);
            if (!lifetime.signal.aborted) delivered = sendMessage(childMessaging.projectPath, message, childMessaging.homeDir, { overflow: "reject" });
          }
          if (!lifetime.signal.aborted) {
            if (delivered.ok) eventBus.emit("peer_message", { ...message, kind: "peer" });
            else lastRun = { ...lastRun, summary: `${lastRun.summary}\nParent notification could not be delivered (${delivered.reason}).` };
          }
        }
      }
    },
  });
  void run.then(lifetime.release, lifetime.release);

  return {
    success: true,
    output: {
      spawned: true,
      agent_id: base.agent_id,
      name: displayName,
      task,
      note: childMessaging
        ? `Agent "${displayName}" is running in the background. Results are sent to the parent; you may continue working. The agent stays available for follow-ups through enabled messaging routes or operator agent controls.`
        : `Agent "${displayName}" is running without a parent messaging route. Inspect its retained lifecycle and transcript through the host's agent controls.`,
    },
  };
}
