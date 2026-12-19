// Sentinels in a database several server replicas share (docs/design/ha-server.md, Phase 3). Same behaviour and
// answers as the SQLite SentinelStore in sentinels.ts, async. Every write runs in one transaction that holds the
// store's write lock, so compare-and-set steps (trigger claims, turn reservations, file revisions) hold across replicas.
import { createHash, randomUUID } from "node:crypto";
import {
  SENTINEL_FILE_DEFAULTS, SENTINEL_MAX_FILES, SENTINEL_MAX_SENTINELS,
  applySentinelPatch, parseSentinelCreate, parseSentinelPatch, sentinelReviewFingerprint,
  type AgentTurn, type AgentTurnOrigin, type AgentTurnOriginDetail, type Sentinel, type SentinelActivation, type SentinelCreateInput, type SentinelFile, type SentinelFileAuthorKind, type SentinelFileRevision, type SentinelStatus,
} from "../shared/sentinels.js";
import { budgetRefusal, utcDayStart, utcMonthStart } from "../shared/sentinel-budget.js";
import { isSentinelTriggerKind, type SentinelTrigger } from "../shared/sentinel-triggers.js";
import {
  HIDDEN_FILES, MAX_ACTIVATIONS_LIST, MAX_REVISIONS_PER_FILE, MAX_TRIGGERS_PER_SENTINEL, MAX_TURNS_LIST, SentinelStore, SentinelStoreError,
  checkRequestedSentinelTrigger, checkSentinelFile, claimedSentinelTrigger, defaultSentinelFiles, invalid, newSentinelTrigger, notedSentinelTrigger, parseRow, parseSentinelRow,
  parseSentinelTriggerInput, projectActivation, releasedSentinelTrigger, turnFromRow, turnOriginOf, updatedSentinelTrigger,
  type SentinelTriggerPatch, type SentinelTriggerRelease, type SentinelTurnResult, type SkippedTurnInput,
} from "./sentinels.js";
import type { SharedSql, SharedSqlDatabase } from "./shared-sql.js";

const TURN_COLUMNS = "id, agent_id, session_id, seq, origin, origin_json, trigger_id, status, idempotency_key, cost_usd, error, note, skipped_reason, owner_pid, queued_at, started_at, finished_at, legacy_activation_id, owner_replica";
const first = <T>(rows: T[]): T | undefined => rows[0];

