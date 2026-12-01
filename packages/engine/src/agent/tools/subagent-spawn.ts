/**
 * The `spawn_agent` / `spawn_agents` entry points: agent management ops, blocking and background delegation, and
 * result collection. Moved verbatim from `ToolExecutor`; each function runs with `this` bound to the executor's
 * `SubagentHost`.
 */
import { subagentBatchLimit, subagentConcurrency } from "../subagent-limits.js";
import { assertExpectedWorkspace, type ExpectedWorkspace } from "../workspace-identity.js";
import { type WorkflowHttpMethod } from "../../workflow-execution-policy.js";
import { SubagentModelSelection } from "../../runtime/types.js";
import { newMessageId, sendMessage, type HubMessage } from "../../hub/mailbox.js";
import { agentTaskLabel } from "../../hub/name-generator.js";
import { clampOutboundBody } from "../agent-messaging.js";
import { mapWithConcurrency } from "../../concurrency.js";
import { messagingRuntimeOf, buildSiblingMessagingBatch, subagentWorkspaceSchema, subagentModelSelectionSchema, validateSpawnPersistentAgentArgs, type SubagentOutcome, type SubagentLifecycleBase } from "./subagents.js";
import type { ToolResult, ToolResultMeta } from "../types.js";
import { eventBus } from "../../events/bus.js";
import { AuditWorkerTree } from "../worker-tree.js";
import type { SubagentHost } from "./subagent-host.js";



