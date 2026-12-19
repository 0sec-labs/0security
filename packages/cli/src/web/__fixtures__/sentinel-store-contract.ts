import { describe, expect, it } from "vitest";
import type { SentinelDataStore, WebhookDeliveryStore, WorkflowDefinitionStore, WorkflowTriggerDataStore } from "@0/engine/storage";

/** One replica's view of the stores. Two of these on one database stand for two replicas. */
export interface SentinelStores {
  sentinels: SentinelDataStore;
  workflows: WorkflowDefinitionStore;
  workflowTriggers: WorkflowTriggerDataStore;
  deliveries?: WebhookDeliveryStore;
  close(): Promise<void>;
}
export interface SentinelStoreHarness { open(): Promise<SentinelStores> }

const NOW = Date.parse("2026-03-02T10:00:00Z");
const draft = (name = "Dependency review") => ({ name, instructions: "Review dependencies", target: "source:/workspace", nodes: [{ id: "start", type: "trigger", label: "Manual", enabled: true }, { id: "audit", type: "audit", label: "Audit", enabled: true }], edges: [{ source: "start", target: "audit" }] });
/** 0 when the call succeeds, else the store error's HTTP status. A thunk, so a store that throws at once is caught too. */
const status = async (work: () => unknown): Promise<number> => {
  try { await work(); return 0; } catch (error) { return (error as { statusCode?: number }).statusCode ?? -1; }
};

