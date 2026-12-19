// Workflow definitions, run history and workflow schedules in a database several server replicas share
// (docs/design/ha-server.md, Phase 3). Same answers as SecurityWorkflowStore and WorkflowTriggerStore, async.
// A finished run's learning events and their work items are written in the same transaction as the run, as on
// one machine. Reading and curating learning (candidates, knowledge) is not shared yet.
import { createHash, randomUUID } from "node:crypto";
import { parseSecurityWorkflowInput, type SecurityWorkflow, type SecurityWorkflowExecution } from "../shared/index.js";
import { SecurityWorkflowStoreError, readVersion, updatedWorkflowExecution, type SecurityWorkflowExecutionUpdate, type SecurityWorkflowVersion } from "./security-workflows.js";
import { learningProjectId } from "./learning.js";
import { nextWorkflowTriggerFire, type WorkflowTrigger } from "./workflow-triggers.js";
import type { SharedSql, SharedSqlDatabase, SqlRow } from "./shared-sql.js";

const first = <T>(rows: T[]): T | undefined => rows[0];
const json = <T>(row: SqlRow, key: string): T => JSON.parse(String(row[key])) as T;

export class SharedSecurityWorkflowStore {
  readonly #db: SharedSqlDatabase;
  readonly #ownsDb: boolean;
  readonly #runnerInstanceId = randomUUID();
  /** This replica's lease id, stamped on the runs it starts so another replica can close them out if it stops. */
  readonly #ownerReplica: string | undefined;
  constructor(db: SharedSqlDatabase, options: { ownsDb?: boolean; ownerReplica?: string } = {}) { this.#db = db; this.#ownsDb = options.ownsDb ?? false; this.#ownerReplica = options.ownerReplica; }

  async list(): Promise<SecurityWorkflow[]> {
    return (await this.#db.all("SELECT definition_json FROM zero_ha_workflow_definitions ORDER BY updated_at DESC, id")).map(row => json<SecurityWorkflow>(row, "definition_json"));
  }
  get(id: string): Promise<SecurityWorkflow | null> { return this.#get(this.#db, id); }
  async #get(q: SharedSql, id: string): Promise<SecurityWorkflow | null> {
    const row = first(await q.all("SELECT definition_json FROM zero_ha_workflow_definitions WHERE id = ?", [id]));
    return row ? json<SecurityWorkflow>(row, "definition_json") : null;
  }
  async listVersions(id: string): Promise<SecurityWorkflowVersion[]> {
    return (await this.#db.all("SELECT * FROM zero_ha_workflow_definition_versions WHERE workflow_id = ? ORDER BY revision DESC", [id])).map(readVersion);
  }
  getVersion(id: string, revision: number): Promise<SecurityWorkflowVersion | null> { return this.#getVersion(this.#db, id, revision); }
  async #getVersion(q: SharedSql, id: string, revision: number): Promise<SecurityWorkflowVersion | null> {
    const row = first(await q.all("SELECT * FROM zero_ha_workflow_definition_versions WHERE workflow_id = ? AND revision = ?", [id, revision]));
    return row ? readVersion(row) : null;
  }
  async #recordVersion(q: SharedSql, workflow: SecurityWorkflow, parentRevision: number | null, restoredFromRevision: number | null): Promise<void> {
    const text = JSON.stringify(workflow);
    await q.run("INSERT INTO zero_ha_workflow_definition_versions (workflow_id, revision, definition_json, parent_revision, restored_from_revision, digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [workflow.id, workflow.revision, text, parentRevision, restoredFromRevision, createHash("sha256").update(text).digest("hex"), workflow.updatedAt]);
  }
  rollback(id: string, targetRevision: number, expectedRevision: number): Promise<SecurityWorkflow> {
    if (!Number.isInteger(targetRevision) || targetRevision < 1 || !Number.isInteger(expectedRevision) || expectedRevision < 1) return Promise.reject(new SecurityWorkflowStoreError("Invalid workflow revision.", 400));
    return this.#db.transaction(async tx => {
      const current = await this.#get(tx, id);
      if (!current) throw new SecurityWorkflowStoreError("Workflow not found.", 404);
      if (current.revision !== expectedRevision) throw new SecurityWorkflowStoreError("Workflow changed. Reload before restoring.", 409);
      const previous = await this.#getVersion(tx, id, targetRevision);
      if (!previous) throw new SecurityWorkflowStoreError("Workflow version not found.", 404);
      const workflow: SecurityWorkflow = { ...previous.definition, revision: current.revision + 1, createdAt: current.createdAt, updatedAt: new Date().toISOString() };
      await tx.run("UPDATE zero_ha_workflow_definitions SET revision = ?, definition_json = ?, updated_at = ? WHERE id = ? AND revision = ?", [workflow.revision, JSON.stringify(workflow), workflow.updatedAt, id, expectedRevision]);
      await this.#recordVersion(tx, workflow, current.revision, targetRevision);
      return workflow;
    });
  }
  save(value: unknown): Promise<SecurityWorkflow> {
    let input: ReturnType<typeof parseSecurityWorkflowInput>;
    try { input = parseSecurityWorkflowInput(value); } catch (error) { return Promise.reject(new SecurityWorkflowStoreError(error instanceof Error ? error.message : "Invalid workflow.", 400)); }
    return this.#db.transaction(tx => this.#save(tx, input));
  }
  async #save(tx: SharedSql, input: ReturnType<typeof parseSecurityWorkflowInput>): Promise<SecurityWorkflow> {
    if (input.ownerSentinelId && !(await tx.all("SELECT 1 FROM zero_ha_sentinels WHERE id = ?", [input.ownerSentinelId])).length) throw new SecurityWorkflowStoreError("Owner Sentinel was not found.", 400);
    const existing = input.id ? await this.#get(tx, input.id) : null;
    if (input.id && !existing && input.revision !== undefined) throw new SecurityWorkflowStoreError("Workflow not found.", 404);
    if (existing && input.revision !== existing.revision) throw new SecurityWorkflowStoreError("Workflow changed. Reload before saving.", 409);
    if (input.id && !existing && (await tx.all("SELECT 1 FROM zero_ha_workflow_definition_versions WHERE workflow_id = ? LIMIT 1", [input.id])).length > 0) throw new SecurityWorkflowStoreError("Deleted workflow IDs cannot be reused.", 409);
    const now = new Date().toISOString();
    const workflow: SecurityWorkflow = { ...input, id: input.id ?? randomUUID(), revision: (existing?.revision ?? 0) + 1, createdAt: existing?.createdAt ?? now, updatedAt: now };
    if (existing) await tx.run("UPDATE zero_ha_workflow_definitions SET revision = ?, definition_json = ?, updated_at = ? WHERE id = ?", [workflow.revision, JSON.stringify(workflow), now, workflow.id]);
    else await tx.run("INSERT INTO zero_ha_workflow_definitions (id, revision, definition_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", [workflow.id, workflow.revision, JSON.stringify(workflow), now, now]);
    await this.#recordVersion(tx, workflow, existing?.revision ?? null, null);
    return workflow;
  }
  async clearOwnerSentinel(sentinelId: string): Promise<string[]> {
    const cleared: string[] = [];
    for (const workflow of await this.list()) {
      if (workflow.ownerSentinelId !== sentinelId) continue;
      const { ownerSentinelId: _owner, createdAt: _c, updatedAt: _u, runIn, ...rest } = workflow;
      await this.save({ ...rest, ownerSentinelId: null, ...(runIn && runIn !== "sentinel-home" ? { runIn } : {}) });
      cleared.push(workflow.id);
    }
    return cleared;
  }
  delete(id: string, revision?: number): Promise<boolean> {
    return this.#db.transaction(async tx => {
      const workflow = await this.#get(tx, id);
      if (!workflow) return false;
      if (revision !== undefined && revision !== workflow.revision) throw new SecurityWorkflowStoreError("Workflow changed. Reload before deleting.", 409);
      await tx.run("DELETE FROM zero_ha_workflow_definitions WHERE id = ?", [id]);
      return true;
    });
  }
  createExecution(workflowId: string, sessionId: string, revision?: number): Promise<SecurityWorkflowExecution> {
    if (!sessionId || sessionId.length > 128) return Promise.reject(new SecurityWorkflowStoreError("Invalid execution session.", 400));
    return this.#db.transaction(async tx => {
      const workflow = await this.#get(tx, workflowId);
      if (!workflow) throw new SecurityWorkflowStoreError("Workflow not found.", 404);
      if (revision !== undefined && revision !== workflow.revision) throw new SecurityWorkflowStoreError("Workflow changed. Review it before running.", 409);
      const now = new Date().toISOString();
      const execution: SecurityWorkflowExecution = { id: randomUUID(), workflowId, workflowRevision: workflow.revision, workflow, sessionId, conversationSessionId: sessionId, ownerPid: process.pid, runnerInstanceId: this.#runnerInstanceId, ...(this.#ownerReplica ? { ownerReplica: this.#ownerReplica } : {}), status: "queued", nodeResults: {}, createdAt: now, updatedAt: now };
      await this.#insertExecution(tx, execution);
      return execution;
    });
  }
  async createExecutionFromSnapshot(value: unknown, sessionId: string, context: { conversationSessionId?: string | null } = {}): Promise<SecurityWorkflowExecution> {
    if (!sessionId || sessionId.length > 128) throw new SecurityWorkflowStoreError("Invalid execution owner.", 400);
    if (context.conversationSessionId !== undefined && context.conversationSessionId !== null && (!context.conversationSessionId || context.conversationSessionId.length > 128)) throw new SecurityWorkflowStoreError("Invalid conversation session.", 400);
    const input = parseSecurityWorkflowInput(value);
    const now = new Date().toISOString();
    const workflow: SecurityWorkflow = { ...input, id: input.id ?? randomUUID(), revision: input.revision ?? 1, createdAt: now, updatedAt: now };
    const execution: SecurityWorkflowExecution = { id: randomUUID(), workflowId: workflow.id, workflowRevision: workflow.revision, workflow, sessionId, conversationSessionId: context.conversationSessionId === undefined ? sessionId : context.conversationSessionId, ownerPid: process.pid, runnerInstanceId: this.#runnerInstanceId, ...(this.#ownerReplica ? { ownerReplica: this.#ownerReplica } : {}), status: "queued", nodeResults: {}, createdAt: now, updatedAt: now };
    await this.#insertExecution(this.#db, execution);
    return execution;
  }
  async #insertExecution(q: SharedSql, execution: SecurityWorkflowExecution): Promise<void> {
    await q.run("INSERT INTO zero_ha_workflow_executions (id, workflow_id, workflow_revision, session_id, status, execution_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [execution.id, execution.workflowId, execution.workflowRevision, execution.sessionId, execution.status, JSON.stringify(execution), execution.createdAt, execution.updatedAt]);
  }
  getExecution(id: string): Promise<SecurityWorkflowExecution | null> { return this.#getExecution(this.#db, id); }
  async #getExecution(q: SharedSql, id: string): Promise<SecurityWorkflowExecution | null> {
    const row = first(await q.all("SELECT execution_json FROM zero_ha_workflow_executions WHERE id = ?", [id]));
    return row ? json<SecurityWorkflowExecution>(row, "execution_json") : null;
  }
  async saveExecutionResults(id: string, result: unknown): Promise<void> {
    if (!await this.getExecution(id)) throw new SecurityWorkflowStoreError("Execution not found.", 404);
    const text = JSON.stringify(result);
    if (text === undefined || Buffer.byteLength(text, "utf8") > 16 * 1024 * 1024) throw new SecurityWorkflowStoreError("Workflow results must be valid JSON of at most 16 MiB.", 400);
    await this.#db.run("INSERT INTO zero_ha_workflow_execution_results (execution_id, result_json) VALUES (?, ?) ON CONFLICT (execution_id) DO UPDATE SET result_json = excluded.result_json", [id, text]);
  }
  async getExecutionResults(id: string): Promise<unknown | null> {
    const row = first(await this.#db.all("SELECT result_json FROM zero_ha_workflow_execution_results WHERE execution_id = ?", [id]));
    return row ? JSON.parse(String(row.result_json)) : null;
  }
  async listExecutions(workflowId?: string, sessionId?: string): Promise<SecurityWorkflowExecution[]> {
    // Filters are added only when given: the shared database cannot type a parameter that is only compared with NULL.
    const where = [...(workflowId !== undefined ? ["workflow_id = ?"] : []), ...(sessionId !== undefined ? ["session_id = ?"] : [])];
    const params = [...(workflowId !== undefined ? [workflowId] : []), ...(sessionId !== undefined ? [sessionId] : [])];
    return (await this.#db.all(`SELECT execution_json FROM zero_ha_workflow_executions${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id LIMIT 200`, params))
      .map(row => json<SecurityWorkflowExecution>(row, "execution_json"));
  }
  updateExecution(id: string, update: SecurityWorkflowExecutionUpdate): Promise<SecurityWorkflowExecution> {
    return this.#db.transaction(async tx => {
      const current = await this.#getExecution(tx, id);
      if (!current) throw new SecurityWorkflowStoreError("Execution not found.", 404);
      const execution = updatedWorkflowExecution(current, update);
      await tx.run("UPDATE zero_ha_workflow_executions SET status = ?, execution_json = ?, updated_at = ? WHERE id = ?", [execution.status, JSON.stringify(execution), execution.updatedAt, id]);
      // Operational completion is not evidence that a vulnerability exists or a fix works. The event and its work item commit with the run.
      const projectId = learningProjectId(execution.workflow.target || execution.workflowId);
      const observe = async (kind: string, outcome: string, stepId?: string) => {
        const idempotencyKey = `workflow-terminal:${createHash("sha256").update(JSON.stringify({ executionId: id, stepId: stepId ?? null, kind, outcome })).digest("hex")}`;
        const now = new Date().toISOString();
        const event = { idempotencyKey, projectId, kind, outcome, evidenceStrength: "operational", summary: stepId ? `Workflow step ${outcome}.` : `Workflow execution ${outcome}.`,
          executionId: id, workflowId: execution.workflowId, workflowRevision: execution.workflowRevision, ...(stepId ? { stepId } : {}), id: randomUUID(), createdAt: now };
        await tx.run("INSERT INTO zero_ha_learning_events (id, idempotency_key, project_id, body, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING", [event.id, idempotencyKey, projectId, JSON.stringify(event), now]);
        const eventId = String(first(await tx.all("SELECT id FROM zero_ha_learning_events WHERE idempotency_key = ?", [idempotencyKey]))?.id);
        await tx.run("INSERT INTO zero_ha_learning_work (id, event_id, kind, status, available_at) VALUES (?, ?, 'derive-knowledge', 'pending', ?) ON CONFLICT (event_id, kind) DO NOTHING", [randomUUID(), eventId, Date.now()]);
      };
      const terminalNodes = new Set(["completed", "failed", "cancelled", "interrupted", "skipped", "blocked"]);
      for (const [stepId, result] of Object.entries(execution.nodeResults)) {
        if (terminalNodes.has(result.status) && !terminalNodes.has(current.nodeResults[stepId]?.status ?? "")) await observe("workflow-step", result.status, stepId);
      }
      if (execution.status !== "queued" && execution.status !== "running") await observe("workflow-run", execution.status);
      return execution;
    });
  }
  /**
   * Interrupts nothing by process id: another replica's pid says nothing here. Runs are closed out by replica lease
   * instead (`openWorkOwners` and `interruptOwnedBy`).
   */
  async interruptActiveExecutions(_isOwnerAlive?: (pid: number) => boolean): Promise<number> { return 0; }
  /** Replicas that own a queued or running execution. Runs from before leases (no replica recorded) are not listed. */
  async openWorkOwners(): Promise<string[]> {
    const owners = new Set<string>();
    for (const row of await this.#db.all("SELECT execution_json FROM zero_ha_workflow_executions WHERE status IN ('queued', 'running')")) {
      const owner = json<SecurityWorkflowExecution>(row, "execution_json").ownerReplica;
      if (owner) owners.add(owner);
    }
    return [...owners];
  }
  /** Mark the active executions of replicas that stopped as interrupted, each with its replica's reason. Returns how many changed. */
  async interruptOwnedBy(reasons: ReadonlyMap<string, string>): Promise<number> {
    let interrupted = 0;
    for (const row of await this.#db.all("SELECT execution_json FROM zero_ha_workflow_executions WHERE status IN ('queued', 'running')")) {
      const execution = json<SecurityWorkflowExecution>(row, "execution_json");
      const reason = execution.ownerReplica ? reasons.get(execution.ownerReplica) : undefined;
      if (!reason) continue;
      try { await this.updateExecution(execution.id, { status: "interrupted", error: reason }); interrupted++; }
      catch (error) { if (!(error instanceof SecurityWorkflowStoreError && error.statusCode === 409)) throw error; }
    }
    return interrupted;
  }
  async close(): Promise<void> { if (this.#ownsDb) await this.#db.close(); }
}

/** Workflow schedules. A claim is a compare-and-set inside the store's write lock, so one replica fires each occurrence. */
export class SharedWorkflowTriggerStore {
  readonly #db: SharedSqlDatabase;
  readonly #ownsDb: boolean;
  constructor(db: SharedSqlDatabase, options: { ownsDb?: boolean } = {}) { this.#db = db; this.#ownsDb = options.ownsDb ?? false; }
  get(id: string): Promise<WorkflowTrigger | null> { return this.#get(this.#db, id); }
  async #get(q: SharedSql, id: string): Promise<WorkflowTrigger | null> {
    const row = first(await q.all("SELECT trigger_json FROM zero_ha_workflow_triggers WHERE id = ?", [id]));
    return row ? json<WorkflowTrigger>(row, "trigger_json") : null;
  }
  async list(workflowId?: string): Promise<WorkflowTrigger[]> {
    const rows = workflowId !== undefined
      ? await this.#db.all("SELECT trigger_json FROM zero_ha_workflow_triggers WHERE workflow_id = ? ORDER BY next_fire_at, id LIMIT 200", [workflowId])
      : await this.#db.all("SELECT trigger_json FROM zero_ha_workflow_triggers ORDER BY next_fire_at, id LIMIT 200");
    return rows.map(row => json<WorkflowTrigger>(row, "trigger_json"));
  }
  async create(input: Pick<WorkflowTrigger, "workflowId" | "workflowRevision" | "sessionId" | "cadence" | "startAt" | "timezone" | "enabled"> & Pick<WorkflowTrigger, "reviewedConnectionIdentity" | "reviewedModel" | "reviewedProviderId">, now = Date.now()): Promise<WorkflowTrigger> {
    const stamp = new Date(now).toISOString();
    const trigger: WorkflowTrigger = { ...input, kind: "schedule", id: randomUUID(), version: 1, nextFireAt: nextWorkflowTriggerFire(input.startAt, input.cadence, now), createdAt: stamp, updatedAt: stamp };
    await this.#db.run("INSERT INTO zero_ha_workflow_triggers (id, workflow_id, enabled, next_fire_at, active_claim, trigger_json) VALUES (?, ?, ?, ?, NULL, ?)", [trigger.id, trigger.workflowId, trigger.enabled ? 1 : 0, trigger.nextFireAt, JSON.stringify(trigger)]);
    return trigger;
  }
  update(id: string, update: Partial<Pick<WorkflowTrigger, "enabled" | "cadence" | "startAt" | "timezone" | "workflowRevision" | "nextFireAt" | "lastStatus" | "lastError" | "lastExecutionId" | "reviewedModel" | "reviewedProviderId" | "reviewedConnectionIdentity">>, expectedVersion?: number): Promise<WorkflowTrigger | null> {
    return this.#db.transaction(async tx => {
      const current = await this.#get(tx, id);
      if (!current) return null;
      if (expectedVersion !== undefined && (current.version ?? 1) !== expectedVersion) throw new Error("Schedule changed. Review it again before enabling.");
      const next = { ...current, ...update, version: (current.version ?? 1) + 1, updatedAt: new Date().toISOString() };
      if (!next.enabled && update.lastStatus === "running") next.lastStatus = "paused";
      await tx.run("UPDATE zero_ha_workflow_triggers SET enabled = ?, next_fire_at = ?, trigger_json = ? WHERE id = ?", [next.enabled ? 1 : 0, next.nextFireAt, JSON.stringify(next), id]);
      return next;
    });
  }
  async delete(id: string): Promise<boolean> {
    return await this.#db.run("DELETE FROM zero_ha_workflow_triggers WHERE id = ? AND active_claim IS NULL", [id]) > 0;
  }
  claim(id: string, now = Date.now()): Promise<WorkflowTrigger | null> {
    return this.#db.transaction(async tx => {
      const current = await this.#get(tx, id);
      if (!current?.enabled || current.activeClaim || Date.parse(current.nextFireAt) > now) return null;
      const claim = randomUUID();
      const next: WorkflowTrigger = { ...current, version: (current.version ?? 1) + 1, activeClaim: claim, ownerPid: process.pid, nextFireAt: nextWorkflowTriggerFire(current.startAt, current.cadence, now), lastStatus: "starting", lastExecutionId: undefined, lastError: undefined, updatedAt: new Date(now).toISOString() };
      const changed = await tx.run("UPDATE zero_ha_workflow_triggers SET active_claim = ?, next_fire_at = ?, trigger_json = ? WHERE id = ? AND enabled = 1 AND active_claim IS NULL", [claim, next.nextFireAt, JSON.stringify(next), id]);
      return changed > 0 ? next : null;
    });
  }
  release(id: string, claim: string, update: Partial<Pick<WorkflowTrigger, "enabled" | "lastStatus" | "lastError" | "lastExecutionId">>): Promise<WorkflowTrigger | null> {
    return this.#db.transaction(async tx => {
      const current = await this.#get(tx, id);
      if (!current || current.activeClaim !== claim) return null;
      const next: WorkflowTrigger = { ...current, ...update, version: (current.version ?? 1) + 1, enabled: current.enabled && update.enabled !== false, activeClaim: undefined, ownerPid: undefined, updatedAt: new Date().toISOString() };
      if (!current.enabled && update.enabled !== false) next.lastStatus = "paused";
      await tx.run("UPDATE zero_ha_workflow_triggers SET active_claim = NULL, enabled = ?, trigger_json = ? WHERE id = ? AND active_claim = ?", [next.enabled ? 1 : 0, JSON.stringify(next), id, claim]);
      return next;
    });
  }
  async close(): Promise<void> { if (this.#ownsDb) await this.#db.close(); }
}