/** One delegation surface; live console sessions default to session-owned jobs. */
export async function spawnAgent(this: SubagentHost, args: Record<string, unknown>): Promise<ToolResult> {
  const fail = (error: string): ToolResult => ({ success: false, output: null, error });
  const op = args.op ?? "spawn";
  if (!["spawn", "list", "get", "stop", "stop_all"].includes(op as string)) return fail("Unsupported agent operation");
  if (op !== "spawn") {
    if (Object.keys(args).some(key => !["op", "agent_id"].includes(key))) return fail("Agent management accepts only op and agent_id");
    if ((op === "get" || op === "stop") && (typeof args.agent_id !== "string" || !args.agent_id.trim())) return fail("agent_id is required");
    if ((op === "list" || op === "stop_all") && args.agent_id !== undefined) return fail("agent_id is not accepted for this operation");
    const before = this._workerTree.snapshot(this.ctx.scanId);
    const worker = before.workers.find(worker => worker.id === args.agent_id);
    if ((op === "get" || op === "stop") && !worker) return fail("Worker is not owned by this coordinator or its retained record is unavailable");
    if (op === "get") return { success: true, output: { worker } };
    const drained = op === "stop" && worker!.subtreeLive ? await this._workerTree.stop(worker!.id, this.ctx.scanId) : false;
    if (op === "stop_all") await this._workerTree.stopAll(this.ctx.scanId);
    const snapshot = this._workerTree.snapshot(this.ctx.scanId);
    if (op === "stop") return { success: true, output: { worker: snapshot.workers.find(entry => entry.id === worker!.id) ?? null, cleanupDrained: drained || !worker!.subtreeLive, alreadyTerminal: !worker!.subtreeLive } };
    const counts = Object.fromEntries(["queued", "running", "parked", "stopping", "completed", "failed", "stopped", "unknown"].map(status => [status, snapshot.workers.filter(entry => entry.status === status).length]));
    return { success: true, output: { ...snapshot, counts, live: snapshot.workers.filter(entry => entry.live).length,
      retainedTerminal: snapshot.workers.filter(entry => !entry.subtreeLive).length, pendingAncestors: snapshot.workers.filter(entry => !entry.live && entry.subtreeLive).length, effects: "unknown" } };
  }
  const batch = args.tasks !== undefined;
  if ((args.task !== undefined) === batch) return fail("Provide exactly one of task or tasks");
  if (args.wait !== undefined && typeof args.wait !== "boolean") return fail("wait must be a boolean");
  if (args.context !== undefined && typeof args.context !== "string") return fail("context must be a string");
  const entries = batch ? args.tasks : [args];
  if (!Array.isArray(entries) || !entries.length) return fail("tasks must be a non-empty array");
  if (entries.length > subagentBatchLimit()) return fail(`Too many subagents: maximum ${subagentBatchLimit()}`);
  if (batch && ["name", "model", "role", "max_turns", "expected_workspace", "allowed_tools", "allowed_http_methods"].some(key => args[key] !== undefined)) {
    return fail("Put name, model, role, max_turns, expected_workspace, allowed_tools and allowed_http_methods inside each tasks entry");
  }
  const specs: Array<{ args: Record<string, unknown>; task: string; name?: string; maxTurns: number | undefined; expectedWorkspace?: ExpectedWorkspace }> = [];
  for (let i = 0; i < entries.length; i++) {
    const parsed = validateSpawnPersistentAgentArgs(entries[i], this.ctx.consoleSession ? null : 40);
    if (!parsed.ok) return fail(`tasks[${i}]: ${parsed.error}`);
    if (!parsed.args.task.trim()) return fail(`tasks[${i}].task must not be blank`);
    try { this.admittedSubagentTools(parsed.args.allowedTools); }
    catch (error) { return fail(`tasks[${i}]: ${(error as Error).message}`); }
    const workspace = subagentWorkspaceSchema.safeParse(entries[i]);
    if (!workspace.success) return fail(`tasks[${i}]: Invalid expected workspace`);
    try { if (workspace.data.expected_workspace) assertExpectedWorkspace(workspace.data.expected_workspace, this.ctx.scopePath); }
    catch (error) { return fail(`tasks[${i}]: ${(error as Error).message}`); }
    specs.push({ args: entries[i] as Record<string, unknown>, ...parsed.args, maxTurns: this.admittedSubagentMaxTurns(parsed.args.maxTurns), expectedWorkspace: workspace.data.expected_workspace });
  }
  const parentMessaging = messagingRuntimeOf(this.ctx);
  if (args.agent_id !== undefined) {
    if (batch || typeof args.agent_id !== "string" || !args.agent_id.trim()) return fail("agent_id requires one task follow-up");
    if (args.wait === true || ["context", "name", "model", "role", "max_turns", "expected_workspace", "allowed_tools", "allowed_http_methods"].some(key => args[key] !== undefined)) {
      return fail("A follow-up keeps its worker's existing scope and model; provide only agent_id, task and optional wait:false");
    }
    if (!parentMessaging || !this._workerTree.peers(this.ctx.scanId).includes(args.agent_id)) {
      return fail("The agent is not an available directly owned worker in this session");
    }
    const ts = Date.now();
    const message: HubMessage = { id: newMessageId(ts), from: parentMessaging.selfId,
      to: args.agent_id, body: clampOutboundBody(specs[0].task).body, ts };
    const delivery = sendMessage(parentMessaging.projectPath, message, parentMessaging.homeDir, { overflow: "reject" });
    if (!delivery.ok) return fail(`Follow-up could not be delivered (${delivery.reason})`);
    eventBus.emit("peer_message", { ...message, kind: "peer" });
    return { success: true, output: { agent_id: args.agent_id, continued: true, background: true } };
  }
  const wait = args.wait ?? !(this.ctx.consoleSession && parentMessaging);
  if (wait) return batch ? this.spawnAgents(args) : this.spawnAgentBlocking(args);
  if (!parentMessaging) return fail("Background delegation requires a parent result-delivery route; use wait: true in this host");
  subagentConcurrency(); // Reject bad configuration before any worker is registered.
  const leases: Array<{ base: SubagentLifecycleBase; lease: ReturnType<AuditWorkerTree["acquire"]> }> = [];
  try {
    // Reserve the entire batch before starting any child. Failure admits none.
    for (const spec of specs) {
      const base = this.buildSubagentLifecycleBase(spec.task, spec.maxTurns, spec.name);
      leases.push({ base, lease: this.acquireWorker(base) });
    }
  } catch (error) {
    for (const item of leases) item.lease.release();
    return fail((error as Error).message);
  }
  const messaging = buildSiblingMessagingBatch({
    agentIds: leases.map(item => item.base.agent_id),
    livePeers: () => this._workerTree.peers(this.ctx.scanId),
    scanId: this.ctx.scanId,
    siblingChannelEnabled: parentMessaging.siblingChannelEnabled,
    projectPath: parentMessaging.projectPath,
    homeDir: parentMessaging.homeDir,
    parentId: parentMessaging.selfId,
    operatorId: parentMessaging.operatorId,
    operatorChannelEnabled: parentMessaging.operatorChannelEnabled,
  });
  const launched: unknown[] = [];
  try {
    for (let i = 0; i < specs.length; i++) {
      const result = await this.spawnPersistentAgent(specs[i].args, {
        ...leases[i], messaging: messaging[i], expectedWorkspace: specs[i].expectedWorkspace,
        context: typeof args.context === "string" ? args.context : undefined,
      });
      if (!result.success) throw new Error(result.error ?? "Agent dispatch failed");
      launched.push(result.output);
    }
  } catch (error) {
    // Unstarted reservations have no runner to release them during stop.
    for (const item of leases.slice(launched.length)) item.lease.release();
    await Promise.all(leases.slice(0, launched.length).map(item => this._workerTree.stop(item.base.agent_id, this.ctx.scanId)));
    return fail((error as Error).message);
  }
  return batch ? { success: true, output: { spawned: launched.length, background: true, agents: launched } }
    : { success: true, output: { ...(launched[0] as object), background: true } };
}