export class SharedSentinelStore {
  readonly #db: SharedSqlDatabase;
  readonly #ownsDb: boolean;
  /** This replica's lease id, stamped on the runs and turns it starts so another replica can close them out if it stops. */
  readonly #ownerReplica: string | undefined;
  constructor(db: SharedSqlDatabase, options: { ownsDb?: boolean; ownerReplica?: string } = {}) { this.#db = db; this.#ownsDb = options.ownsDb ?? false; this.#ownerReplica = options.ownerReplica; }
  #owned<T extends { ownerReplica?: string }>(value: T): T { return this.#ownerReplica && !value.ownerReplica ? { ...value, ownerReplica: this.#ownerReplica } : value; }

  async list(status?: SentinelStatus): Promise<Sentinel[]> {
    const rows = status ? await this.#db.all("SELECT sentinel_json FROM zero_ha_sentinels WHERE status = ? ORDER BY updated_at DESC, id", [status]) : await this.#db.all("SELECT sentinel_json FROM zero_ha_sentinels ORDER BY updated_at DESC, id");
    return rows.map(parseSentinelRow);
  }
  get(id: string): Promise<Sentinel | null> { return this.#get(this.#db, id); }
  async #get(q: SharedSql, id: string): Promise<Sentinel | null> {
    const found = first(await q.all("SELECT sentinel_json FROM zero_ha_sentinels WHERE id = ?", [id]));
    return found ? parseSentinelRow(found) : null;
  }
  async #require(q: SharedSql, id: string): Promise<Sentinel> {
    const sentinel = await this.#get(q, id);
    if (!sentinel) throw new SentinelStoreError("Sentinel not found.", 404);
    return sentinel;
  }
  async #write(q: SharedSql, sentinel: Sentinel, insert: boolean): Promise<void> {
    const json = JSON.stringify(sentinel);
    if (insert) await q.run("INSERT INTO zero_ha_sentinels (id, version, status, owner, sentinel_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [sentinel.id, sentinel.version, sentinel.status, sentinel.owner, json, sentinel.createdAt, sentinel.updatedAt]);
    else await q.run("UPDATE zero_ha_sentinels SET version = ?, status = ?, sentinel_json = ?, updated_at = ? WHERE id = ?", [sentinel.version, sentinel.status, json, sentinel.updatedAt, sentinel.id]);
  }
  async create(value: unknown, owner = "local"): Promise<Sentinel> {
    let input: SentinelCreateInput;
    try { input = parseSentinelCreate(value); } catch (error) { return invalid(error); }
    const { instructions, ...fields } = input;
    return this.#db.transaction(async tx => {
      const count = Number(first(await tx.all("SELECT COUNT(*) AS n FROM zero_ha_sentinels"))?.n ?? 0);
      if (count >= SENTINEL_MAX_SENTINELS) throw new SentinelStoreError("Sentinel limit reached.", 409);
      const now = new Date().toISOString();
      const sentinel: Sentinel = { ...fields, id: randomUUID(), homeMissionId: null, reviewedFingerprint: sentinelReviewFingerprint(fields), owner, version: 1, createdAt: now, updatedAt: now };
      await this.#write(tx, sentinel, true);
      for (const [path, content] of Object.entries(defaultSentinelFiles(sentinel, instructions))) await this.#putFile(tx, sentinel.id, path, content, null, "human", owner);
      return sentinel;
    });
  }
  async update(id: string, value: unknown): Promise<Sentinel> {
    let patch: ReturnType<typeof parseSentinelPatch>;
    try { patch = parseSentinelPatch(value); } catch (error) { return invalid(error); }
    return this.#db.transaction(async tx => {
      const current = await this.#require(tx, id);
      if (current.version !== patch.version) throw new SentinelStoreError("Sentinel changed. Reload before saving.", 409);
      let next;
      try { next = applySentinelPatch(current, patch); } catch (error) { return invalid(error); }
      if (current.status === "archived" && next.status !== "archived") throw new SentinelStoreError("Archived Sentinels cannot be resumed; duplicate it instead.", 409);
      const sentinel: Sentinel = { ...next, id: current.id, homeMissionId: current.homeMissionId, ...(current.reviewedFingerprint ? { reviewedFingerprint: current.reviewedFingerprint } : {}), owner: current.owner, version: current.version + 1, createdAt: current.createdAt, updatedAt: new Date().toISOString() };
      await this.#write(tx, sentinel, false);
      return sentinel;
    });
  }
  setStatus(id: string, status: SentinelStatus, expectedVersion?: number, acknowledge = false): Promise<Sentinel> {
    return this.#db.transaction(async tx => {
      const current = await this.#require(tx, id);
      if (expectedVersion !== undefined && current.version !== expectedVersion) throw new SentinelStoreError("Sentinel changed. Reload before changing its status.", 409);
      if (current.status === "archived" && status !== "archived") throw new SentinelStoreError("Archived Sentinels cannot be resumed; duplicate it instead.", 409);
      const { pauseReason: _previous, ...rest } = current as Sentinel & { pauseReason?: unknown };
      const sentinel: Sentinel = { ...rest, status, ...(acknowledge ? { reviewedFingerprint: sentinelReviewFingerprint(current) } : {}), version: current.version + 1, updatedAt: new Date().toISOString() };
      await this.#write(tx, sentinel, false);
      return sentinel;
    });
  }
  acknowledge(id: string, expectedVersion?: number): Promise<Sentinel> {
    return this.#db.transaction(async tx => {
      const current = await this.#require(tx, id);
      if (expectedVersion !== undefined && current.version !== expectedVersion) throw new SentinelStoreError("Sentinel changed. Reload before acknowledging.", 409);
      const sentinel: Sentinel = { ...current, reviewedFingerprint: sentinelReviewFingerprint(current), version: current.version + 1, updatedAt: new Date().toISOString() };
      await this.#write(tx, sentinel, false);
      return sentinel;
    });
  }
  setHomeMission(id: string, missionId: string, replace = false, fingerprint?: string): Promise<Sentinel> {
    return this.#db.transaction(async tx => {
      const current = await this.#require(tx, id);
      if (current.homeMissionId && !replace) return current;
      const { homeFingerprint: _old, ...rest } = current;
      const sentinel: Sentinel = { ...rest, homeMissionId: missionId, ...(fingerprint ? { homeFingerprint: fingerprint } : {}), updatedAt: new Date().toISOString() };
      await this.#write(tx, sentinel, false);
      return sentinel;
    });
  }
  delete(id: string, version?: number): Promise<boolean> {
    return this.#db.transaction(async tx => {
      const current = await this.#get(tx, id);
      if (!current) return false;
      if (version !== undefined && version !== current.version) throw new SentinelStoreError("Sentinel changed. Reload before deleting.", 409);
      await tx.run("DELETE FROM zero_ha_sentinel_files WHERE sentinel_id = ?", [id]);
      await tx.run("DELETE FROM zero_ha_sentinel_file_revisions WHERE sentinel_id = ?", [id]);
      await tx.run("DELETE FROM zero_ha_sentinel_triggers WHERE sentinel_id = ?", [id]);
      await tx.run("DELETE FROM zero_ha_sentinel_activations WHERE sentinel_id = ?", [id]);
      await tx.run("DELETE FROM zero_ha_agent_turns WHERE agent_id = ?", [id]);
      await tx.run("DELETE FROM zero_ha_sentinels WHERE id = ?", [id]);
      return true;
    });
  }

  // Activations and turns
  createActivation(input: Omit<SentinelActivation, "id" | "startedAt"> & { startedAt?: string }, meta: { idempotencyKey?: string; via?: string } = {}): Promise<SentinelActivation> {
    return this.#db.transaction(async tx => {
      await this.#require(tx, input.sentinelId);
      const activation: SentinelActivation = this.#owned({ ...input, id: randomUUID(), startedAt: input.startedAt ?? new Date().toISOString() });
      await tx.run("INSERT INTO zero_ha_sentinel_activations (id, sentinel_id, status, mission_id, automation_id, activation_json, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [activation.id, activation.sentinelId, activation.status, activation.missionId ?? null, activation.automationId ?? null, JSON.stringify(activation), activation.startedAt, activation.finishedAt ?? null]);
      const projected = projectActivation(activation);
      const via = meta.via ?? projected.detail.via;
      await this.#insertTurn(tx, { ...projected, id: randomUUID(), origin: turnOriginOf(activation.trigger.kind), detail: { ...projected.detail, ...(via ? { via } : {}) }, ...(meta.idempotencyKey ? { idempotencyKey: meta.idempotencyKey } : {}) }, true);
      return activation;
    });
  }
  async #insertTurn(q: SharedSql, turn: AgentTurn, degrade = false): Promise<AgentTurn | null> {
    const seq = Number(first(await q.all("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM zero_ha_agent_turns WHERE agent_id = ?", [turn.agentId]))?.n ?? 1);
    const row = { ...turn, seq };
    const insert = (value: AgentTurn) => q.run(`INSERT INTO zero_ha_agent_turns (${TURN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [value.id, value.agentId, value.sessionId ?? null, value.seq ?? null, value.origin, JSON.stringify(value.detail), value.triggerId ?? null, value.status, value.idempotencyKey ?? null, value.costUsd ?? null, value.error ?? null, value.note ?? null, value.skippedReason ?? null, value.ownerPid ?? null, value.queuedAt ?? null, value.startedAt ?? null, value.finishedAt ?? null, value.legacyActivationId ?? null, value.ownerReplica ?? null]);
    if (row.idempotencyKey && await this.#getTurnByKey(q, row.agentId, row.idempotencyKey)) {
      if (!degrade) return null;
      const { idempotencyKey: _taken, ...keyless } = row;
      await insert(keyless);
      return keyless;
    }
    await insert(row);
    return row;
  }
  recordSkippedTurn(input: SkippedTurnInput): Promise<AgentTurn> {
    return this.#db.transaction(tx => this.#recordSkipped(tx, input));
  }
  async #recordSkipped(q: SharedSql, input: SkippedTurnInput): Promise<AgentTurn> {
    await this.#require(q, input.agentId);
    const existing = input.idempotencyKey ? await this.#getTurnByKey(q, input.agentId, input.idempotencyKey) : null;
    if (existing) return existing;
    return (await this.#insertTurn(q, {
      id: randomUUID(), agentId: input.agentId, origin: input.origin, detail: input.detail, status: "skipped", skippedReason: input.reason, error: input.reason,
      queuedAt: input.nowIso, finishedAt: input.nowIso, ...(input.triggerId ? { triggerId: input.triggerId } : {}), ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    }))!;
  }
  reserveTurn(input: { agentId: string; origin: Exclude<AgentTurnOrigin, "legacy" | "promote">; detail: AgentTurnOriginDetail; triggerId?: string; sessionId: string; idempotencyKey?: string; coalesce?: { pr: number }; ownerPid: number; nowIso: string },
  ): Promise<{ refused: string } | { duplicate: AgentTurn } | { skipped: AgentTurn } | { turn: AgentTurn; superseded: AgentTurn[] }> {
    return this.#db.transaction(async tx => {
      await this.#require(tx, input.agentId);
      if (input.triggerId) {
        const trigger = await this.#getTrigger(tx, input.triggerId);
        if (trigger && !trigger.enabled) return { refused: trigger.lastError ?? "Trigger is off." };
      }
      if (input.idempotencyKey) {
        const existing = await this.#getTurnByKey(tx, input.agentId, input.idempotencyKey);
        if (existing && existing.status !== "failed") return { duplicate: existing };
        if (existing) await tx.run("UPDATE zero_ha_agent_turns SET idempotency_key = NULL WHERE id = ?", [existing.id]);
      }
      const queued = input.triggerId ? (await tx.all("SELECT * FROM zero_ha_agent_turns WHERE agent_id = ? AND trigger_id = ? AND status = 'queued' AND legacy_activation_id IS NULL ORDER BY seq", [input.agentId, input.triggerId])).map(turnFromRow) : [];
      const superseded: AgentTurn[] = [];
      if (input.coalesce) {
        for (const turn of queued) if (turn.detail.event?.pr === input.coalesce.pr) superseded.push(turn);
      } else if (queued.length) {
        return { skipped: await this.#recordSkipped(tx, { agentId: input.agentId, origin: input.origin, detail: input.detail, ...(input.triggerId ? { triggerId: input.triggerId } : {}), sessionId: input.sessionId, reason: "Still working on the previous one", nowIso: input.nowIso }) };
      }
      for (const turn of superseded) await tx.run("UPDATE zero_ha_agent_turns SET status = 'skipped', skipped_reason = ?, error = ?, finished_at = ? WHERE id = ?", ["Superseded by a newer commit", "Superseded by a newer commit", input.nowIso, turn.id]);
      const turn = (await this.#insertTurn(tx, this.#owned<AgentTurn>({
        id: randomUUID(), agentId: input.agentId, sessionId: input.sessionId, origin: input.origin, detail: input.detail, status: "queued", ownerPid: input.ownerPid, queuedAt: input.nowIso,
        ...(input.triggerId ? { triggerId: input.triggerId } : {}), ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      })))!;
      return { turn, superseded: superseded.map(old => ({ ...old, status: "skipped" as const })) };
    });
  }
  recordUserTurn(input: { agentId: string; sessionId: string; userId?: string; nowIso: string; ownerPid: number; note?: string }): Promise<AgentTurn> {
    return this.#db.transaction(async tx => {
      await this.#require(tx, input.agentId);
      return (await this.#insertTurn(tx, this.#owned<AgentTurn>({
        id: randomUUID(), agentId: input.agentId, sessionId: input.sessionId, origin: "user", detail: input.userId ? { userId: input.userId } : {}, status: "running",
        ownerPid: input.ownerPid, queuedAt: input.nowIso, startedAt: input.nowIso, ...(input.note ? { note: input.note } : {}),
      })))!;
    });
  }
  updateTurn(id: string, update: Partial<Pick<AgentTurn, "status" | "sessionId" | "costUsd" | "error" | "note" | "startedAt" | "finishedAt" | "skippedReason">> & { releaseIdempotencyKey?: boolean }): Promise<AgentTurn> {
    return this.#db.transaction(async tx => {
      const current = await this.#getTurn(tx, id);
      if (!current) throw new SentinelStoreError("Turn not found.", 404);
      const { releaseIdempotencyKey, ...fields } = update;
      const next: AgentTurn = { ...current, ...fields };
      if (releaseIdempotencyKey) delete next.idempotencyKey;
      await tx.run("UPDATE zero_ha_agent_turns SET status = ?, session_id = ?, cost_usd = ?, error = ?, note = ?, skipped_reason = ?, started_at = ?, finished_at = ?, idempotency_key = ? WHERE id = ?",
        [next.status, next.sessionId ?? null, next.costUsd ?? null, next.error ?? null, next.note ?? null, next.skippedReason ?? null, next.startedAt ?? null, next.finishedAt ?? null, next.idempotencyKey ?? null, id]);
      return next;
    });
  }
  async listOpenTurns(): Promise<AgentTurn[]> {
    return (await this.#db.all("SELECT * FROM zero_ha_agent_turns WHERE status IN ('queued', 'running') AND legacy_activation_id IS NULL ORDER BY queued_at LIMIT 500")).map(turnFromRow);
  }
  async lastDeliveredTurn(agentId: string): Promise<AgentTurn | null> {
    const found = first(await this.#db.all("SELECT * FROM zero_ha_agent_turns WHERE agent_id = ? AND status != 'skipped' ORDER BY seq DESC LIMIT 1", [agentId]));
    return found ? turnFromRow(found) : null;
  }
  noteTurnResult(triggerId: string, result: SentinelTurnResult, nowMs = Date.now()): Promise<{ trigger: SentinelTrigger; disabled: boolean } | null> {
    return this.#db.transaction(async tx => {
      const current = await this.#getTrigger(tx, triggerId);
      if (!current) return null;
      const noted = notedSentinelTrigger(current, result, nowMs, SentinelStore.TRIGGER_FAILURE_LIMIT);
      await this.#writeTrigger(tx, noted.trigger);
      return noted;
    });
  }
  getTurnByKey(agentId: string, idempotencyKey: string): Promise<AgentTurn | null> { return this.#getTurnByKey(this.#db, agentId, idempotencyKey); }
  async #getTurnByKey(q: SharedSql, agentId: string, idempotencyKey: string): Promise<AgentTurn | null> {
    const found = first(await q.all("SELECT * FROM zero_ha_agent_turns WHERE agent_id = ? AND idempotency_key = ?", [agentId, idempotencyKey]));
    return found ? turnFromRow(found) : null;
  }
  getTurn(id: string): Promise<AgentTurn | null> { return this.#getTurn(this.#db, id); }
  async #getTurn(q: SharedSql, id: string): Promise<AgentTurn | null> {
    const found = first(await q.all("SELECT * FROM zero_ha_agent_turns WHERE id = ?", [id]));
    return found ? turnFromRow(found) : null;
  }
  async listTurns(agentId: string, limit = 50): Promise<AgentTurn[]> {
    const bounded = Math.max(1, Math.min(Math.trunc(limit) || 50, MAX_TURNS_LIST));
    const rows = (await this.#db.all("SELECT * FROM zero_ha_agent_turns WHERE agent_id = ? ORDER BY COALESCE(started_at, queued_at) DESC, seq DESC LIMIT ?", [agentId, bounded])).map(turnFromRow);
    const legacy = (await this.#db.all("SELECT activation_json FROM zero_ha_sentinel_activations a WHERE a.sentinel_id = ? AND NOT EXISTS (SELECT 1 FROM zero_ha_agent_turns t WHERE t.legacy_activation_id = a.id) ORDER BY a.started_at DESC, a.id LIMIT ?", [agentId, bounded]))
      .map(value => projectActivation(parseRow<SentinelActivation>(value, "activation_json")));
    const when = (turn: AgentTurn) => turn.startedAt ?? turn.queuedAt ?? "";
    return [...rows, ...legacy].sort((a, b) => when(b).localeCompare(when(a))).slice(0, bounded);
  }
  async spentSince(sentinelId: string, sinceIso: string, triggerId?: string): Promise<number> {
    const turns = first(await this.#db.all(`SELECT COALESCE(SUM(cost_usd), 0) AS total FROM zero_ha_agent_turns WHERE agent_id = ? AND status != 'skipped' AND COALESCE(started_at, queued_at) >= ?${triggerId ? " AND trigger_id = ?" : ""}`,
      triggerId ? [sentinelId, sinceIso, triggerId] : [sentinelId, sinceIso]));
    const legacy = (await this.#db.all("SELECT activation_json FROM zero_ha_sentinel_activations a WHERE a.sentinel_id = ? AND a.started_at >= ? AND a.status != 'skipped' AND NOT EXISTS (SELECT 1 FROM zero_ha_agent_turns t WHERE t.legacy_activation_id = a.id)", [sentinelId, sinceIso]))
      .map(value => parseRow<SentinelActivation>(value, "activation_json")).filter(activation => !triggerId || activation.trigger.triggerId === triggerId);
    return Number(turns?.total ?? 0) + legacy.reduce((sum, activation) => sum + (activation.costUsd ?? 0), 0);
  }
  async usageSince(sinceIso: string): Promise<Array<{ sentinelId: string; at: string; costUsd: number; status: string; refused: boolean }>> {
    const turns = await this.#db.all("SELECT agent_id, COALESCE(started_at, queued_at) AS at, cost_usd, status, skipped_reason FROM zero_ha_agent_turns WHERE COALESCE(started_at, queued_at) >= ? ORDER BY at LIMIT 20000", [sinceIso]);
    const rows = turns.flatMap(row => {
      const refused = row.status === "skipped" && String(row.skipped_reason ?? "").startsWith("Budget reached");
      return row.status === "skipped" && !refused ? [] : [{ sentinelId: String(row.agent_id), at: String(row.at), costUsd: Number(row.cost_usd ?? 0), status: String(row.status), refused }];
    });
    const legacy = (await this.#db.all("SELECT activation_json FROM zero_ha_sentinel_activations a WHERE a.started_at >= ? AND a.status != 'skipped' AND NOT EXISTS (SELECT 1 FROM zero_ha_agent_turns t WHERE t.legacy_activation_id = a.id) ORDER BY a.started_at LIMIT 20000", [sinceIso]))
      .map(value => parseRow<SentinelActivation>(value, "activation_json"));
    return [...rows, ...legacy.map(activation => ({ sentinelId: activation.sentinelId, at: activation.startedAt, costUsd: activation.costUsd ?? 0, status: activation.status, refused: false }))];
  }
  async budgetRefusal(sentinelId: string, triggerId: string | undefined, nowMs: number): Promise<string | null> {
    const sentinel = await this.get(sentinelId);
    if (!sentinel) return null;
    const trigger = triggerId ? await this.getTrigger(triggerId) : null;
    const check = async (subject: "Sentinel" | "trigger", caps: { dailyBudgetUsd?: number | null; monthlyBudgetUsd?: number | null }, id?: string): Promise<string | null> => {
      if (typeof caps.dailyBudgetUsd !== "number" && typeof caps.monthlyBudgetUsd !== "number") return null;
      const dayUsd = typeof caps.dailyBudgetUsd === "number" ? await this.spentSince(sentinelId, utcDayStart(nowMs), id) : 0;
      const monthUsd = typeof caps.monthlyBudgetUsd === "number" ? await this.spentSince(sentinelId, utcMonthStart(nowMs), id) : 0;
      return budgetRefusal(subject, caps, { dayUsd, monthUsd }, nowMs) ?? null;
    };
    return await check("Sentinel", sentinel) ?? (trigger ? await check("trigger", trigger, trigger.id) : null);
  }
  getActivation(id: string): Promise<SentinelActivation | null> { return this.#getActivation(this.#db, id); }
  async #getActivation(q: SharedSql, id: string): Promise<SentinelActivation | null> {
    const found = first(await q.all("SELECT activation_json FROM zero_ha_sentinel_activations WHERE id = ?", [id]));
    return found ? parseRow<SentinelActivation>(found, "activation_json") : null;
  }
  updateActivation(id: string, update: Partial<Pick<SentinelActivation, "status" | "missionId" | "parentMissionId" | "note" | "executionId" | "costUsd" | "error" | "finishedAt">>): Promise<SentinelActivation> {
    return this.#db.transaction(async tx => {
      const current = await this.#getActivation(tx, id);
      if (!current) throw new SentinelStoreError("Activation not found.", 404);
      const next: SentinelActivation = { ...current, ...update };
      await tx.run("UPDATE zero_ha_sentinel_activations SET status = ?, mission_id = ?, activation_json = ?, finished_at = ? WHERE id = ?", [next.status, next.missionId ?? null, JSON.stringify(next), next.finishedAt ?? null, id]);
      await tx.run("UPDATE zero_ha_agent_turns SET status = ?, session_id = ?, cost_usd = ?, error = ?, note = ?, finished_at = ? WHERE legacy_activation_id = ?",
        [next.status, next.missionId ?? null, next.costUsd ?? null, next.error ?? null, next.note ?? null, next.finishedAt ?? null, id]);
      return next;
    });
  }
  async listActivations(sentinelId: string, limit = 50): Promise<SentinelActivation[]> {
    const bounded = Math.max(1, Math.min(Math.trunc(limit) || 50, MAX_ACTIVATIONS_LIST));
    return (await this.#db.all("SELECT activation_json FROM zero_ha_sentinel_activations WHERE sentinel_id = ? ORDER BY started_at DESC, id LIMIT ?", [sentinelId, bounded])).map(value => parseRow<SentinelActivation>(value, "activation_json"));
  }
  async listRunningActivations(): Promise<SentinelActivation[]> {
    return (await this.#db.all("SELECT activation_json FROM zero_ha_sentinel_activations WHERE status = 'running' ORDER BY started_at LIMIT 500")).map(value => parseRow<SentinelActivation>(value, "activation_json"));
  }
  /** Replicas that own a running activation or an open turn. Work from before leases (no replica recorded) is not listed. */
  async openWorkOwners(): Promise<string[]> {
    const turns = await this.#db.all("SELECT DISTINCT owner_replica FROM zero_ha_agent_turns WHERE status IN ('queued', 'running') AND owner_replica IS NOT NULL");
    const owners = new Set(turns.map(row => String(row.owner_replica)));
    for (const activation of await this.listRunningActivations()) if (activation.ownerReplica) owners.add(activation.ownerReplica);
    return [...owners];
  }
  /**
   * Close out the running activations and open turns of replicas that stopped, each with its replica's reason. Only
   * work still open when the write lock is held changes, so two replicas closing out the same work change it once.
   * Activations become failed; turns become failed and are noted as interrupted, so the next turn is told.
   */
  interruptOwnedBy(reasons: ReadonlyMap<string, string>, nowIso: string): Promise<{ activations: SentinelActivation[]; turns: AgentTurn[] }> {
    const owners = [...reasons.keys()];
    if (!owners.length) return Promise.resolve({ activations: [], turns: [] });
    return this.#db.transaction(async tx => {
      const activations: SentinelActivation[] = [];
      for (const row of await tx.all("SELECT activation_json FROM zero_ha_sentinel_activations WHERE status = 'running'")) {
        const current = parseRow<SentinelActivation>(row, "activation_json");
        const reason = current.ownerReplica ? reasons.get(current.ownerReplica) : undefined;
        if (!reason) continue;
        const next: SentinelActivation = { ...current, status: "failed", error: reason, finishedAt: nowIso };
        await tx.run("UPDATE zero_ha_sentinel_activations SET status = ?, activation_json = ?, finished_at = ? WHERE id = ? AND status = 'running'", [next.status, JSON.stringify(next), nowIso, next.id]);
        await tx.run("UPDATE zero_ha_agent_turns SET status = ?, error = ?, note = ?, finished_at = ? WHERE legacy_activation_id = ? AND status IN ('queued', 'running')", ["failed", reason, "interrupted", nowIso, next.id]);
        activations.push(next);
      }
      const turns: AgentTurn[] = [];
      const open = await tx.all(`SELECT * FROM zero_ha_agent_turns WHERE status IN ('queued', 'running') AND legacy_activation_id IS NULL AND owner_replica IN (${owners.map(() => "?").join(", ")})`, owners);
      for (const row of open) {
        const current = turnFromRow(row);
        const reason = reasons.get(current.ownerReplica!)!;
        await tx.run("UPDATE zero_ha_agent_turns SET status = 'failed', error = ?, note = 'interrupted', finished_at = ? WHERE id = ?", [reason, nowIso, current.id]);
        turns.push({ ...current, status: "failed", error: reason, note: "interrupted", finishedAt: nowIso });
      }
      return { activations, turns };
    });
  }
  async countActivationsSince(sentinelId: string, sinceIso: string): Promise<number> {
    return Number(first(await this.#db.all("SELECT COUNT(*) AS n FROM zero_ha_sentinel_activations WHERE sentinel_id = ? AND started_at >= ? AND status != 'skipped'", [sentinelId, sinceIso]))?.n ?? 0);
  }

  // Virtual files
  async listFiles(sentinelId: string): Promise<Array<Omit<SentinelFile, "content"> & { bytes: number }>> {
    await this.#require(this.#db, sentinelId);
    return (await this.#db.all("SELECT path, revision, content, author_kind, author, updated_at FROM zero_ha_sentinel_files WHERE sentinel_id = ? ORDER BY path", [sentinelId]))
      .filter(r => !HIDDEN_FILES.has(String(r.path)))
      .map(r => ({ sentinelId, path: String(r.path), revision: Number(r.revision), bytes: Buffer.byteLength(String(r.content), "utf8"), authorKind: r.author_kind as SentinelFileAuthorKind, author: String(r.author), updatedAt: String(r.updated_at) }));
  }
  getFile(sentinelId: string, path: string): Promise<SentinelFile | null> { return this.#getFile(this.#db, sentinelId, path); }
  async #getFile(q: SharedSql, sentinelId: string, path: string): Promise<SentinelFile | null> {
    const found = first(await q.all("SELECT * FROM zero_ha_sentinel_files WHERE sentinel_id = ? AND path = ?", [sentinelId, path]));
    return found ? { sentinelId, path, revision: Number(found.revision), content: String(found.content), authorKind: found.author_kind as SentinelFileAuthorKind, author: String(found.author), updatedAt: String(found.updated_at) } : null;
  }
  async listFileRevisions(sentinelId: string, path: string): Promise<SentinelFileRevision[]> {
    return (await this.#db.all("SELECT * FROM zero_ha_sentinel_file_revisions WHERE sentinel_id = ? AND path = ? ORDER BY revision DESC", [sentinelId, path]))
      .map(r => ({ sentinelId, path, revision: Number(r.revision), content: String(r.content), digest: String(r.digest), authorKind: r.author_kind as SentinelFileAuthorKind, author: String(r.author), createdAt: String(r.created_at) }));
  }
  putFile(sentinelId: string, path: string, content: string, expectedRevision: number | null, authorKind: SentinelFileAuthorKind, author: string): Promise<SentinelFile> {
    return this.#db.transaction(async tx => { await this.#require(tx, sentinelId); return this.#putFile(tx, sentinelId, path, content, expectedRevision, authorKind, author); });
  }
  async #putFile(q: SharedSql, sentinelId: string, path: string, content: string, expectedRevision: number | null, authorKind: SentinelFileAuthorKind, author: string): Promise<SentinelFile> {
    checkSentinelFile(path, content);
    const current = await this.#getFile(q, sentinelId, path);
    if (current && expectedRevision !== current.revision) throw new SentinelStoreError("File changed. Reload before saving.", 409);
    if (!current && expectedRevision !== null) throw new SentinelStoreError("File not found.", 404);
    if (!current && Number(first(await q.all("SELECT COUNT(*) AS n FROM zero_ha_sentinel_files WHERE sentinel_id = ?", [sentinelId]))?.n ?? 0) >= SENTINEL_MAX_FILES) throw new SentinelStoreError("File limit reached.", 409);
    const now = new Date().toISOString();
    const revision = (current?.revision ?? 0) + 1;
    if (current) await q.run("UPDATE zero_ha_sentinel_files SET revision = ?, content = ?, author_kind = ?, author = ?, updated_at = ? WHERE sentinel_id = ? AND path = ?", [revision, content, authorKind, author, now, sentinelId, path]);
    else await q.run("INSERT INTO zero_ha_sentinel_files (sentinel_id, path, revision, content, author_kind, author, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [sentinelId, path, revision, content, authorKind, author, now]);
    await q.run("INSERT INTO zero_ha_sentinel_file_revisions (sentinel_id, path, revision, content, digest, author_kind, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [sentinelId, path, revision, content, createHash("sha256").update(content).digest("hex"), authorKind, author, now]);
    await q.run("DELETE FROM zero_ha_sentinel_file_revisions WHERE sentinel_id = ? AND path = ? AND revision <= ?", [sentinelId, path, revision - MAX_REVISIONS_PER_FILE]);
    return { sentinelId, path, revision, content, authorKind, author, updatedAt: now };
  }
  async deleteFile(sentinelId: string, path: string, expectedRevision?: number): Promise<boolean> {
    await this.#require(this.#db, sentinelId);
    if ((SENTINEL_FILE_DEFAULTS as readonly string[]).includes(path)) throw new SentinelStoreError("Default Sentinel files cannot be deleted.", 409);
    return this.#db.transaction(async tx => {
      const current = await this.#getFile(tx, sentinelId, path);
      if (!current) return false;
      if (expectedRevision !== undefined && expectedRevision !== current.revision) throw new SentinelStoreError("File changed. Reload before deleting.", 409);
      await tx.run("DELETE FROM zero_ha_sentinel_files WHERE sentinel_id = ? AND path = ?", [sentinelId, path]);
      await tx.run("DELETE FROM zero_ha_sentinel_file_revisions WHERE sentinel_id = ? AND path = ?", [sentinelId, path]);
      return true;
    });
  }

  // Triggers
  listTriggers(sentinelId?: string): Promise<SentinelTrigger[]> { return this.#listTriggers(this.#db, sentinelId); }
  async #listTriggers(q: SharedSql, sentinelId?: string): Promise<SentinelTrigger[]> {
    const rows = sentinelId ? await q.all("SELECT trigger_json FROM zero_ha_sentinel_triggers WHERE sentinel_id = ? ORDER BY id LIMIT 500", [sentinelId]) : await q.all("SELECT trigger_json FROM zero_ha_sentinel_triggers ORDER BY id LIMIT 2000");
    return rows.map(value => parseRow<SentinelTrigger>(value, "trigger_json")).filter(trigger => isSentinelTriggerKind(trigger.kind));
  }
  getTrigger(id: string): Promise<SentinelTrigger | null> { return this.#getTrigger(this.#db, id); }
  async #getTrigger(q: SharedSql, id: string): Promise<SentinelTrigger | null> {
    const found = first(await q.all("SELECT trigger_json FROM zero_ha_sentinel_triggers WHERE id = ?", [id]));
    const trigger = found ? parseRow<SentinelTrigger>(found, "trigger_json") : null;
    return trigger && isSentinelTriggerKind(trigger.kind) ? trigger : null;
  }
  async #writeTrigger(q: SharedSql, trigger: SentinelTrigger, insert = false): Promise<void> {
    const json = JSON.stringify(trigger);
    if (insert) await q.run("INSERT INTO zero_ha_sentinel_triggers (id, sentinel_id, automation_id, kind, enabled, next_fire_at, active_claim, trigger_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [trigger.id, trigger.sentinelId, trigger.automationId, trigger.kind, trigger.enabled ? 1 : 0, trigger.nextFireAt, trigger.activeClaim ?? null, json]);
    else await q.run("UPDATE zero_ha_sentinel_triggers SET enabled = ?, next_fire_at = ?, active_claim = ?, trigger_json = ? WHERE id = ?", [trigger.enabled ? 1 : 0, trigger.nextFireAt, trigger.activeClaim ?? null, json, trigger.id]);
  }
  createTrigger(sentinelId: string, value: unknown, nowMs = Date.now()): Promise<SentinelTrigger> {
    const input = parseSentinelTriggerInput(value);
    return this.#db.transaction(async tx => {
      await this.#require(tx, sentinelId);
      if ((await this.#listTriggers(tx, sentinelId)).length >= MAX_TRIGGERS_PER_SENTINEL) throw new SentinelStoreError("Trigger limit reached.", 409);
      const trigger = newSentinelTrigger(sentinelId, input, nowMs);
      await this.#writeTrigger(tx, trigger, true);
      return trigger;
    });
  }
  updateTrigger(id: string, patch: SentinelTriggerPatch, expectedVersion?: number, nowMs = Date.now()): Promise<SentinelTrigger> {
    return this.#db.transaction(async tx => {
      const next = updatedSentinelTrigger(await this.#getTrigger(tx, id), patch, expectedVersion, nowMs);
      await this.#writeTrigger(tx, next);
      return next;
    });
  }
  requestCheck(id: string, nowMs = Date.now()): Promise<SentinelTrigger | null> {
    return this.#db.transaction(async tx => {
      const next = checkRequestedSentinelTrigger(await this.#getTrigger(tx, id), nowMs);
      if (next) await this.#writeTrigger(tx, next);
      return next;
    });
  }
  async deleteTrigger(id: string): Promise<boolean> {
    return await this.#db.run("DELETE FROM zero_ha_sentinel_triggers WHERE id = ? AND active_claim IS NULL", [id]) > 0;
  }
  deleteTriggersForAutomation(automationId: string): Promise<number> {
    return this.#db.run("DELETE FROM zero_ha_sentinel_triggers WHERE automation_id = ? AND active_claim IS NULL", [automationId]);
  }
  async listDueTriggers(nowMs: number): Promise<SentinelTrigger[]> {
    return (await this.#db.all("SELECT trigger_json FROM zero_ha_sentinel_triggers WHERE enabled = 1 AND next_fire_at IS NOT NULL AND next_fire_at <= ? ORDER BY next_fire_at LIMIT 200", [new Date(nowMs).toISOString()])).map(value => parseRow<SentinelTrigger>(value, "trigger_json"));
  }
  claimTrigger(id: string, nextFireAt: string | null, nowMs = Date.now()): Promise<SentinelTrigger | null> {
    return this.#db.transaction(async tx => {
      const next = claimedSentinelTrigger(await this.#getTrigger(tx, id), nextFireAt, nowMs);
      if (next) await this.#writeTrigger(tx, next);
      return next;
    });
  }
  releaseTrigger(id: string, claim: string, update: SentinelTriggerRelease, nowMs = Date.now()): Promise<SentinelTrigger | null> {
    return this.#db.transaction(async tx => {
      const next = releasedSentinelTrigger(await this.#getTrigger(tx, id), claim, update, nowMs);
      if (next) await this.#writeTrigger(tx, next);
      return next;
    });
  }
  async close(): Promise<void> { if (this.#ownsDb) await this.#db.close(); }
}
