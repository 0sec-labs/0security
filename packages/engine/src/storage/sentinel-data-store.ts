// The Sentinel and workflow store shapes the server codes against. The SQLite classes answer at once; the
// shared stores (several replicas on one database, see docs/design/ha-server.md Phase 3) answer with a promise.
// Callers await every call, so the same code runs on both.
import type { AgentTurn, SentinelActivation } from "../shared/sentinels.js";
import type { SentinelStore } from "./sentinels.js";
import type { SecurityWorkflowStore } from "./security-workflows.js";
import type { WorkflowTriggerStore } from "./workflow-triggers.js";
import type { MaybePromise } from "./shared-sql.js";

/** Every method of T, answering either at once or with a promise. */
export type EitherSyncOrAsync<T> = { [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => MaybePromise<Awaited<R>> : T[K] };

/**
 * Present on the shared stores only: list the replicas that own open work, and close out the work of replicas whose
 * lease lapsed (docs/design/ha-server.md, Phase 5). One server closes out runs by process id instead.
 */
export interface ReplicaOwnedWork<R> {
  openWorkOwners?(): Promise<string[]>;
  interruptOwnedBy?(reasons: ReadonlyMap<string, string>, nowIso: string): Promise<R>;
}

export type SentinelDataStore = ReplicaOwnedWork<{ activations: SentinelActivation[]; turns: AgentTurn[] }> & EitherSyncOrAsync<Pick<SentinelStore,
  | "list" | "get" | "create" | "update" | "setStatus" | "acknowledge" | "setHomeMission" | "delete"
  | "createActivation" | "recordSkippedTurn" | "reserveTurn" | "recordUserTurn" | "updateTurn" | "listOpenTurns" | "lastDeliveredTurn" | "noteTurnResult"
  | "getTurnByKey" | "getTurn" | "listTurns" | "spentSince" | "usageSince" | "budgetRefusal"
  | "getActivation" | "updateActivation" | "listActivations" | "listRunningActivations" | "countActivationsSince"
  | "listFiles" | "getFile" | "listFileRevisions" | "putFile" | "deleteFile"
  | "listTriggers" | "getTrigger" | "createTrigger" | "updateTrigger" | "requestCheck" | "deleteTrigger" | "deleteTriggersForAutomation" | "listDueTriggers" | "claimTrigger" | "releaseTrigger"
  | "close">>;

/** The workflow definitions and run history the server uses. The learning store stays on the local database (findings-database phase). */
export type WorkflowDefinitionStore = ReplicaOwnedWork<number> & EitherSyncOrAsync<Pick<SecurityWorkflowStore,
  | "list" | "get" | "listVersions" | "getVersion" | "rollback" | "save" | "clearOwnerSentinel" | "delete"
  | "createExecution" | "createExecutionFromSnapshot" | "getExecution" | "saveExecutionResults" | "getExecutionResults" | "listExecutions" | "updateExecution" | "interruptActiveExecutions"
  | "close">>;

export type WorkflowTriggerDataStore = EitherSyncOrAsync<Pick<WorkflowTriggerStore, "get" | "list" | "create" | "update" | "delete" | "claim" | "release" | "close">>;
