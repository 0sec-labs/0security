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
      await a.saveRooms([room("c1"), room("c2")]);
      expect((await b.loadRooms()).map(item => item.id)).toEqual(["c1", "c2"]);
    }));

    it("replaces the whole room set on save", () => each(async (a, b) => {
      await a.saveRooms([room("old")]);
      await a.saveRooms([room("new")]);
      expect((await b.loadRooms()).map(item => item.id)).toEqual(["new"]);
    }));
  });
}
