/**
 * The state and sibling operations the subagent modules (subagent-lifecycle.ts, subagent-run.ts,
 * subagent-spawn.ts) read from their executor. Their functions were `ToolExecutor` methods and keep their bodies
 * unchanged by taking `this: SubagentHost`; `ToolExecutor` builds one host over its own private state with
 * `createSubagentHost` and delegates to its `impl`. Calls between subagent functions go back through the executor's
 * own methods (as `this.x()` did), so spying on or overriding an executor method still takes effect. Nothing here adds behaviour: each member is the executor field or the
 * moved function it is named after.
 */
import type { ToolContext, ToolDefinition } from "../types.js";
import type { osecDB } from "../../storage/index.js";
import type { Finding } from "../../shared/index.js";
import type { NativeRuntime } from "../../runtime/types.js";
import type { WorkspaceIdentity } from "../workspace-identity.js";
import type { AuditWorkerTree } from "../worker-tree.js";
import type { BackgroundAgentQueue } from "../background-agent-queue.js";
import type { MessagingRuntime } from "../agent-messaging.js";
import type { ToolHealthRecordInput } from "../tool-health.js";
import {
  emitWorkerLifecycle, buildSubagentLifecycleBase, loadSubagentDeps, acquireWorker, admittedSubagentTools,
  admittedSubagentHttpMethods, admittedSubagentMaxTurns, subagentCompletionInstructions, delegatedFindingPersistence,
  delegatedFindingStatusUpdate, mergeSubagentFindings,
} from "./subagent-lifecycle.js";
import { runOneSubagent, runPersistentLoopOnce, spawnPersistentAgent } from "./subagent-run.js";
import { spawnAgent, spawnAgentBlocking, spawnAgents } from "./subagent-spawn.js";

type Bound<F> = OmitThisParameter<F>;

/** The moved functions, with `this` removed. */
export interface SubagentOps {
  emitWorkerLifecycle: Bound<typeof emitWorkerLifecycle>;
  buildSubagentLifecycleBase: Bound<typeof buildSubagentLifecycleBase>;
  loadSubagentDeps: Bound<typeof loadSubagentDeps>;
  acquireWorker: Bound<typeof acquireWorker>;
  admittedSubagentTools: Bound<typeof admittedSubagentTools>;
  admittedSubagentHttpMethods: Bound<typeof admittedSubagentHttpMethods>;
  admittedSubagentMaxTurns: Bound<typeof admittedSubagentMaxTurns>;
  subagentCompletionInstructions: Bound<typeof subagentCompletionInstructions>;
  delegatedFindingPersistence: Bound<typeof delegatedFindingPersistence>;
  delegatedFindingStatusUpdate: Bound<typeof delegatedFindingStatusUpdate>;
  mergeSubagentFindings: Bound<typeof mergeSubagentFindings>;
  runOneSubagent: Bound<typeof runOneSubagent>;
  runPersistentLoopOnce: Bound<typeof runPersistentLoopOnce>;
  spawnPersistentAgent: Bound<typeof spawnPersistentAgent>;
  spawnAgent: Bound<typeof spawnAgent>;
  spawnAgentBlocking: Bound<typeof spawnAgentBlocking>;
  spawnAgents: Bound<typeof spawnAgents>;
}

/** Executor state the subagent code touches, plus the executor operations it calls back into. */
export interface SubagentExecutorState extends SubagentOps {
  ctx: ToolContext;
  db: osecDB | null;
  _workerTree: AuditWorkerTree;
  _workerFindings: Finding[];
  _assignedAgentNames: Set<string>;
  _childRuntimeFactory: NativeRuntime["forkForSubagent"];
  _workspaceIdentity: WorkspaceIdentity | undefined;
  _backgroundAgentQueue: BackgroundAgentQueue | undefined;
  _executionContext: { getStore(): { signal?: AbortSignal } | undefined };
  recordToolHealth(input: ToolHealthRecordInput): void;
  usesTargetIdentity(url: string): boolean;
  subagentTools(messaging: MessagingRuntime | undefined, childId?: string): ToolDefinition[];
}

/** What a moved function sees as `this`: the executor state and methods, read through live. */
export type SubagentHost = SubagentExecutorState;

const OPS = {
  emitWorkerLifecycle,
  buildSubagentLifecycleBase,
  loadSubagentDeps,
  acquireWorker,
  admittedSubagentTools,
  admittedSubagentHttpMethods,
  admittedSubagentMaxTurns,
  subagentCompletionInstructions,
  delegatedFindingPersistence,
  delegatedFindingStatusUpdate,
  mergeSubagentFindings,
  runOneSubagent,
  runPersistentLoopOnce,
  spawnPersistentAgent,
  spawnAgent,
  spawnAgentBlocking,
  spawnAgents,
};

/**
 * Wrap the executor's state (live getters/setters, never copies) as a host. Returns the host plus `impl`, the moved
 * functions bound to it, which the executor's one-line delegates call.
 */
export function createSubagentHost(state: SubagentExecutorState): { host: SubagentHost; impl: SubagentOps } {
  const host = {} as SubagentHost;
  const alias = (key: keyof SubagentExecutorState, writable: boolean): PropertyDescriptor => ({
    enumerable: true,
    get: () => state[key],
    ...(writable ? { set: (value: unknown) => { (state as unknown as Record<string, unknown>)[key] = value; } } : {}),
  });
  Object.defineProperties(host, {
    ctx: alias("ctx", false),
    db: alias("db", false),
    _workerTree: alias("_workerTree", false),
    _workerFindings: alias("_workerFindings", false),
    _assignedAgentNames: alias("_assignedAgentNames", false),
    _childRuntimeFactory: alias("_childRuntimeFactory", false),
    _workspaceIdentity: alias("_workspaceIdentity", true),
    _backgroundAgentQueue: alias("_backgroundAgentQueue", true),
    _executionContext: alias("_executionContext", false),
  });
  const impl = {} as Record<string, unknown>;
  const forward = {} as Record<string, unknown>;
  for (const [name, fn] of Object.entries(OPS)) {
    impl[name] = (...args: unknown[]) => (fn as unknown as (this: SubagentHost, ...a: unknown[]) => unknown).apply(host, args);
    forward[name] = (...args: unknown[]) => (state as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(...args);
  }
  Object.assign(host, forward, {
    recordToolHealth: (input: ToolHealthRecordInput) => state.recordToolHealth(input),
    usesTargetIdentity: (url: string) => state.usesTargetIdentity(url),
    subagentTools: (messaging: MessagingRuntime | undefined, childId?: string) => state.subagentTools(messaging, childId),
  });
  return { host, impl: impl as unknown as SubagentOps };
}
