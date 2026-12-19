import { describe, expect, it } from "vitest";
import type { CollaborationRoom, CollaborationRoomStore } from "@0/engine/storage";

export interface CollaborationHarness {
  open(): Promise<CollaborationRoomStore>;
}

const room = (id: string): CollaborationRoom => ({
  kind: "conversation",
  id,
  revision: 1,
  createdBy: { userId: "ada", displayName: "Ada" },
  createdAt: 1_700_000_000_000,
  members: [{ userId: "ada", displayName: "Ada", role: "owner", joinedAt: 1_700_000_000_000 }],
});

/** One behaviour suite for every CollaborationRoomStore. */
export function collaborationStoreContract(name: string, harness: () => Promise<CollaborationHarness>, skip = false): void {
  const suite = skip ? describe.skip : describe;
  suite(`CollaborationRoomStore contract: ${name}`, () => {
    const each = async (fn: (a: CollaborationRoomStore, b: CollaborationRoomStore) => Promise<void>) => {
      const h = await harness();
      const a = await h.open();
      const b = await h.open();
      try { await fn(a, b); } finally { await a.close(); await b.close(); }
    };

    it("saves rooms and loads them from another handle", () => each(async (a, b) => {
      const before = await a.load();
      expect(await a.save([room("c1"), room("c2")], before.version)).toBe(true);
      const after = await b.load();
      expect(after.rooms.map(item => item.id)).toEqual(["c1", "c2"]);
      expect(after.version).toBeGreaterThan(before.version);
    }));

    it("replaces the whole room set on save", () => each(async (a, b) => {
      await a.save([room("old")], (await a.load()).version);
      await a.save([room("new")], (await a.load()).version);
      expect((await b.load()).rooms.map(item => item.id)).toEqual(["new"]);
    }));

    it("refuses a save from a stale version so a concurrent writer cannot be overwritten", () => each(async (a, b) => {
      const start = await a.load();
      // Both handles read the same version, then both try to write: exactly one wins.
      expect(await a.save([room("from-a")], start.version)).toBe(true);
      expect(await b.save([room("from-b")], start.version)).toBe(false);
      // The loser's change is not lost: it re-reads and applies on top of what the winner wrote.
      const current = await b.load();
      expect(current.rooms.map(item => item.id)).toEqual(["from-a"]);
      expect(await b.save([...current.rooms, room("from-b")], current.version)).toBe(true);
      expect((await a.load()).rooms.map(item => item.id)).toEqual(["from-a", "from-b"]);
    }));
  });
}
