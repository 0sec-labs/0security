import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeAuditLog, oldestAuditId, queryAuditChainEvents, recordAudit } from "./audit-log.js";
import { closeSiemQueue, openSiemQueue } from "./siem-queue.js";

const dirs: string[] = [];
const fresh = () => { const dir = mkdtempSync(join(tmpdir(), "zero-siem-queue-")); dirs.push(dir); return join(dir, "server.db"); };
afterEach(() => { closeSiemQueue(); closeAuditLog(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("siem queue store", () => {
  it("is idempotent on insert, reads in id order, trims and deletes, and survives a reopen", () => {
    const path = fresh();
    const q = openSiemQueue(path);
    q.insert([{ id: 3, payload: "c" }, { id: 1, payload: "a" }, { id: 2, payload: "b" }]);
    q.insert([{ id: 2, payload: "changed" }]);
    expect(q.read(0, 10)).toEqual([{ id: 1, payload: "a" }, { id: 2, payload: "b" }, { id: 3, payload: "c" }]);
    expect(q.count(1)).toBe(2);
    expect(q.bounds()).toEqual({ first: 1, last: 3 });
    q.setMeta("sink:x", "{}"); q.setMeta("sink:x", "{\"a\":1}"); q.setMeta("backfill:*", "4");
    expect(q.metaKeys("sink:")).toEqual(["sink:x"]);
    closeSiemQueue();
    const again = openSiemQueue(path);
    expect(again.getMeta("sink:x")).toBe("{\"a\":1}");
    expect(again.trimTo(2)).toBe(1);
    expect(again.bounds()).toEqual({ first: 2, last: 3 });
    expect(again.deleteThrough(2)).toBe(1);
    again.transaction(() => { again.insert([{ id: 9, payload: "z" }]); again.setMeta("enqueued", "9"); });
    expect(again.read(0, 10).map(row => row.id)).toEqual([3, 9]);
    again.deleteMeta("backfill:*");
    expect(again.getMeta("backfill:*")).toBeNull();
    expect(() => again.transaction(() => { again.insert([{ id: 10, payload: "y" }]); throw new Error("boom"); })).toThrow("boom");
    expect(again.count()).toBe(2);
  });

  it("queryAuditChainEvents returns events after an id with their chain hashes", () => {
    const dbPath = fresh();
    for (let i = 0; i < 4; i++) recordAudit({ actor: "a", action: "x.y", subject: String(i) }, { dbPath });
    const rows = queryAuditChainEvents({ afterId: 1, limit: 2 }, { dbPath });
    expect(rows.map(row => row.id)).toEqual([2, 3]);
    expect(rows[1]!.prevHash).toBe(rows[0]!.hash);
    expect(oldestAuditId({ dbPath })).toBe(1);
  });
});
