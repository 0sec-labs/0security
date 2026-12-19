// Two CollaborationService instances on one shared PostgreSQL, standing for two replicas. The compare-and-swap window
// is made exact here: the store on the "loser" is wrapped so a competing write from the other replica lands between its
// read and its write, which is the interleaving a busy second replica produces and which a lost write would swallow.
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { CollaborationRoom, CollaborationRoomStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { CollaborationService, type CollaborationIdentity } from "./web/collaboration.js";

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

/** A store that runs `interleave` once, after its first read and before its first write. */
function racing(store: CollaborationRoomStore, interleave: () => Promise<void>): CollaborationRoomStore {
  let armed = true;
  return {
    workspaceId: store.workspaceId,
    async load() {
      const set = await store.load();
      if (armed) { armed = false; await interleave(); }
      return set;
    },
    save: (rooms, version) => store.save(rooms, version),
    close: () => store.close(),
  };
}

const identity = (userId: string): CollaborationIdentity => ({ workspaceId: "team", userId, displayName: userId.toUpperCase(), role: "editor" });

describe.skipIf(!POSTGRES_URL)("collaboration across replicas on one database (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });

  async function twoReplicas() {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    const handle = (await openHaSessionStore(env(), { schema }))!;
    const sessions = new Map([["alice", identity("alice")], ["bob", identity("bob")]]);
    const service = (store: CollaborationRoomStore) => new CollaborationService({ workspaceId: "team", store, resolveSession: id => sessions.get(id) });
    const shared = handle.collaboration("team");
    return { handle, service, shared, schema };
  }

  it("keeps both rooms when a second replica writes between this replica's read and its write", async () => {
    const { handle, service, shared } = await twoReplicas();
    const a = service(shared);
    const b = service(shared);
    await a.registerRoom("workflow", "first", "alice");

    // Replica B reads the room set (seeing only "first"), then replica A creates "second", then B writes.
    // Without the version check B's write would replace the document and drop "second" without any error.
    const racingB = service(racing(shared, async () => { await a.registerRoom("workflow", "second", "alice"); }));
    const joined = await racingB.registerRoom("workflow", "first", "bob");

    expect(joined.members.map(member => member.userId)).toEqual(["alice", "bob"]);
    // Both rooms survive, and each replica reads both.
    for (const id of ["first", "second"]) {
      const snapshot = await a.roomSnapshot("workflow", id, "alice");
      expect(snapshot.id).toBe(id);
    }
    expect((await b.overview("alice")).workspaceId).toBe("team");
    await handle.store.close();
  });

  it("gives up with a retryable 409 when every swap keeps losing, rather than writing over another replica", async () => {
    const { handle, service, shared } = await twoReplicas();
    const a = service(shared);
    await a.registerRoom("workflow", "first", "alice");
    // A store whose every read is immediately invalidated: this replica can never win the swap.
    let version = 0;
    const alwaysStale: CollaborationRoomStore = {
      workspaceId: shared.workspaceId,
      async load() { const set = await shared.load(); await a.registerRoom("workflow", `churn-${version++}`, "alice"); return set; },
      save: (rooms, expected) => shared.save(rooms, expected),
      close: () => shared.close(),
    };
    await expect(service(alwaysStale).registerRoom("workflow", "first", "bob")).rejects.toMatchObject({ statusCode: 409 });
    // Nothing was overwritten: the room still lists only the members that were written successfully.
    expect((await a.roomSnapshot("workflow", "first", "alice")).members.map(member => member.userId)).toEqual(["alice"]);
    await handle.store.close();
  });

  it("stores the room document once per workspace and bumps its version on each accepted write", async () => {
    const { handle, service, shared } = await twoReplicas();
    const a = service(shared);
    const before = (await shared.load()).version;
    await a.registerRoom("report", "r1", "alice");
    const after = await shared.load();
    expect(after.version).toBe(before + 1);
    expect(after.rooms.map((room: CollaborationRoom) => `${room.kind}:${room.id}`)).toEqual(["report:r1"]);
    await handle.store.close();
  });
});
