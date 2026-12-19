import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashFindingsKey, type FindingsAccessKeyStore } from "@0/engine/storage";

export interface FindingsAccessHarness {
  open(): Promise<FindingsAccessKeyStore>;
}

function makeRecord(workspaceId: string, name: string, createdBy: string, hashSeed: string) {
  return {
    id: randomUUID(),
    workspaceId,
    name,
    scopes: ["read:findings"] as ["read:findings"],
    createdBy,
    createdAt: new Date().toISOString(),
    expiresAt: null as string | null,
    revokedAt: null as string | null,
    tokenHash: hashFindingsKey(`0_find_${hashSeed.padEnd(43, "a").slice(0, 43)}`),
  };
}

export function findingsAccessStoreContract(name: string, harness: () => Promise<FindingsAccessHarness>, skip = false): void {
  const suite = skip ? describe.skip : describe;
  suite(`FindingsAccessKeyStore contract: ${name}`, () => {
    const each = async (fn: (a: FindingsAccessKeyStore, b: FindingsAccessKeyStore) => Promise<void>) => {
      const h = await harness();
      const a = await h.open();
      const b = await h.open();
      try { await fn(a, b); } finally { await a.close(); await b.close(); }
    };

    it("stores a key and finds it from another handle", () => each(async (a, b) => {
      const token = `0_find_${randomUUID().replace(/-/g, "").padEnd(43, "a").slice(0, 43)}`;
      const stored = {
        id: randomUUID(), workspaceId: a.workspaceId, name: "read", scopes: ["read:findings"] as ["read:findings"],
        createdBy: "ada", createdAt: new Date().toISOString(), expiresAt: null, revokedAt: null, tokenHash: hashFindingsKey(token),
      };
      await a.create(stored);
      expect((await b.list()).map(row => row.id)).toContain(stored.id);
      expect((await b.findByTokenHash(hashFindingsKey(token)))?.id).toBe(stored.id);
    }));

    it("revokes one key and every key of one creator", () => each(async (a, b) => {
      const now = new Date().toISOString();
      const one = makeRecord(a.workspaceId, "a", "ada", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
      const two = makeRecord(a.workspaceId, "b", "ada", "ccccccccccccccccccccccccccccccccccccccccccc");
      await a.create(one); await a.create(two);
      expect((await a.revoke(one.id, now))?.revokedAt).toBe(now);
      expect(await b.revokeCreatedBy("ada", now)).toBe(1);
      expect((await b.list()).every(row => row.revokedAt)).toBe(true);
    }));
  });
}
