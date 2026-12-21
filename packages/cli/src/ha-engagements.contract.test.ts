// Shared reports ("engagements"): one contract for the file store, the memory store and the PostgreSQL store, plus
// the report service over two handles at once, as two replicas would use it.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { FileEngagementDocumentStore, MemoryEngagementDocumentStore, type EngagementDocumentStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { EngagementStore } from "./web/engagements.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function workspaceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zero-engagements-"));
  dirs.push(dir);
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  return realpathSync(workspace);
}

/** Two handles on one backing store (two replicas), by workspace. */
type Harness = () => Promise<{ a: (workspace: string) => EngagementDocumentStore; b: (workspace: string) => EngagementDocumentStore }>;

function engagementStoreContract(name: string, harness: Harness, skip = false): void {
  describe.skipIf(skip)(`engagement store contract: ${name}`, () => {
    it("starts empty and saves with a compare-and-swap on the version", async () => {
      const { a, b } = await harness();
      const workspace = workspaceDir();
      const one = a(workspace);
      const two = b(workspace);
      expect(await one.load()).toEqual({ engagements: [], version: 0 });
      expect(await one.save([{ id: "x" }], 0)).toBe(true);
      expect(await two.load()).toEqual({ engagements: [{ id: "x" }], version: 1 });
      // Both read version 1; only the first write wins, the second sees the other's write after a re-read.
      expect(await two.save([{ id: "x" }, { id: "y" }], 1)).toBe(true);
      expect(await one.save([{ id: "x" }, { id: "z" }], 1)).toBe(false);
      expect(await one.load()).toEqual({ engagements: [{ id: "x" }, { id: "y" }], version: 2 });
    });

    it("lets one of two first writers win", async () => {
      const { a, b } = await harness();
      const workspace = workspaceDir();
      const results = await Promise.all([a(workspace).save([{ id: "a" }], 0), b(workspace).save([{ id: "b" }], 0)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await a(workspace).load()).version).toBe(1);
    });

    it("keeps workspaces apart and refuses more than the limit", async () => {
      const { a } = await harness();
      const first = workspaceDir();
      const second = workspaceDir();
      expect(await a(first).save([{ id: "first" }], 0)).toBe(true);
      expect(await a(second).load()).toEqual({ engagements: [], version: 0 });
      await expect(a(first).save(Array.from({ length: 201 }, (_, i) => ({ id: String(i) })), 1)).rejects.toMatchObject({ statusCode: 409 });
    });

    it("keeps reports made on two replicas at once and refuses a stale edit on either", async () => {
      const { a, b } = await harness();
      const workspace = workspaceDir();
      const replicaA = new EngagementStore({ workspace, store: a });
      const replicaB = new EngagementStore({ workspace, store: b });
      const alice = { userId: "alice", displayName: "Alice" };
      const bob = { userId: "bob", displayName: "Bob" };
      const made = await Promise.all([
        ...Array.from({ length: 4 }, (_, i) => replicaA.create({ name: `A ${i}` }, alice)),
        ...Array.from({ length: 4 }, (_, i) => replicaB.create({ name: `B ${i}` }, bob)),
      ]);
      const listed = await replicaB.list();
      expect(listed.map(row => row.id).sort()).toEqual(made.map(row => row.id).sort());
      const first = made[0]!;
      const edited = await replicaB.update(first.id, { notes: "Reviewed on B", expectedRevision: first.revision }, bob);
      expect(edited).toMatchObject({ revision: 2, createdBy: alice, updatedBy: bob });
      await expect(replicaA.update(first.id, { notes: "Stale on A", expectedRevision: first.revision }, alice)).rejects.toThrow("Report changed");
      expect(await replicaA.get(first.id)).toEqual(edited);
    });

    it("round-trips text a JSON column would refuse", async () => {
      const { a, b } = await harness();
      const workspace = workspaceDir();
      const row = await new EngagementStore({ workspace, store: a }).create({ name: "Odd", notes: "before\u0000after" });
      expect((await new EngagementStore({ workspace, store: b }).get(row.id)).notes).toBe("before\u0000after");
    });
  });
}

engagementStoreContract("memory", async () => {
  const stores = new Map<string, MemoryEngagementDocumentStore>();
  const open = (workspace: string) => { let store = stores.get(workspace); if (!store) { store = new MemoryEngagementDocumentStore(workspace); stores.set(workspace, store); } return store; };
  return { a: open, b: open };
});

engagementStoreContract("file", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "zero-engagements-state-"));
  dirs.push(stateDir);
  const open = (workspace: string) => new FileEngagementDocumentStore({ workspace, stateDir });
  return { a: open, b: open };
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("Postgres shared reports (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const closers: Array<() => Promise<void>> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const close of closers.splice(0)) await close().catch(() => undefined);
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });
  const harness: Harness = async () => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    // Two pools, as two replicas have.
    const first = (await openHaSessionStore(env(), { schema }))!;
    const second = (await openHaSessionStore(env(), { schema }))!;
    closers.push(() => first.store.close(), () => second.store.close());
    return { a: workspace => first.engagements(workspace), b: workspace => second.engagements(workspace) };
  };
  engagementStoreContract("Postgres", harness, !POSTGRES_URL);
});
