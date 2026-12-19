import { describe, expect, it } from "vitest";
import type { AuditLogStore } from "@0/engine/storage";

export interface AuditLogHarness {
  open(): Promise<AuditLogStore>;
}

/** One behaviour suite for every AuditLogStore. */
export function auditLogStoreContract(name: string, harness: () => Promise<AuditLogHarness>, skip = false): void {
  const suite = skip ? describe.skip : describe;
  suite(`AuditLogStore contract: ${name}`, () => {
    const opened: AuditLogStore[] = [];
    const open = async (h: AuditLogHarness) => { const store = await h.open(); opened.push(store); return store; };
    const fresh = async () => { const h = await harness(); return { h, a: await open(h) }; };

    it("appends and lists newest first", async () => {
      const { a } = await fresh();
      await a.append({ actor: "ada", action: "user.login", subject: "ada" });
      await a.append({ actor: "bo", action: "user.logout", subject: "bo" });
      const page = await a.list({ limit: 10 });
      expect(page.events.map(event => event.action)).toEqual(["user.logout", "user.login"]);
      expect(await a.latestId()).toBe(2);
      expect(await a.oldestId()).toBe(1);
    });

    it("verifies the hash chain after appends", async () => {
      const { a } = await fresh();
      for (let i = 0; i < 5; i++) await a.append({ actor: "ada", action: `step.${i}`, subject: String(i) });
      const report = await a.verify();
      expect(report.ok).toBe(true);
      expect(report.rows).toBeGreaterThanOrEqual(5);
    });

    it("shares events between two handles, like two replicas", async () => {
      const { h, a } = await fresh();
      const b = await open(h);
      await a.append({ actor: "ada", action: "shared", subject: "x" });
      expect((await b.list()).events[0]?.action).toBe("shared");
      expect(await b.latestId()).toBe(await a.latestId());
    });

    it("assigns contiguous ids under parallel writers", async () => {
      const { h, a } = await fresh();
      const b = await open(h);
      await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).append({ actor: "w", action: "race", subject: String(i) })));
      expect(await a.latestId()).toBe(20);
      const rows = await a.queryChainRows();
      expect(rows.map(row => row.id)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      expect((await a.verify()).ok).toBe(true);
    });
  });
}
