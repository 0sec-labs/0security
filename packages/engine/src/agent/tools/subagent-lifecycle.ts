/**
 * Subagent lifecycle plumbing: worker lifecycle events, lifecycle bases, worker admission (tools, HTTP methods,
 * turn ceiling), completion instructions, and delegated finding persistence/status updates. Moved verbatim from
 * `ToolExecutor`; each function runs with `this` bound to the executor's `SubagentHost` (see ./subagent-host.ts).
 */
import { getWorkflowAuditExecutionPolicy, type WorkflowHttpMethod } from "../../workflow-execution-policy.js";
import { DelegatedFindingPersistenceResult, DelegatedFindingUpdateResult } from "../types.js";
import { SubagentLifecyclePayload } from "../../events/bus.js";
import { assignAgentName } from "../../hub/name-generator.js";
import { subagentSiblingPrefix, type SubagentLifecycleBase, type SubagentDeps } from "./subagents.js";
import { randomUUID } from "node:crypto";
import type { Finding } from "../../shared/index.js";
import type { ToolDefinition, ToolContext } from "../types.js";
import { findMatchingFindingCandidate } from "../tools-helpers.js";
import { eventBus } from "../../events/bus.js";
import { AuditWorkerTree } from "../worker-tree.js";
import type { SubagentHost } from "./subagent-host.js";

export function emitWorkerLifecycle(this: SubagentHost, payload: SubagentLifecyclePayload): void {
  this._workerTree.observeLifecycle(payload);
  eventBus.emit("subagent_lifecycle", payload);
}


/**
 * Build the shared lifecycle payload base for one subagent: a globally
 * unique `agent_id` (so concurrent children never collide) plus the parent
 * scan id, task, turn budget, and — when the parent is scoped — the inherited
 * scope rules. Split out so both `spawnAgent` and `spawnAgents` mint bases the
 * same way.
 */
export function buildSubagentLifecycleBase(
  this: SubagentHost,
  task: string,
  maxTurns: number | undefined,
  requestedName?: string,
): SubagentLifecycleBase {
  const agent_id = `${subagentSiblingPrefix(this.ctx.scanId)}${randomUUID()}`;
  // Task labels are readable; uniqueness is independent of opaque agent ids.
  const name = assignAgentName(requestedName ?? task, this._assignedAgentNames);
  this._assignedAgentNames.add(name);
  return {
    agent_id,
    name,
    parent_scan_id: this.ctx.scanId,
    task,
    ...(maxTurns !== undefined ? { max_turns: maxTurns } : {}),
  };
}


/**
 * Run ONE subagent to completion and RETURN its outcome rather than throwing
 * or mutating parent state. This is the shared core of both the single-child
 * `spawn_agent` and the concurrent `spawn_agents`; keeping it pure of
 * side-effects on `this.ctx.findings` is what lets the concurrent path merge
 * findings AFTER the pool joins (single-threaded, index-ordered) instead of
 * racing in-child pushes.
 *
 * Lifecycle: the CALLER emits `queued` (so `spawn_agents` can show the whole
 * fan-out as queued up front, before the concurrency cap lets only some
 * start running); this method emits `running` immediately before the loop and
 * exactly one terminal event (`completed` on any normal return — including a
 * cost-ceiling / max-turns partial — or `failed` on a thrown error or missing
 * API key). Net per-child sequence stays queued → running → terminal-once.
 */
/**
 * Resolve the subagent's lazily-imported dependencies once. Callers pass the
 * result into `runOneSubagent` so a concurrent `spawn_agents` batch shares a
 * single resolution instead of each child racing its own first-time
 * `import()`. In production these modules are already cached (the parent runs
 * inside `runNativeAgentLoop`), so this is effectively free.
 */
export async function loadSubagentDeps(this: SubagentHost): Promise<SubagentDeps> {
  // Dynamic import to avoid the tools ↔ native-loop circular dependency.
  const { runNativeAgentLoop } = await import("../native-loop.js");
  return { runNativeAgentLoop };
}