export async function spawnAgentBlocking(this: SubagentHost, args: Record<string, unknown>): Promise<ToolResult> {
  const task = args.task as string;
  if (!task) return { success: false, output: null, error: "Task description is required" };
  const selection = subagentModelSelectionSchema.safeParse(args);
  if (!selection.success) return { success: false, output: null, error: selection.error.issues[0]?.message ?? "Invalid model selection" };
  const workspace = subagentWorkspaceSchema.safeParse(args);
  if (!workspace.success) return { success: false, output: null, error: workspace.error.issues[0]?.message ?? "Invalid expected workspace" };
  try { if (workspace.data.expected_workspace) assertExpectedWorkspace(workspace.data.expected_workspace, this.ctx.scopePath); }
  catch (error) { return { success: false, output: null, error: (error as Error).message }; }


  const parsed = validateSpawnPersistentAgentArgs(args, this.ctx.consoleSession ? null : 40);
  if (!parsed.ok) return { success: false, output: null, error: parsed.error };
  let allowedTools: string[] | undefined;
  try { allowedTools = this.admittedSubagentTools(parsed.args.allowedTools); }
  catch (error) { return { success: false, output: null, error: (error as Error).message }; }

  const maxTurns = this.admittedSubagentMaxTurns((args.max_turns as number | undefined) ?? (this.ctx.consoleSession ? undefined : 40));
  const base = this.buildSubagentLifecycleBase(task, maxTurns, typeof args.name === "string" ? args.name : undefined);

  const lease = this.acquireWorker(base, true);
  try {
  // queued — before any async setup
  this.emitWorkerLifecycle({ ...base, status: "queued" as const });

  const outcome = await this.runOneSubagent(task, maxTurns, base, undefined, undefined, selection.data, lease, typeof args.context === "string" ? args.context : undefined, workspace.data.expected_workspace, allowedTools, this.admittedSubagentHttpMethods(parsed.args.allowedHttpMethods));
  // Preserve accepted findings even if a later model request failed.
  const isCancelled = this._workerTree.isPublicationCancelled(outcome.agent_id);
  if (!isCancelled) {
    this.mergeSubagentFindings(outcome.findings ?? []);
    this._workerTree.settlePublication(outcome.agent_id, true);
  } else {
    this._workerTree.settlePublication(outcome.agent_id, false);
  }
  if (!outcome.ok || isCancelled) {
    return { success: false, output: null, error: !outcome.ok ? outcome.error : "Worker stopped by operator" };
  }


  return {
    success: true,
    output: {
      agent_id: outcome.agent_id,
      turns: outcome.turns,
      findings: outcome.findings.length,
      summary: outcome.summary,
      done: outcome.done,
    },
  };
  } finally {
    this._workerTree.settlePublication(base.agent_id, false);
    lease.release();
  }
}


/**
 * Fan out into N subagents that run CONCURRENTLY (bounded), instead of the
 * one-at-a-time `spawn_agent`. Each child is isolated: one failing does NOT
 * kill the batch (`runOneSubagent` never throws), and findings merge back
 * post-join in input order — never mid-flight — so there are no concurrent
 * writers to `this.ctx.findings`. The shared cost ledger + ceiling threaded
 * into each child means the ceiling binds the whole batch collectively: every
 * concurrent child adds only its own turn's usage and reads the shared total,
 * so the batch trips within one in-flight turn per active child of the
 * collective spend crossing the ceiling (same overshoot bound as the verify
 * wave).
 */
