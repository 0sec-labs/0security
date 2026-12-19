import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SecurityWorkflowStore, SentinelStore, type SentinelDataStore, type WorkflowDefinitionStore } from "@0/engine/storage";
import { createSecurityWorkflowTemplate } from "@0/engine/shared";
import { WebSentinelService } from "./sentinels.js";
import type { SentinelSessionEvent } from "./sentinel-runner.js";

const P = "/api/console/sentinels";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A local store whose every method answers with a promise, as a store shared by several replicas does. */
function later<T extends object>(target: T): T {
  return new Proxy(target, { get(object, key) {
    const value = Reflect.get(object, key, object) as unknown;
    return typeof value === "function" ? (...args: unknown[]) => new Promise((resolve, reject) => setTimeout(() => { try { resolve((value as (...a: unknown[]) => unknown).apply(object, args)); } catch (error) { reject(error); } }, 0)) : value;
  } });
}

function fixture(persistent: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "zero-sentinel-async-"));
  dirs.push(dir);
  const dbPath = join(dir, "control.db");
  const sentinels = new SentinelStore(dbPath);
  const workflows = new SecurityWorkflowStore(dbPath);
  const listeners = new Map<string, Set<(event: SentinelSessionEvent) => void>>();
  const emit = (id: string, event: SentinelSessionEvent) => { for (const listener of [...(listeners.get(id) ?? [])]) listener(event); };
  let counter = 0;
  const missions = {
    create: vi.fn(() => ({ id: `mission-${++counter}` })),
    send: vi.fn(async (id: string, text: string) => { emit(id, { type: "user", text }); return {}; }),
    pendingDecisions: () => 0,
    subscribe: (id: string, listener: (event: SentinelSessionEvent) => void) => { const set = listeners.get(id) ?? new Set(); set.add(listener); listeners.set(id, set); return () => set.delete(listener); },
    cancel: async () => ({}),
    usage: () => ({ costUsd: 0 }),
    exists: () => true,
  };
  const stores = { sentinels: later(sentinels) as unknown as SentinelDataStore, workflows: later(workflows) as unknown as WorkflowDefinitionStore };
  const service = new WebSentinelService({ stores, dbPath, missions, persistentThread: () => persistent });
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL(`http://localhost${path}`);
    return (await service.handle(url.pathname, method, body, url.searchParams))!;
  };
  return { service, sentinels, workflows, call, emit, missions };
}

describe("Sentinels on a store that answers with promises", () => {
  for (const persistent of [false, true]) {
    it(`creates, triggers and records a run (${persistent ? "standing thread" : "child thread"})`, async () => {
      const f = fixture(persistent);
      const created = (await f.call("POST", P, { name: "Watcher", skills: [], instructions: "Watch." })).data as { sentinel: { id: string } };
      const id = created.sentinel.id;
      expect((await f.call("POST", `${P}/${id}/resume`, { acknowledge: true })).status).toBe(200);
      const automation = f.workflows.save({ ...createSecurityWorkflowTemplate("dependency-review", { target: "." }), ownerSentinelId: id });
      const trigger = await f.call("POST", `${P}/${id}/triggers`, { automationId: automation.id, kind: "schedule", schedule: { frequency: "minutes", every: 5 }, enabled: true, approval: "enable-reviewed-trigger" });
      expect(trigger.status).toBe(201);
      const triggerId = (trigger.data as { trigger: { id: string } }).trigger.id;
      await f.service.tick(Date.parse(f.sentinels.getTrigger(triggerId)!.nextFireAt!) + 1_000);
      expect(f.missions.send).toHaveBeenCalledTimes(1);
      const missionId = f.missions.send.mock.calls[0]![0];
      f.emit(missionId, { type: "usage" });
      f.emit(missionId, { type: "turn-complete", stopReason: "end_turn" });
      await vi.waitFor(() => {
        const done = persistent ? f.sentinels.listTurns(id).find(turn => turn.triggerId === triggerId) : f.sentinels.listActivations(id)[0];
        expect(done?.status).toBe("completed");
      });
      expect(f.sentinels.getTrigger(triggerId)?.activeClaim).toBeUndefined();
      await f.service.dispose();
      f.sentinels.close(); f.workflows.close();
    });
  }
});