export function acquireWorker(this: SubagentHost, base: SubagentLifecycleBase, trackPublication = false): ReturnType<AuditWorkerTree["acquire"]> {
  return this._workerTree.acquire(base.agent_id, this.ctx.scanId, { ...base, ...(trackPublication ? { publication: true } : {}) });
}


/**
 * Validate before allocating workers. A requested list can only narrow the available tools, bash is always kept,
 * and an admission that would leave a child with no tools is an error, never a silent empty set.
 */
export function admittedSubagentTools(this: SubagentHost, requested: readonly string[] | undefined): string[] | undefined {
  const host = this.ctx.workerPolicy?.allowedTools;
  if (requested === undefined && host === undefined && getWorkflowAuditExecutionPolicy()?.allowedAgentTools === undefined) return undefined;
  const available = new Set(this.subagentTools(undefined).map(tool => tool.name));
  if (requested?.length === 0) throw new Error("allowed_tools would leave this agent with no tools; omit it to give the agent every tool");
  if (requested !== undefined) for (const name of requested) {
    if (!available.has(name)) throw new Error(`allowed_tools contains unavailable tool "${name}"`);
  }
  // Capture effective host + inherited ceilings before any parked revival.
  const effective = requested === undefined ? [...available] : [...new Set([...requested, ...(available.has("bash") ? ["bash"] : [])])];
  const admitted = [...new Set(host === undefined ? effective : effective.filter(tool => host.includes(tool)))];
  if (admitted.length === 0) throw new Error("allowed_tools would leave this agent with no tools; omit it to give the agent every tool");
  return admitted;
}


export function admittedSubagentHttpMethods(this: SubagentHost, requested: readonly WorkflowHttpMethod[] | undefined): WorkflowHttpMethod[] | undefined {
  const inherited = getWorkflowAuditExecutionPolicy()?.allowedHttpMethods;
  const host = this.ctx.workerPolicy?.allowedHttpMethods;
  if (requested === undefined && inherited === undefined && host === undefined) return undefined;
  const candidate = requested ?? inherited ?? host!;
  return [...new Set(candidate.filter(method => (inherited === undefined || inherited.includes(method)) && (host === undefined || host.includes(method))))];
}


export function admittedSubagentMaxTurns(this: SubagentHost, requested: number | undefined): number | undefined {
  const ceiling = this.ctx.workerPolicy?.maxTurns;
  return ceiling === undefined ? requested : Math.min(requested ?? ceiling, ceiling);
}


export function subagentCompletionInstructions(this: SubagentHost, tools: readonly ToolDefinition[]): string {
  const names = new Set(tools.map(tool => tool.name));
  return [
    names.has("bash") ? "You have a shell: use bash to read files, run commands and inspect the folder." : "Use only your provided tools.",
    names.has("spawn_agent") ? "Delegate independent subtasks when useful." : names.has("bash") ? "Delegate independent subtasks with `0 agent run --task ...` when useful." : "",
    names.has("finding") ? "Save evidence-backed findings with finding." : names.has("bash") ? "Save evidence-backed findings with `0 finding add`." : "",
    "Reply in prose with your result when you are finished.",
  ].filter(Boolean).join(" ");
}