export async function spawnAgents(this: SubagentHost, args: Record<string, unknown>): Promise<ToolResult> {
  if (args.allowed_tools !== undefined || args.allowed_http_methods !== undefined) {
    return { success: false, output: null, error: "Put allowed_tools and allowed_http_methods inside each tasks entry" };
  }
  const rawTasks = args.tasks;
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    return {
      success: false,
      output: null,
      error: "tasks must be a non-empty array of { task, max_turns? }",
    };
  }
  const batchLimit = subagentBatchLimit();
  // Reject bad engine configuration before publishing any queued workers.
  const concurrency = subagentConcurrency();
  if (rawTasks.length > batchLimit) {
    return {
      success: false,
      output: null,
      error: `Too many subagents: ${rawTasks.length} requested, max ${batchLimit} per spawn_agents call`,
    };
  }

  // Batch shared-context Markdown (`# Goal / # Constraints / # Contract`),
  // mirrored onto the display-only Task card. Never touches execution.
  const batchContext = typeof args.context === "string" && args.context.trim() ? args.context : undefined;

  // Normalize + validate each task entry before any side effect.
  const specs: Array<{ task: string; maxTurns: number | undefined; base: SubagentLifecycleBase; selection: SubagentModelSelection; allowedTools?: string[]; allowedHttpMethods?: WorkflowHttpMethod[]; expectedWorkspace?: ExpectedWorkspace; lease?: ReturnType<AuditWorkerTree["acquire"]> }> = [];
  for (let i = 0; i < rawTasks.length; i++) {
    const entry = rawTasks[i] as Record<string, unknown> | undefined;
    const task = entry?.task;
    if (typeof task !== "string" || !task.trim()) {
      return {
        success: false,
        output: null,
        error: `tasks[${i}].task is required and must be a non-empty string`,
      };
    }
    const selection = subagentModelSelectionSchema.safeParse(entry);
    if (!selection.success) return { success: false, output: null, error: `tasks[${i}]: ${selection.error.issues[0]?.message ?? "Invalid model selection"}` };
    const workspace = subagentWorkspaceSchema.safeParse(entry);
    if (!workspace.success) return { success: false, output: null, error: `tasks[${i}]: ${workspace.error.issues[0]?.message ?? "Invalid expected workspace"}` };
    try { if (workspace.data.expected_workspace) assertExpectedWorkspace(workspace.data.expected_workspace, this.ctx.scopePath); }
    catch (error) { return { success: false, output: null, error: `tasks[${i}]: ${(error as Error).message}` }; }
    const limits = validateSpawnPersistentAgentArgs(entry, this.ctx.consoleSession ? null : 40);
    if (!limits.ok) return { success: false, output: null, error: `tasks[${i}]: ${limits.error}` };
    let allowedTools: string[] | undefined;
    try { allowedTools = this.admittedSubagentTools(limits.args.allowedTools); }
    catch (error) { return { success: false, output: null, error: `tasks[${i}]: ${(error as Error).message}` }; }
    const maxTurns = this.admittedSubagentMaxTurns(limits.args.maxTurns);
    specs.push({ task, maxTurns, allowedTools, allowedHttpMethods: this.admittedSubagentHttpMethods(limits.args.allowedHttpMethods), base: this.buildSubagentLifecycleBase(task, maxTurns), selection: selection.data, expectedWorkspace: workspace.data.expected_workspace });
  }

  // Reserve queued work too, so stop-all cannot miss later concurrency waves.
  const publicationGate = this._workerTree.registerPublicationGate(this.ctx.scanId);
  try {
    for (const spec of specs) {
      spec.lease = this.acquireWorker(spec.base, true);
    }

  // Resolve the shared deps ONCE before fanning out, so no child sits on the
  // concurrent first-`import()` path.
  const deps = await this.loadSubagentDeps();

  // Seed sibling (child↔child) messaging for the WHOLE batch BEFORE fan-out,
  // so each concurrent child knows (and may address) its siblings by default —
  // self-contained, no TUI wiring required. See `buildSiblingMessagingBatch`
  // for the security model (gated + batch-scoped + inert prose only).
  //
  // The sibling channel is default-ON, gated by the operator setting: when the
  // parent has a messaging runtime (TUI-wired), mirror its
  // `siblingChannelEnabled`; otherwise (console — no parent runtime) read an
  // optional `allowSubagentPeerMessaging` off the context if present, default
  // TRUE. Setting it `false` disables child↔child entirely. The mailbox is the
  // SAME shared spool (keyed by projectPath+homeDir) the child derivation
  // already copies — reused here from the parent runtime, or `process.cwd()`
  // (the same key the parent TUI uses) when there is no parent runtime.
  const parentMessaging = messagingRuntimeOf(this.ctx);
  const siblingChannelEnabled =
    parentMessaging?.siblingChannelEnabled ??
    ((this.ctx as { allowSubagentPeerMessaging?: boolean }).allowSubagentPeerMessaging ?? true);
  const batchMessaging = buildSiblingMessagingBatch({
    agentIds: specs.map((s) => s.base.agent_id),
    livePeers: () => this._workerTree.peers(this.ctx.scanId),
    scanId: this.ctx.scanId,
    siblingChannelEnabled,
    projectPath: parentMessaging?.projectPath ?? process.cwd(),
    homeDir: parentMessaging?.homeDir,
    parentId: parentMessaging?.selfId,
    operatorId: parentMessaging?.operatorId,
    operatorChannelEnabled: parentMessaging?.operatorChannelEnabled ?? false,
  });
  const messagingById = new Map(batchMessaging.map((m) => [m.selfId, m]));

  // queued — emit for ALL children up front so the whole fan-out is visible
  // immediately, before the concurrency cap lets only some start running.
  for (const spec of specs) {
    this.emitWorkerLifecycle({ ...spec.base, status: "queued" as const });
  }

  const callerSignal = this._executionContext.getStore()?.signal;

  // Run bounded-concurrently. `runOneSubagent` encodes failure in its return
  // value (never throws), so one child failing leaves the pool — and its
  // siblings — untouched; `mapWithConcurrency` preserves input order.
  const rawOutcomes = await mapWithConcurrency(
    specs,
    concurrency,
    async (spec) => {
      try {
        return await this.runOneSubagent(
          spec.task,
          spec.maxTurns,
          spec.base,
          deps,
          messagingById.get(spec.base.agent_id),
          spec.selection,
          spec.lease,
          batchContext,
          spec.expectedWorkspace,
          spec.allowedTools,
          spec.allowedHttpMethods,
        );
      } finally {
        spec.lease?.release();
        spec.lease = undefined;
      }
    },
    callerSignal,
  );

  const outcomes: SubagentOutcome[] = new Array(specs.length);
  for (let i = 0; i < specs.length; i++) {
    const outcome = rawOutcomes[i];
    if (outcome) {
      outcomes[i] = outcome;
    } else {
      const spec = specs[i];
      this.emitWorkerLifecycle({
        ...spec.base,
        status: "stopped" as const,
        summary: "Stopped",
        durationMs: 0,
      });
      spec.lease?.release();
      spec.lease = undefined;
      this._workerTree.settlePublication(spec.base.agent_id, false);
      outcomes[i] = {
        ok: false,
        agent_id: spec.base.agent_id,
        error: "Stopped before dispatch",
      };
    }
  }

  // Merge findings AFTER the pool has fully joined — single-threaded, in
  // index order — so concurrent children never race on `this.ctx.findings`.
  // Keep admission leases until publication ends: a resolved stop must not
  // be followed by a late merge from an already completed concurrency wave.
  const perChild = outcomes.map((outcome, index) => {
    const spec = specs[index];
    const isCancelled = this._workerTree.isPublicationCancelled(outcome.agent_id);
    if (isCancelled) {
      if (outcome.ok) {
        this.emitWorkerLifecycle({
          ...spec.base,
          status: "stopped" as const,
          summary: "Stopped by operator",
          durationMs: 0,
        });
      }
      this._workerTree.settlePublication(outcome.agent_id, false);
      return {
        index,
        agent_id: outcome.agent_id,
        ok: false as const,
        error: !outcome.ok ? outcome.error : "Worker stopped by operator",
      };
    }
    this.mergeSubagentFindings(outcome.findings ?? []);
    this._workerTree.settlePublication(outcome.agent_id, true);
    if (outcome.ok) {
      return {
        index,
        agent_id: outcome.agent_id,
        ok: true as const,
        findings: outcome.findings.length,
        turns: outcome.turns,
        summary: outcome.summary,
        done: outcome.done,
      };
    }
    return { index, agent_id: outcome.agent_id, ok: false as const, error: outcome.error };
  });

  const succeeded = perChild.filter((c) => c.ok).length;
  // Display-only Task card sidecar (never serialized to the model — see
  // ToolResult.meta). Sub-report bullets come from the dispatched specs; the
  // TODO tree reuses the live plan snapshot verbatim so the CLI can feed it
  // straight into `buildTodoTreeRows`.
  const meta: ToolResultMeta = {
    kind: "task",
    taskLabel: `${specs.length} ${specs.length === 1 ? "agent" : "agents"}`,
    ...(batchContext !== undefined ? { taskContext: batchContext } : {}),
    subReports: specs.map((s) => {
      const brief = agentTaskLabel(s.task);
      return {
        name: s.base.name,
        ...(s.selection.role ? { agent: s.selection.role } : {}),
        ...(brief ? { brief } : {}),
      };
    }),
  };
  return {
    success: true,
    output: {
      spawned: specs.length,
      succeeded,
      failed: specs.length - succeeded,
      agents: perChild,
    },
    meta,
  };
  } finally {
    publicationGate();
    for (const spec of specs) {
      this._workerTree.settlePublication(spec.base.agent_id, false);
      spec.lease?.release();
      spec.lease = undefined;
    }
  }
}