/** One behaviour suite for the Sentinel, workflow and webhook delivery stores, run on two handles at once. */
export function sentinelStoreContract(name: string, harness: () => Promise<SentinelStoreHarness>, skip = false): void {
  const suite = skip ? describe.skip : describe;
  suite(`Sentinel and workflow store contract: ${name}`, () => {
    const each = async (fn: (a: SentinelStores, b: SentinelStores) => Promise<void>) => {
      const h = await harness();
      const a = await h.open();
      const b = await h.open();
      try { await fn(a, b); } finally { await a.close(); await b.close(); }
    };

    it("a Sentinel made on one handle is read, edited and deleted on the other", () => each(async (a, b) => {
      const made = await a.sentinels.create({ name: "Watcher" }, "owner-1");
      expect(await b.sentinels.get(made.id)).toMatchObject({ id: made.id, name: "Watcher", owner: "owner-1", version: 1 });
      expect((await b.sentinels.list()).map(s => s.id)).toContain(made.id);
      expect((await b.sentinels.listFiles(made.id)).map(f => f.path).sort()).toEqual(["AGENTS.md", "NOTES.md"]);
      const updated = await b.sentinels.update(made.id, { version: 1, name: "Watcher 2" });
      expect(updated.version).toBe(2);
      expect(await status(() => a.sentinels.update(made.id, { version: 1, name: "stale" }))).toBe(409);
      expect((await a.sentinels.setStatus(made.id, "paused", 2)).status).toBe("paused");
      expect((await b.sentinels.list("paused")).map(s => s.id)).toContain(made.id);
      expect(await a.sentinels.delete(made.id)).toBe(true);
      expect(await b.sentinels.get(made.id)).toBeNull();
      expect(await status(() => b.sentinels.listFiles(made.id))).toBe(404);
    }));

    it("one handle wins a concurrent trigger claim; a release needs the claim", () => each(async (a, b) => {
      const s = await a.sentinels.create({ name: "Scheduler" });
      const t = await a.sentinels.createTrigger(s.id, { automationId: "wf1", kind: "schedule", schedule: { frequency: "minutes", every: 10 }, enabled: true }, NOW);
      expect(await b.sentinels.requestCheck(t.id, NOW)).toMatchObject({ nextFireAt: new Date(NOW).toISOString() });
      expect((await a.sentinels.listDueTriggers(NOW)).map(x => x.id)).toEqual([t.id]);
      const claims = await Promise.all([a.sentinels.claimTrigger(t.id, "2026-03-02T10:10:00.000Z", NOW), b.sentinels.claimTrigger(t.id, "2026-03-02T10:10:00.000Z", NOW)]);
      const won = claims.filter(Boolean);
      expect(won).toHaveLength(1);
      expect(await status(() => b.sentinels.updateTrigger(t.id, { enabled: false }))).toBe(409);
      expect(await a.sentinels.deleteTrigger(t.id)).toBe(false);
      expect(await b.sentinels.releaseTrigger(t.id, "not-the-claim", { lastStatus: "x" }, NOW)).toBeNull();
      const released = await b.sentinels.releaseTrigger(t.id, won[0]!.activeClaim!, { lastStatus: "running" }, NOW);
      expect(released).toMatchObject({ lastStatus: "running", nextFireAt: "2026-03-02T10:10:00.000Z" });
      expect(released?.activeClaim).toBeUndefined();
      expect(await a.sentinels.listDueTriggers(NOW)).toEqual([]);
    }));

    it("the same turn cause reserved on both handles at once is queued once", () => each(async (a, b) => {
      const s = await a.sentinels.create({ name: "Turns" });
      const reserve = (store: SentinelDataStore) => store.reserveTurn({ agentId: s.id, origin: "github", detail: { via: "poll" }, sessionId: "m1", idempotencyKey: "pr:1:abc", ownerPid: 1, nowIso: "2026-03-02T10:00:00.000Z" });
      const results = await Promise.all([reserve(a.sentinels), reserve(b.sentinels)]);
      expect(results.filter(r => "turn" in r)).toHaveLength(1);
      expect(results.filter(r => "duplicate" in r)).toHaveLength(1);
      const turn = results.find(r => "turn" in r) as { turn: { id: string; seq?: number } };
      expect(turn.turn.seq).toBe(1);
      expect((await b.sentinels.getTurnByKey(s.id, "pr:1:abc"))?.id).toBe(turn.turn.id);
      await b.sentinels.updateTurn(turn.turn.id, { status: "completed", costUsd: 1.5, startedAt: "2026-03-02T10:00:01.000Z", finishedAt: "2026-03-02T10:05:00.000Z" });
      expect(await a.sentinels.spentSince(s.id, "2026-03-02T00:00:00.000Z")).toBeCloseTo(1.5);
      expect((await a.sentinels.lastDeliveredTurn(s.id))?.id).toBe(turn.turn.id);
      expect((await a.sentinels.listTurns(s.id)).map(x => x.id)).toEqual([turn.turn.id]);
      expect((await a.sentinels.usageSince("2026-03-02T00:00:00.000Z")).map(x => x.costUsd)).toEqual([1.5]);
      const skipped = await a.sentinels.recordSkippedTurn({ agentId: s.id, origin: "schedule", detail: {}, idempotencyKey: "skip-1", reason: "Budget reached", nowIso: "2026-03-02T10:06:00.000Z" });
      expect((await b.sentinels.recordSkippedTurn({ agentId: s.id, origin: "schedule", detail: {}, idempotencyKey: "skip-1", reason: "Budget reached", nowIso: "2026-03-02T10:07:00.000Z" })).id).toBe(skipped.id);
      expect(skipped.seq).toBe(2);
    }));

    it("activations are turns, count toward spend and budgets, and close out on either handle", () => each(async (a, b) => {
      const s = await a.sentinels.create({ name: "Budget", dailyBudgetUsd: 1 });
      const activation = await a.sentinels.createActivation({ sentinelId: s.id, sentinelVersion: 1, skills: [], status: "running", trigger: { kind: "manual" }, ownerPid: 1, startedAt: new Date(NOW).toISOString() }, { idempotencyKey: "manual:1" });
      expect((await b.sentinels.listRunningActivations()).map(x => x.id)).toContain(activation.id);
      await b.sentinels.updateActivation(activation.id, { status: "completed", costUsd: 2, finishedAt: new Date(NOW + 1000).toISOString() });
      expect(await a.sentinels.getActivation(activation.id)).toMatchObject({ status: "completed", costUsd: 2 });
      expect(await a.sentinels.listRunningActivations()).toEqual([]);
      expect(await a.sentinels.countActivationsSince(s.id, "2026-03-02T00:00:00.000Z")).toBe(1);
      expect(await b.sentinels.spentSince(s.id, "2026-03-02T00:00:00.000Z")).toBe(2);
      expect(await b.sentinels.budgetRefusal(s.id, undefined, NOW + 2000)).toMatch(/Budget reached/);
      expect((await a.sentinels.listActivations(s.id)).map(x => x.id)).toEqual([activation.id]);
    }));

    it("a trigger turns itself off after three failed turns, written from either handle", () => each(async (a, b) => {
      const s = await a.sentinels.create({ name: "Breaker" });
      const t = await a.sentinels.createTrigger(s.id, { automationId: "wf1", kind: "schedule", schedule: { frequency: "minutes", every: 10 }, enabled: true }, NOW);
      await a.sentinels.noteTurnResult(t.id, { status: "failed", error: "one" }, NOW);
      await b.sentinels.noteTurnResult(t.id, { status: "failed", error: "two" }, NOW);
      const third = await a.sentinels.noteTurnResult(t.id, { status: "failed", error: "three" }, NOW);
      expect(third).toMatchObject({ disabled: true, trigger: { enabled: false, lastStatus: "failing", consecutiveFailures: 3 } });
      expect(await b.sentinels.getTrigger(t.id)).toMatchObject({ enabled: false, lastStatus: "failing" });
      const refused = await b.sentinels.reserveTurn({ agentId: s.id, origin: "schedule", detail: {}, triggerId: t.id, sessionId: "m", ownerPid: 1, nowIso: "2026-03-02T10:00:00.000Z" });
      expect(refused).toHaveProperty("refused");
    }));

    it("two writers of one file revision: one wins, the other is told it changed", () => each(async (a, b) => {
      const s = await a.sentinels.create({ name: "Files" });
      const notes = await b.sentinels.getFile(s.id, "NOTES.md");
      const writes = await Promise.all([status(() => a.sentinels.putFile(s.id, "NOTES.md", "from a", notes!.revision, "human", "a")), status(() => b.sentinels.putFile(s.id, "NOTES.md", "from b", notes!.revision, "human", "b"))]);
      expect(writes.sort()).toEqual([0, 409]);
      expect((await a.sentinels.getFile(s.id, "NOTES.md"))?.revision).toBe(2);
      expect((await b.sentinels.listFileRevisions(s.id, "NOTES.md")).map(r => r.revision)).toEqual([2, 1]);
      await a.sentinels.putFile(s.id, "extra.md", "é", null, "agent", "s");
      expect((await b.sentinels.listFiles(s.id)).find(f => f.path === "extra.md")?.bytes).toBe(2);
      expect(await status(() => b.sentinels.deleteFile(s.id, "AGENTS.md"))).toBe(409);
      expect(await b.sentinels.deleteFile(s.id, "extra.md")).toBe(true);
      expect(await a.sentinels.getFile(s.id, "extra.md")).toBeNull();
    }));

    it("workflow definitions are shared with revisions, versions and conflicts", () => each(async (a, b) => {
      const owner = await a.sentinels.create({ name: "Owner" });
      const saved = await a.workflows.save({ ...draft(), ownerSentinelId: owner.id });
      const { createdAt: _c, updatedAt: _u, ...input } = saved;
      expect(await b.workflows.get(saved.id)).toMatchObject({ id: saved.id, revision: 1, ownerSentinelId: owner.id });
      expect(await status(() => b.workflows.save({ ...draft(), ownerSentinelId: "missing" }))).toBe(400);
      const edits = await Promise.all([status(() => a.workflows.save({ ...input, name: "A" })), status(() => b.workflows.save({ ...input, name: "B" }))]);
      expect(edits.sort()).toEqual([0, 409]);
      const restored = await b.workflows.rollback(saved.id, 1, 2);
      expect(restored).toMatchObject({ revision: 3, name: "Dependency review" });
      expect((await a.workflows.listVersions(saved.id)).map(v => [v.revision, v.parentRevision, v.restoredFromRevision])).toEqual([[3, 2, 1], [2, 1, null], [1, null, null]]);
      expect(await a.workflows.clearOwnerSentinel(owner.id)).toEqual([saved.id]);
      expect((await b.workflows.get(saved.id))?.ownerSentinelId ?? null).toBeNull();
      expect(await status(() => a.workflows.delete(saved.id, 1))).toBe(409);
      expect(await a.workflows.delete(saved.id)).toBe(true);
      expect(await status(() => b.workflows.save({ ...draft(), id: saved.id }))).toBe(409);
    }));

    it("workflow runs and results are shared", () => each(async (a, b) => {
      const saved = await a.workflows.save(draft("Runs"));
      const run = await a.workflows.createExecution(saved.id, "session-a");
      const snapshot = await b.workflows.createExecutionFromSnapshot(draft("Snapshot"), "session-b");
      expect((await b.workflows.listExecutions(saved.id)).map(x => x.id)).toEqual([run.id]);
      expect((await b.workflows.listExecutions(undefined, "session-b")).map(x => x.id)).toEqual([snapshot.id]);
      expect((await a.workflows.listExecutions()).length).toBeGreaterThanOrEqual(2);
      expect(await b.workflows.updateExecution(run.id, { status: "running" })).toMatchObject({ status: "running" });
      expect(await status(() => a.workflows.updateExecution(run.id, { status: "queued" }))).toBe(400);
      await a.workflows.updateExecution(run.id, { status: "completed" });
      expect(await status(() => b.workflows.updateExecution(run.id, { status: "running" }))).toBe(409);
      await b.workflows.saveExecutionResults(run.id, { ok: true });
      expect(await a.workflows.getExecutionResults(run.id)).toEqual({ ok: true });
      expect(await status(() => a.workflows.saveExecutionResults("missing", {}))).toBe(404);
    }));

    it("one handle wins a concurrent workflow schedule claim", () => each(async (a, b) => {
      const trigger = await a.workflowTriggers.create({ workflowId: "wf", workflowRevision: 1, sessionId: "s", cadence: "hourly", startAt: new Date(NOW - 3_600_000).toISOString(), timezone: "UTC", enabled: true }, NOW - 1);
      const due = Date.parse(trigger.nextFireAt) + 1;
      const claims = await Promise.all([a.workflowTriggers.claim(trigger.id, due), b.workflowTriggers.claim(trigger.id, due)]);
      const won = claims.filter(Boolean);
      expect(won).toHaveLength(1);
      expect(await b.workflowTriggers.delete(trigger.id)).toBe(false);
      expect(await a.workflowTriggers.release(trigger.id, "wrong", {})).toBeNull();
      expect(await b.workflowTriggers.release(trigger.id, won[0]!.activeClaim!, { lastStatus: "completed" })).toMatchObject({ lastStatus: "completed" });
      expect((await a.workflowTriggers.get(trigger.id))?.activeClaim).toBeUndefined();
      expect((await a.workflowTriggers.list("wf")).map(t => t.id)).toEqual([trigger.id]);
      expect(await status(() => b.workflowTriggers.update(trigger.id, { enabled: false }, 99))).toBe(-1);
      expect(await b.workflowTriggers.delete(trigger.id)).toBe(true);
    }));

    it("a webhook delivery key is claimed once across handles until released or expired", () => each(async (a, b) => {
      if (!a.deliveries || !b.deliveries) return;
      const key = `delivery-${Math.random()}`;
      const claims = await Promise.all([a.deliveries.claim(key, 60_000), b.deliveries.claim(key, 60_000)]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await a.deliveries.claim(key, 60_000)).toBe(false);
      await b.deliveries.release(key);
      expect(await a.deliveries.claim(key, 1)).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(await b.deliveries.claim(key, 60_000)).toBe(true);
    }));
  });
}