/** Children publish through the root writer, bound to its selected scan/store. */
export function delegatedFindingPersistence(this: SubagentHost, signal?: AbortSignal): ToolContext["persistDelegatedFinding"] {
  if (this.ctx.persistFindings === false) return undefined;
  const inherited = this.ctx.persistDelegatedFinding;
  const db = this.db;
  if (!inherited && (!this.ctx.consoleSession || !db)) return undefined;
  return (finding: Finding): DelegatedFindingPersistenceResult => {
    // Every ancestor's closure fences publication after its subtree is stopped.
    signal?.throwIfAborted();
    if (inherited) {
      const res = inherited(finding);
      if (!res || typeof res !== "object" || !("status" in res)) {
        return {
          status: "rejected",
          reason: "Delegated finding persistence failed: unconfirmed persistence result",
        };
      }
      if (res.status === "created" && !this.ctx.findings.some(f => f.id === finding.id)) {
        this.ctx.findings.push(finding);
      }
      return res;
    }
    if (!db) {
      return { status: "rejected", reason: "Persistent database is unavailable" };
    }

    // Check ID match first (e.g. idempotent re-publication or same-session retry)
    const existingById = this.ctx.findings.find(f => f.id === finding.id) ?? db.getFinding(finding.id);
    if (existingById) {
      return { status: "duplicate", findingId: existingById.id };
    }

    // Check in-memory similarity match
    const byLocation = this.ctx.dedupeScope === "scan";
    const memDupe = findMatchingFindingCandidate(this.ctx.findings, finding, { byLocation });
    if (memDupe) {
      return { status: "duplicate", findingId: memDupe.id };
    }

    // Check persistent DB similarity match.
    // Bounded search: query up to 500 most recent records matching the incoming
    // category via idx_findings_category. The similarity invariant strictly requires
    // category equality, so querying by category avoids full-table scans.
    // 500 records per category is an intentional architectural ceiling to bound event-loop
    // latency during fuzzy title Levenshtein distance calculations.
    try {
      // Threads share one database: another scan's finding is not a duplicate of this scan's.
      const persisted = (db.listFindings({
        category: finding.category,
        limit: 500,
      }) as Array<{
        id: string;
        scanId?: string;
        title: string;
        category: string;
        evidenceRequest: string;
        reviewAnnotation?: unknown;
      }>).filter(row => !byLocation || row.scanId === this.ctx.scanId);
      const dbDupe = findMatchingFindingCandidate(persisted, finding, { byLocation });
      if (dbDupe) {
        return { status: "duplicate", findingId: dbDupe.id };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        status: "rejected",
        reason: `Failed to inspect existing findings for deduplication: ${msg}`,
      };
    }

    // New finding: persist to DB and track in parent memory
    db.saveFinding(this.ctx.scanId, finding);
    if (!this.ctx.findings.some(f => f.id === finding.id)) {
      this.ctx.findings.push(finding);
    }
    return { status: "created", findingId: finding.id };
  };
}


/** Children route finding status mutations through the root updater, bound to its selected scan/store. */
export function delegatedFindingStatusUpdate(this: SubagentHost, signal?: AbortSignal): ToolContext["updateDelegatedFinding"] {
  if (this.ctx.persistFindings === false) return undefined;
  const inherited = this.ctx.updateDelegatedFinding;
  const db = this.db;
  if (!inherited && (!this.ctx.consoleSession || !db)) return undefined;
  return (findingId: string, status: Finding["status"]): DelegatedFindingUpdateResult => {
    signal?.throwIfAborted();
    if (inherited) {
      const res = inherited(findingId, status);
      if (res.success) {
        const local = this.ctx.findings.find((f) => f.id === findingId);
        if (local) local.status = status;
      }
      return res;
    }

    if (this.ctx.persistFindings === false || !db) {
      // Local-only update when persistence is intentionally disabled or unavailable
      const finding = this.ctx.findings.find((f) => f.id === findingId);
      if (!finding) {
        return { success: false, error: `Finding not found: ${findingId}` };
      }
      finding.status = status;
      return { success: true, message: `Finding ${findingId} updated to ${status}` };
    }

    const dbFinding = db.getFinding(findingId);
    if (!dbFinding) {
      return { success: false, error: `Finding not found: ${findingId}` };
    }

    try {
      db.updateFindingStatus(findingId, status);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Failed to update finding status in database: ${msg}` };
    }

    // Memory updated only after database write succeeds
    const finding = this.ctx.findings.find((f) => f.id === findingId);
    if (finding) {
      finding.status = status;
    }

    return { success: true, message: `Finding ${findingId} updated to ${status}` };
  };
}


export function mergeSubagentFindings(this: SubagentHost, findings: readonly Finding[], sink = this.ctx.findings): void {
  for (const finding of findings) {
    if (sink.some(existing => existing.id === finding.id)) continue;
    if (findMatchingFindingCandidate(sink, finding, { byLocation: this.ctx.dedupeScope === "scan" })) continue;
    sink.push(finding);
  }
}
